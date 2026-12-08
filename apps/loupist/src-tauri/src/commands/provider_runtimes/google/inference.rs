//! One structured World request on the official client, in its own empty workspace.
use super::super::acp::{AcpEvent, AcpMessage, AcpPromptBlock, AcpStopReason, SessionStartConfig};
use super::{close_owned, spawn_with_mcp, thinking_level_in, Acp, AppArtifacts, BufReader, Wire};
use crate::{
    pi::provider_failure::ProviderFailure,
    providers::inference::{
        InferenceFailureKind as Kind, ProviderInferenceDisposition as Disposition,
        ProviderInferenceReply, ProviderInferenceRequest, MAX_RESULT_BYTES,
    },
    providers::support::ProviderSupportCoordinator,
};
use serde_json::{json, Value};
use std::{io, path::Path, time::Duration};
use tokio::{sync::oneshot, time::Instant};

struct Failure(Kind, Option<ProviderFailure>);

impl From<io::Error> for Failure {
    fn from(error: io::Error) -> Self {
        let provider = error
            .get_ref()
            .and_then(|err| err.downcast_ref::<super::super::acp::AccountError>())
            .map(|err| err.0);
        let kind = if provider == Some(ProviderFailure::Timeout) {
            Kind::TimedOut
        } else {
            Kind::ProviderFailure
        };
        Self(kind, provider)
    }
}

fn parse_object(text: &str, validator: &jsonschema::Validator) -> Result<Value, Failure> {
    let text = text.trim();
    let text = if let Some(fenced) = text.strip_prefix("```") {
        let (lang, body) = fenced
            .split_once('\n')
            .ok_or(Failure(Kind::InvalidJson, None))?;
        if !lang.trim().is_empty() && !lang.trim().eq_ignore_ascii_case("json") {
            return Err(Failure(Kind::InvalidJson, None));
        }
        body.trim_end()
            .strip_suffix("```")
            .ok_or(Failure(Kind::InvalidJson, None))?
    } else {
        text
    };
    let body: Value = serde_json::from_str(text).map_err(|_| Failure(Kind::InvalidJson, None))?;
    if !body.is_object() || !validator.is_valid(&body) {
        return Err(Failure(Kind::SchemaMismatch, None));
    }
    if serde_json::to_vec(&body)
        .map_err(|_| Failure(Kind::InvalidJson, None))?
        .len() as u64
        > MAX_RESULT_BYTES
    {
        return Err(Failure(Kind::OutputSize, None));
    }
    Ok(body)
}

pub(crate) async fn run(
    artifacts: &AppArtifacts,
    support: &ProviderSupportCoordinator,
    request: &ProviderInferenceRequest,
    mut cancelled: oneshot::Receiver<()>,
) -> (ProviderInferenceReply, Option<ProviderFailure>) {
    let deadline = Instant::now() + Duration::from_millis(request.timeout_ms);
    let mut dispatched = false;
    let mut usage = None;
    let result = async {
        let validator = jsonschema::validator_for(&request.schema)
            .map_err(|_| Failure(Kind::PayloadInvalid, None))?;
        let level = thinking_level_in(
            &artifacts.app_data_dir,
            &request.model,
            &request.thinking_level,
        )
        .map_err(|_| Failure(Kind::IdentityMismatch, None))?;
        let mut process = spawn_with_mcp(artifacts, false, None).await?;
        let (reader, writer) = match process.pipes() {
            Ok(pipes) => pipes,
            Err(err) => {
                close_owned(process, true, support).await?;
                return Err(err.into());
            }
        };
        let mut wire = Acp::new(BufReader::new(reader), writer);
        let exchange = exchange(
            &mut wire,
            &process.workspace,
            request,
            level,
            &validator,
            &mut dispatched,
            &mut usage,
        );
        let result = tokio::select! {
            biased;
            _ = &mut cancelled => Err(Failure(Kind::Cancelled, None)),
            _ = tokio::time::sleep_until(deadline) => Err(Failure(Kind::TimedOut, None)),
            result = exchange => result,
        };
        if result.is_err() && dispatched {
            let _ = tokio::time::timeout(Duration::from_millis(250), wire.cancel_session()).await;
        }
        let _ = tokio::time::timeout(Duration::from_millis(250), wire.close_session()).await;
        drop(wire);
        close_owned(process, result.is_err(), support).await?;
        result
    }
    .await;
    match result {
        Ok(body) => (
            ProviderInferenceReply {
                disposition: Disposition::Completed,
                body,
                usage,
                failure_kind: None,
                account_hold: None,
            },
            None,
        ),
        Err(Failure(kind, provider)) => {
            let mut reply = if dispatched {
                ProviderInferenceReply::uncertain()
            } else {
                ProviderInferenceReply::not_sent("The isolated Google request could not start.")
            };
            reply.failure_kind = Some(kind);
            reply.usage = usage;
            (reply, provider)
        }
    }
}

async fn exchange(
    wire: &mut Wire,
    workspace: &Path,
    request: &ProviderInferenceRequest,
    level: Option<&str>,
    validator: &jsonschema::Validator,
    dispatched: &mut bool,
    usage: &mut Option<Value>,
) -> Result<Value, Failure> {
    wire.initialize().await?;
    let mut instructions = request
        .messages
        .iter()
        .filter(|m| m.role == "system")
        .map(|m| m.content.as_str())
        .collect::<Vec<_>>()
        .join("\n\n");
    instructions.push_str(&format!("\nReturn only one JSON object matching this schema. Omit Markdown fences and commentary.\n{}", request.schema));
    let choices = wire
        .start_with_config(&SessionStartConfig {
            cwd: workspace.to_owned(),
            disable_built_in_tools: true,
            mcp_servers: vec![],
            system_prompt_append: instructions,
        })
        .await?;
    wire.configure(choices, &request.model, level).await?;
    let messages: Vec<_> = request
        .messages
        .iter()
        .filter(|m| m.role != "system")
        .collect();
    let blocks = [AcpPromptBlock::Text(
        serde_json::to_string(&messages).map_err(|_| Failure(Kind::PayloadInvalid, None))?,
    )];
    *dispatched = true;
    let prompt = wire.send_prompt_blocks(&blocks).await?;
    let mut text = String::new();
    loop {
        match wire.read_prompt_message(prompt, false).await? {
            AcpMessage::Completed(AcpStopReason::EndTurn) => break,
            AcpMessage::Completed(AcpStopReason::Cancelled) => {
                return Err(Failure(Kind::Cancelled, None))
            }
            AcpMessage::Completed(_) => return Err(Failure(Kind::IncompleteResponse, None)),
            AcpMessage::Event(AcpEvent::TextDelta(chunk)) => {
                if text.len().saturating_add(chunk.len()) as u64 > MAX_RESULT_BYTES {
                    return Err(Failure(Kind::OutputSize, None));
                }
                text.push_str(&chunk);
            }
            AcpMessage::Event(AcpEvent::UsageUpdate {
                input_tokens,
                output_tokens,
                cached_tokens,
                cost_usd,
                ..
            }) => {
                let value = usage.get_or_insert_with(|| json!({}));
                if let Some(input) = input_tokens {
                    value["input"] = json!(input.saturating_sub(cached_tokens.unwrap_or(0)));
                }
                if let Some(output) = output_tokens {
                    value["output"] = json!(output);
                }
                if let Some(cached) = cached_tokens {
                    value["cacheRead"] = json!(cached);
                }
                if let Some(cost) = cost_usd.filter(|c| *c >= 0.0) {
                    value["cost"] = json!({"total":cost,"totalFromProvider":true});
                }
            }
            AcpMessage::Event(AcpEvent::Tool(_)) => return Err(Failure(Kind::ContentType, None)),
            AcpMessage::Event(AcpEvent::ThoughtDelta) | AcpMessage::Ignored => {}
        }
    }
    parse_object(&text, validator)
}

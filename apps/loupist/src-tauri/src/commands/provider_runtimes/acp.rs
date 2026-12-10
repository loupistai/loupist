//! One official agent process owns one ACP session. A new turn starts with
//! session/new; prior conversation text is projected by the Chat host.
#[cfg(test)]
use crate::domain::{ChatMessage, ChatMessageStatus, ChatRole};
use crate::{
    mcp_bridge::{adapter::McpAdapter, McpBridgeHandle},
    providers::catalog::PI_THINKING_LEVELS,
};
use serde_json::{json, Value};
use std::{collections::BTreeMap, io, path::Path, sync::Arc};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub(in crate::commands) struct GeminiModel {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub thinking_level_map: BTreeMap<String, String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub context_window: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub max_tokens: Option<u64>,
    #[serde(default)]
    pub supports_images: bool,
}

#[derive(Clone, Debug)]
pub(in crate::commands) enum AcpPromptBlock {
    Text(String),
    Image { data: String, mime_type: String },
}

#[derive(Clone, Debug)]
pub(in crate::commands) enum AcpEvent {
    TextDelta(String),
    ThoughtDelta,
    Tool(crate::mcp_bridge::McpToolEvent),
    UsageUpdate {
        request_id: Option<String>,
        input_tokens: Option<u64>,
        output_tokens: Option<u64>,
        cached_tokens: Option<u64>,
        used_tokens: Option<u64>,
        cost_usd: Option<f64>,
    },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(in crate::commands) enum AcpStopReason {
    EndTurn,
    MaxTokens,
    Cancelled,
}

#[derive(Clone, Debug)]
pub(in crate::commands) enum AcpMessage {
    Event(AcpEvent),
    Completed(AcpStopReason),
    Ignored,
}

impl GeminiModel {
    fn parse_entry(id: &Value, name: &Value, entry: &Value) -> Option<Self> {
        let id = id.as_str()?;
        let name = name.as_str()?.trim();
        let label = name.to_ascii_lowercase();
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"-_./:".contains(&b))
            || name.len() > 80
            || !label.starts_with("gemini ")
            || ["pay as you go", "premium credit", "third party"]
                .iter()
                .any(|marker| label.contains(marker))
            || name.chars().any(char::is_control)
        {
            return None;
        }
        let context_window = entry
            .get("contextWindow")
            .or_else(|| entry.get("context_window"))
            .and_then(Value::as_u64)
            .filter(|&v| v > 0);
        let max_tokens = entry
            .get("maxTokens")
            .or_else(|| entry.get("max_tokens"))
            .and_then(Value::as_u64)
            .filter(|&v| v > 0);
        let supports_images = entry
            .get("supportsImages")
            .and_then(Value::as_bool)
            .or_else(|| {
                entry
                    .get("input")
                    .and_then(Value::as_array)
                    .map(|arr| arr.iter().any(|v| v.as_str() == Some("image")))
            })
            .unwrap_or(true);
        Some(Self {
            id: id.to_owned(),
            name: name.to_owned(),
            thinking_level_map: BTreeMap::new(),
            context_window,
            max_tokens,
            supports_images,
        })
    }

    pub(super) fn thinking_levels(&self) -> impl Iterator<Item = &'static str> + '_ {
        let fixed = self.thinking_level_map.is_empty();
        PI_THINKING_LEVELS.iter().copied().filter(move |&level| {
            if fixed {
                level == "off"
            } else {
                self.thinking_level_map.contains_key(level)
            }
        })
    }
}

pub(in crate::commands) struct SessionModels {
    offered: Vec<GeminiModel>,
    current: String,
    config_id: Option<String>,
    thought: Option<ThoughtLevel>,
}

#[derive(PartialEq, Eq)]
struct ConfigValue {
    id: String,
    value: String,
}

struct ThoughtLevel {
    current: ConfigValue,
    levels: BTreeMap<String, String>,
}

fn model_option(options: &[Value]) -> Option<&Value> {
    options
        .iter()
        .find(|opt| opt["category"] == "model" || opt["id"] == "model")
}

fn select_options(items: &[Value]) -> impl Iterator<Item = &Value> {
    items.iter().flat_map(|item| {
        item["options"]
            .as_array()
            .map_or_else(|| std::slice::from_ref(item), Vec::as_slice)
    })
}

fn canonical_level(level: &str) -> Option<&'static str> {
    let level = level.to_ascii_lowercase();
    let level = match level.as_str() {
        "none" | "disabled" => "off",
        "extra" | "extra high" | "extra-high" | "extra_high" => "xhigh",
        level => level,
    };
    PI_THINKING_LEVELS.iter().copied().find(|&key| key == level)
}

impl ThoughtLevel {
    fn from_response(response: &Value) -> Option<Self> {
        let options = response["configOptions"].as_array()?;
        let is_thought = |tag: &Value| {
            matches!(
                tag.as_str(),
                Some(
                    "thought_level"
                        | "thinking_level"
                        | "reasoning_effort"
                        | "reasoning"
                        | "thinking"
                )
            )
        };
        let option = options
            .iter()
            .find(|opt| is_thought(&opt["category"]))
            .or_else(|| options.iter().find(|opt| is_thought(&opt["id"])))?;
        if option["type"] != "select" {
            return None;
        }
        let token = |value: &str| {
            !value.is_empty() && value.len() <= 128 && !value.chars().any(char::is_control)
        };
        let id = option["id"].as_str().filter(|value| token(value))?;
        let current = option["currentValue"].as_str()?;
        let mut levels = BTreeMap::new();
        for item in select_options(option["options"].as_array()?) {
            let Some(value) = item["value"].as_str().filter(|value| token(value)) else {
                continue;
            };
            if let Some(level) =
                canonical_level(value).or_else(|| item["name"].as_str().and_then(canonical_level))
            {
                levels
                    .entry(level.to_owned())
                    .or_insert_with(|| value.to_owned());
            }
        }
        if levels.len() < 2 || !levels.values().any(|value| value == current) {
            return None;
        }
        Some(Self {
            current: ConfigValue {
                id: id.to_owned(),
                value: current.to_owned(),
            },
            levels,
        })
    }
}

impl SessionModels {
    fn from_response(response: &Value) -> io::Result<Self> {
        fn collect(items: &[Value], out: &mut Vec<GeminiModel>) {
            for item in items {
                if let Some(nested) = item["options"].as_array() {
                    collect(nested, out);
                } else if let Some(model) =
                    GeminiModel::parse_entry(&item["value"], &item["name"], item)
                {
                    if !out.iter().any(|existing| existing.id == model.id) {
                        out.push(model);
                    }
                }
            }
        }
        let mut offered = Vec::new();
        let config = response["configOptions"]
            .as_array()
            .and_then(|options| model_option(options));
        let (current, config_id) = if let Some(opt) = config {
            collect(opt["options"].as_array().ok_or_else(invalid)?, &mut offered);
            (
                opt["currentValue"].as_str(),
                opt["id"].as_str().map(str::to_owned),
            )
        } else {
            let models = &response["models"];
            for entry in models["availableModels"].as_array().ok_or_else(invalid)? {
                if let Some(model) =
                    GeminiModel::parse_entry(&entry["modelId"], &entry["name"], entry)
                {
                    offered.push(model);
                }
            }
            (models["currentModelId"].as_str(), None)
        };
        if offered.is_empty() || offered.len() > 128 {
            return Err(invalid());
        }
        Ok(Self {
            offered,
            current: current.ok_or_else(invalid)?.to_owned(),
            config_id,
            thought: ThoughtLevel::from_response(response),
        })
    }
}

/// The store snapshot ends at the newly admitted request. Rebuild from text
/// each turn; neither runtime's opaque cursor nor tool records cross providers.
#[cfg(test)]
fn text_blocks(messages: &[ChatMessage], user_id: &str) -> io::Result<Vec<Value>> {
    let (current, previous) = messages.split_last().ok_or_else(invalid)?;
    if current.id != user_id
        || current.role != ChatRole::User
        || current.status != ChatMessageStatus::Complete
        || current.steer
        || current.host_composed
        || current.scheduled.is_some()
    {
        return Err(invalid());
    }
    let timeline = crate::chat::timeline::transcript(previous, false);
    let mut history = Vec::new();
    let mut bytes = 0;
    for part in timeline.iter().rev() {
        let message = part.message;
        if message.status != ChatMessageStatus::Complete
            || message.host_composed
            || message.scheduled.is_some()
            || message.is_bot_post()
            || message.has_untrusted_text()
            || (message.steer && message.steering.is_none())
        {
            continue;
        }
        let role = match message.role {
            ChatRole::User => "user",
            ChatRole::Assistant => "assistant",
            _ => continue,
        };
        let text = part.text().unwrap_or(&message.content);
        if text.is_empty() {
            continue;
        }
        bytes += text.len();
        if bytes > 32 * 1024 || history.len() == 32 {
            break;
        }
        history.push(json!({"role":role,"text":text}));
    }
    let mut blocks = Vec::with_capacity(2);
    if !history.is_empty() {
        history.reverse();
        blocks.push(json!({"type":"text","text":serde_json::to_string(&json!({"conversation_history":history}))?}));
    }
    blocks.push(json!({"type":"text","text":current.content}));
    Ok(blocks)
}

pub(in crate::commands) struct Acp<R, W> {
    reader: R,
    writer: W,
    read_buf: Vec<u8>,
    next_id: u64,
    session: Option<String>,
    started: bool,
    prompted: bool,
    bridge: Option<Arc<McpAdapter>>,
    selected_model: Option<String>,
    selected_thought: Option<ConfigValue>,
}

// The pinned client's lazy MCP dispatcher carries the server and tool as separate
// fields. A display title or flattened tool name cannot establish server identity.
fn loupist_permission_tool(params: &Value) -> Option<&str> {
    let call = &params["toolCall"];
    let args = call.get("args")?.as_object()?;
    let options = params["options"].as_array()?;
    let mut offered = options
        .iter()
        .filter(|option| option["optionId"] == "allow");
    if call["name"] != "call_mcp_tool"
        || call["kind"] != "execute"
        || call["status"] != "pending"
        || call["sessionUpdate"] != "tool_call"
        || call["toolCallId"].as_str()?.is_empty()
        || call["rawInput"] != call["args"]
        || args.len() != 3
        || args.get("ServerName")? != "loupist"
        || !args.get("Arguments")?.is_object()
        || offered.next()?["kind"] != "allow_once"
        || offered.next().is_some()
    {
        return None;
    }
    args.get("ToolName")?.as_str()
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Unexpected Antigravity response",
    )
}

#[derive(Debug, thiserror::Error)]
#[error("Google account request failed")]
pub(crate) struct AccountError(
    pub crate::pi::provider_failure::ProviderFailure,
    pub Option<u32>,
);

impl AccountError {
    pub(crate) fn from_io(error: &io::Error) -> Option<&Self> {
        error.get_ref()?.downcast_ref()
    }
}

#[derive(Debug, thiserror::Error)]
#[error("transient macOS Seatbelt loopback bind denial")]
struct TransientLoopbackBindError;

pub(super) fn is_transient_loopback_bind(error: &io::Error) -> bool {
    error
        .get_ref()
        .is_some_and(|inner| inner.is::<TransientLoopbackBindError>())
}

fn is_macos_loopback_bind_rpc_error(error: &Value) -> bool {
    if error["code"].as_i64() != Some(-32603) {
        return false;
    }
    let message = error["message"].as_str().unwrap_or_default();
    message.contains("listen tcp 127.0.0.1:0: bind: operation not permitted")
}

fn authentication_required(error: &Value) -> bool {
    error["code"] == -32000 && error["message"].as_str() == Some("Authentication required")
}

impl<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin> Acp<R, W> {
    pub(in crate::commands) fn new(reader: R, writer: W) -> Self {
        Self {
            reader,
            writer,
            read_buf: Vec::new(),
            next_id: 0,
            session: None,
            started: false,
            prompted: false,
            bridge: None,
            selected_model: None,
            selected_thought: None,
        }
    }

    async fn read_line_cancel_safe(&mut self, max_frame: usize) -> io::Result<Option<Vec<u8>>> {
        loop {
            if self.read_buf.len() > max_frame {
                return Err(invalid());
            }
            if let Some(pos) = self.read_buf.iter().position(|&b| b == b'\n') {
                let frame = self.read_buf.drain(..=pos).collect::<Vec<u8>>();
                return Ok(Some(frame));
            }
            let remaining = (max_frame + 1).saturating_sub(self.read_buf.len());
            let n = (&mut self.reader)
                .take(remaining as u64)
                .read_until(b'\n', &mut self.read_buf)
                .await?;
            if n == 0 {
                if self.read_buf.is_empty() {
                    return Ok(None);
                }
                return Err(invalid());
            }
        }
    }

    async fn handle_rpc_line(
        &mut self,
        line: &[u8],
        expected_id: u64,
        method: &str,
        allow_tool_calls: bool,
    ) -> io::Result<RpcStep> {
        let v: Value = serde_json::from_slice(line)?;
        if v["jsonrpc"] != "2.0" {
            return Err(invalid());
        }
        if let Some(incoming) = v["method"].as_str() {
            if let Some(request_id) = v.get("id") {
                // Neither an account grant nor conversation history grants
                // an agent permission to execute OS commands or host tools directly.
                if incoming == "session/request_permission" {
                    let params = &v["params"];
                    let approve = allow_tool_calls
                        && self.prompted
                        && self
                            .session
                            .as_deref()
                            .is_some_and(|id| params["sessionId"] == id)
                        && self.bridge.as_ref().is_some_and(|bridge| {
                            loupist_permission_tool(params)
                                .is_some_and(|name| bridge.offers_tool(name))
                        });
                    let outcome = if approve {
                        json!({"outcome":"selected","optionId":"allow"})
                    } else {
                        json!({"outcome":"cancelled"})
                    };
                    self.write(json!({
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "result": { "outcome": outcome }
                    }))
                    .await?;
                } else {
                    self.write(json!({
                        "jsonrpc": "2.0",
                        "id": request_id,
                        "error": { "code": -32601, "message": "Capability unavailable" }
                    }))
                    .await?;
                }
            } else if incoming == "session/update"
                && self
                    .session
                    .as_deref()
                    .is_some_and(|s| v["params"]["sessionId"] == s)
            {
                let update = &v["params"]["update"];
                match update["sessionUpdate"].as_str() {
                    Some("agent_message_chunk") if update["content"]["type"] == "text" => {
                        let text = update["content"]["text"].as_str().ok_or_else(invalid)?;
                        return Ok(RpcStep::Event(AcpEvent::TextDelta(text.to_owned())));
                    }
                    Some("agent_thought_chunk") if update["content"]["type"] == "text" => {
                        let _ = update["content"]["text"].as_str().ok_or_else(invalid)?;
                        return Ok(RpcStep::Event(AcpEvent::ThoughtDelta));
                    }
                    Some("config_option_update") => {
                        if self.selected_model.is_some() || self.selected_thought.is_some() {
                            if let Some(options) = update["configOptions"].as_array() {
                                if let Some(selected) = self.selected_model.as_deref() {
                                    if let Some(model) = model_option(options) {
                                        if model["currentValue"].as_str() != Some(selected) {
                                            return Err(invalid());
                                        }
                                    }
                                }
                                if let Some(thought) = &self.selected_thought {
                                    if options
                                        .iter()
                                        .find(|opt| opt["id"] == thought.id)
                                        .is_none_or(|opt| opt["currentValue"] != thought.value)
                                    {
                                        return Err(invalid());
                                    }
                                }
                            } else {
                                return Err(invalid());
                            }
                        }
                    }
                    Some("tool_call" | "tool_call_update") => {
                        if !allow_tool_calls {
                            return Err(invalid());
                        }
                        // Built-ins are disabled. The host MCP bridge reports actual invocations
                        // with the same identity it passes to the evidence recorder.
                    }
                    Some("usage_update") => {
                        let input_tokens = update["inputTokens"]
                            .as_u64()
                            .or_else(|| update["tokens"]["input"].as_u64());
                        let thought_tokens = update["thoughtTokens"].as_u64();
                        let base_output = update["outputTokens"]
                            .as_u64()
                            .or_else(|| update["tokens"]["output"].as_u64());
                        let output_tokens = match (base_output, thought_tokens) {
                            (Some(out), Some(thought)) => Some(out.saturating_add(thought)),
                            (Some(out), None) => Some(out),
                            (None, Some(thought)) => Some(thought),
                            (None, None) => None,
                        };
                        let cached_tokens = update["cachedReadTokens"]
                            .as_u64()
                            .or_else(|| update["cachedTokens"].as_u64())
                            .or_else(|| update["tokens"]["cached"].as_u64());
                        let used_tokens = update["used"].as_u64();
                        let cost_usd = update["cost"]["amount"]
                            .as_f64()
                            .or_else(|| update["costUsd"].as_f64());
                        return Ok(RpcStep::Event(AcpEvent::UsageUpdate {
                            request_id: update["requestId"]
                                .as_str()
                                .filter(|id| !id.is_empty() && id.len() <= 256)
                                .map(str::to_owned),
                            input_tokens,
                            output_tokens,
                            cached_tokens,
                            used_tokens,
                            cost_usd,
                        }));
                    }
                    _ => {}
                }
            }
            return Ok(RpcStep::Continue);
        }
        if v["id"].as_u64() != Some(expected_id) {
            return Ok(RpcStep::Continue);
        }
        if let Some(error) = v.get("error") {
            use crate::pi::provider_failure::ProviderFailure;
            if cfg!(any(target_os = "macos", test))
                && method == "session/new"
                && is_macos_loopback_bind_rpc_error(error)
            {
                return Err(io::Error::new(
                    io::ErrorKind::AddrNotAvailable,
                    TransientLoopbackBindError,
                ));
            }
            let failure = if authentication_required(error) {
                ProviderFailure::NeedsReconnect
            } else {
                let message = error["message"].as_str().unwrap_or_default();
                let code = error["code"].as_i64().unwrap_or_default();
                ProviderFailure::classify(&format!("HTTP {code} {message} {}", error["data"]))
            };
            let wait = crate::pi::provider_failure::retry_after_seconds(
                &error["data"]["headers"],
                &error.to_string(),
                crate::commands::now_ms(),
            );
            return Err(if authentication_required(error) {
                io::Error::new(io::ErrorKind::PermissionDenied, AccountError(failure, wait))
            } else {
                io::Error::new(io::ErrorKind::InvalidData, AccountError(failure, wait))
            });
        }
        Ok(RpcStep::Result(
            v.get("result").cloned().ok_or_else(invalid)?,
        ))
    }

    async fn write(&mut self, message: Value) -> io::Result<()> {
        let mut bytes = serde_json::to_vec(&message)?;
        bytes.push(b'\n');
        self.writer.write_all(&bytes).await?;
        self.writer.flush().await
    }

    async fn request(
        &mut self,
        method: &str,
        params: Value,
        mut text: impl FnMut(&str) -> io::Result<()>,
    ) -> io::Result<Value> {
        self.next_id += 1;
        let id = self.next_id;
        self.write(json!({"jsonrpc":"2.0","id":id,"method":method,"params":params}))
            .await?;
        const FRAME: usize = 4 * 1024 * 1024;
        let mut total = 0;
        for _ in 0..65_536 {
            let Some(line) = self.read_line_cancel_safe(FRAME).await? else {
                return Err(invalid());
            };
            total += line.len();
            if line.len() > FRAME || total > 32 * FRAME || line.last() != Some(&b'\n') {
                return Err(invalid());
            }
            match self.handle_rpc_line(&line, id, method, false).await? {
                RpcStep::Event(AcpEvent::TextDelta(chunk)) if method == "session/prompt" => {
                    text(&chunk)?;
                }
                RpcStep::Event(_) | RpcStep::Continue => {}
                RpcStep::Result(result) => return Ok(result),
            }
        }
        Err(invalid())
    }

    #[cfg(all(test, windows))]
    pub(super) async fn authenticate_fixture(&mut self) -> io::Result<()> {
        self.request("authenticate", json!({"methodId":"gemini-api-key"}), |_| {
            Ok(())
        })
        .await?;
        Ok(())
    }

    #[cfg(all(test, windows))]
    pub(super) async fn configure_fixture(&mut self, models: SessionModels) -> io::Result<()> {
        let current = models.current.clone();
        self.configure(models, &current, None).await?;
        Ok(())
    }

    pub(in crate::commands) async fn initialize(&mut self) -> io::Result<()> {
        self.initialize_mode(false).await
    }

    pub(super) async fn initialize_mode(&mut self, connect: bool) -> io::Result<()> {
        let capabilities = if connect {
            json!({"auth":{"terminal":true}})
        } else {
            json!({})
        };
        let hello = self
            .request(
                "initialize",
                json!({"protocolVersion":1,"clientCapabilities":capabilities,
            "clientInfo":{"name":"Loupist","version":env!("CARGO_PKG_VERSION")}}),
                |_| Ok(()),
            )
            .await?;
        if hello["protocolVersion"] != 1
            || !hello["authMethods"]
                .as_array()
                .is_some_and(|methods| methods.iter().any(|m| m["id"] == "oauth-personal"))
        {
            return Err(invalid());
        }
        if connect {
            let methods = hello["authMethods"].as_array().ok_or_else(invalid)?;
            let mut matches = methods.iter().filter(|m| m["id"] == "terminal-login");
            let m = matches.next().ok_or_else(invalid)?;
            if matches.next().is_some()
                || m["type"] != "terminal"
                || m["args"] != json!(["--login"])
                || m.get("command").is_some()
                || m.get("env").is_some_and(|env| env != &json!({}))
            {
                return Err(invalid());
            }
        }
        Ok(())
    }

    #[cfg(any(target_os = "macos", windows, test))]
    pub(in crate::commands) async fn check_disconnected(
        &mut self,
        directory: &Path,
    ) -> io::Result<()> {
        match self.start(directory, None, None).await {
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => Ok(()),
            #[cfg(any(target_os = "macos", test))]
            Err(error) if is_transient_loopback_bind(&error) => Err(error),
            _ => Err(invalid()),
        }
    }

    pub(super) async fn start(
        &mut self,
        directory: &Path,
        prompt: Option<&str>,
        bridge: Option<&McpBridgeHandle>,
    ) -> io::Result<SessionModels> {
        if self.started {
            return Err(invalid());
        }
        self.started = true;
        let mut params = json!({"cwd":directory,"disableBuiltInTools":true,"mcpServers":[]});
        let mut instructions = prompt.unwrap_or_default().to_owned();
        if let Some(bridge) = bridge {
            params["mcpServers"] = json!([{
                "type": "http", "name": "loupist", "url": bridge.mcp_url,
                "headers": [{"name": "Authorization", "value": format!("Bearer {}", bridge.token)}]
            }]);
            // The lazy MCP dispatcher expects the model to read schema files using
            // native file tools. Supply the bridge's own schemas in the sealed session.
            instructions.push_str("\n\nLoupist MCP tool schemas for this turn:\n");
            instructions.push_str(&bridge.adapter.tools_list().to_string());
        }
        if !instructions.is_empty() {
            params["_meta"] = json!({"antigravity":{"systemPrompt":{"append":instructions}}});
        }
        let opened = self.request("session/new", params, |_| Ok(())).await?;
        self.bridge = bridge.map(|b| Arc::clone(&b.adapter));
        let id = opened["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
            .ok_or_else(invalid)?;
        self.session = Some(id.to_owned());
        SessionModels::from_response(&opened)
    }

    async fn set_config(&mut self, config_id: &str, value: &str) -> io::Result<Value> {
        let session = self.session.as_deref().ok_or_else(invalid)?;
        self.request(
            "session/set_config_option",
            json!({"sessionId":session,"configId":config_id,"value":value}),
            |_| Ok(()),
        )
        .await
    }

    async fn select_model(
        &mut self,
        choices: &mut SessionModels,
        model_id: &str,
    ) -> io::Result<GeminiModel> {
        let model = choices
            .offered
            .iter()
            .find(|model| model.id == model_id)
            .ok_or_else(invalid)?
            .clone();
        if choices.current != model_id {
            if let Some(config_id) = choices.config_id.as_deref() {
                let result = self.set_config(config_id, model_id).await?;
                let after = SessionModels::from_response(&result)?;
                if after.current != model_id {
                    return Err(invalid());
                }
                *choices = after;
            } else {
                let session = self.session.as_deref().ok_or_else(invalid)?;
                let result = self
                    .request(
                        "session/set_model",
                        json!({"sessionId":session,"modelId":model_id}),
                        |_| Ok(()),
                    )
                    .await?;
                choices.current = model_id.to_owned();
                choices.thought = ThoughtLevel::from_response(&result);
            }
        }
        Ok(model)
    }

    pub(super) async fn discover_models(
        &mut self,
        mut choices: SessionModels,
    ) -> io::Result<Vec<GeminiModel>> {
        let mut models = choices.offered.clone();
        // A current model without a thinking picker may be followed by one
        // that has it. Visit each advertised Gemini model's ACP config.
        if choices.config_id.is_some() || choices.thought.is_some() {
            for model in &mut models {
                self.select_model(&mut choices, &model.id).await?;
                if let Some(thought) = choices.thought.take() {
                    model.thinking_level_map = thought.levels;
                }
            }
        }
        Ok(models)
    }

    pub(super) async fn configure(
        &mut self,
        mut choices: SessionModels,
        model_id: &str,
        level: Option<&str>,
    ) -> io::Result<(GeminiModel, String)> {
        let model = self.select_model(&mut choices, model_id).await?;
        let level = self.select_thinking(&choices, level).await?;
        self.selected_model = Some(model.id.clone());
        Ok((model, level))
    }

    async fn select_thinking(
        &mut self,
        choices: &SessionModels,
        requested: Option<&str>,
    ) -> io::Result<String> {
        let unavailable = || {
            io::Error::new(
                io::ErrorKind::InvalidInput,
                "The selected Gemini thinking level is unavailable.",
            )
        };
        let Some(thought) = &choices.thought else {
            return if requested.is_none() {
                Ok("off".into())
            } else {
                Err(unavailable())
            };
        };
        let (level, value) = if let Some(level) = requested {
            (level, thought.levels.get(level).ok_or_else(unavailable)?)
        } else {
            let (level, value) = thought
                .levels
                .iter()
                .find(|(_, value)| **value == thought.current.value)
                .ok_or_else(invalid)?;
            (level.as_str(), value)
        };
        let chosen = ConfigValue {
            id: thought.current.id.clone(),
            value: value.clone(),
        };
        if chosen != thought.current {
            let result = self.set_config(&chosen.id, &chosen.value).await?;
            let options = result["configOptions"].as_array().ok_or_else(invalid)?;
            if choices.config_id.is_some()
                && model_option(options).is_none_or(|opt| opt["currentValue"] != choices.current)
            {
                return Err(invalid());
            }
            let updated = ThoughtLevel::from_response(&result).ok_or_else(invalid)?;
            if updated.current != chosen || updated.levels.get(level) != Some(value) {
                return Err(invalid());
            }
        }
        self.selected_thought = Some(chosen);
        Ok(level.to_owned())
    }

    #[cfg(test)]
    pub(in crate::commands) async fn prompt(
        &mut self,
        messages: &[ChatMessage],
        user_id: &str,
        delta: impl FnMut(&str) -> io::Result<()>,
    ) -> io::Result<()> {
        if self.prompted || self.selected_model.is_none() {
            return Err(invalid());
        }
        let session = self.session.clone().ok_or_else(invalid)?;
        let prompt = text_blocks(messages, user_id)?;
        self.prompted = true;
        let reply = self
            .request(
                "session/prompt",
                json!({"sessionId":session,
            "prompt":prompt}),
                delta,
            )
            .await?;
        self.session = None;
        if reply["stopReason"] != "end_turn" {
            return Err(invalid());
        }
        Ok(())
    }

    pub(in crate::commands) async fn send_prompt_blocks(
        &mut self,
        blocks: &[AcpPromptBlock],
    ) -> io::Result<u64> {
        if self.prompted || self.selected_model.is_none() {
            return Err(invalid());
        }
        let session = self.session.clone().ok_or_else(invalid)?;
        let prompt: Vec<Value> = blocks
            .iter()
            .map(|block| match block {
                AcpPromptBlock::Text(text) => json!({ "type": "text", "text": text }),
                AcpPromptBlock::Image { data, mime_type } => {
                    json!({ "type": "image", "data": data, "mimeType": mime_type })
                }
            })
            .collect();
        self.prompted = true;
        self.next_id += 1;
        let id = self.next_id;
        self.write(json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "session/prompt",
            "params": {
                "sessionId": session,
                "prompt": prompt
            }
        }))
        .await?;
        Ok(id)
    }

    pub(in crate::commands) async fn read_next_prompt_message(
        &mut self,
        prompt_id: u64,
    ) -> io::Result<AcpMessage> {
        self.read_prompt_message(prompt_id, true).await
    }

    pub(super) async fn read_prompt_message(
        &mut self,
        prompt_id: u64,
        allow_tools: bool,
    ) -> io::Result<AcpMessage> {
        const FRAME: usize = 4 * 1024 * 1024;
        let Some(line) = self.read_line_cancel_safe(FRAME).await? else {
            return Err(invalid());
        };
        if line.last() != Some(&b'\n') {
            return Err(invalid());
        }
        match self
            .handle_rpc_line(&line, prompt_id, "session/prompt", allow_tools)
            .await?
        {
            RpcStep::Event(event) => Ok(AcpMessage::Event(event)),
            RpcStep::Continue => Ok(AcpMessage::Ignored),
            RpcStep::Result(reply) => {
                self.prompted = false;
                let stop_reason = reply["stopReason"].as_str().unwrap_or_default();
                match stop_reason {
                    "end_turn" => Ok(AcpMessage::Completed(AcpStopReason::EndTurn)),
                    "max_tokens" => Ok(AcpMessage::Completed(AcpStopReason::MaxTokens)),
                    "cancelled" => Ok(AcpMessage::Completed(AcpStopReason::Cancelled)),
                    _ => Err(invalid()),
                }
            }
        }
    }

    pub(in crate::commands) async fn cancel_session(&mut self) -> io::Result<()> {
        let Some(session) = self.session.as_deref() else {
            return Ok(());
        };
        self.write(json!({
            "jsonrpc": "2.0",
            "method": "session/cancel",
            "params": { "sessionId": session }
        }))
        .await
    }

    pub(in crate::commands) async fn close_session(&mut self) -> io::Result<()> {
        let Some(session) = self.session.take() else {
            return Ok(());
        };
        self.write(json!({
            "jsonrpc": "2.0",
            "method": "session/close",
            "params": { "sessionId": session }
        }))
        .await
    }
}

enum RpcStep {
    Event(AcpEvent),
    Continue,
    Result(Value),
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, split, BufReader};

    #[tokio::test]
    async fn only_session_new_loopback_denial_is_retryable() {
        const DENIED: &str = "Failed to start Antigravity: language server failed to start: listen tcp 127.0.0.1:0: bind: operation not permitted";
        for (method, code, message, retry) in [
            ("session/new", -32603, DENIED, true),
            ("session/new", -32000, DENIED, false),
            ("session/new", -32603, "operation not permitted", false),
            ("initialize", -32603, DENIED, false),
            ("session/prompt", -32603, DENIED, false),
        ] {
            let frame = json!({"jsonrpc":"2.0","id":1,"error":{"code":code,"message":message}});
            let input = format!("{frame}\n");
            let mut client = Acp::new(input.as_bytes(), tokio::io::sink());
            let error = client
                .request(method, json!({}), |_| Ok(()))
                .await
                .unwrap_err();
            assert_eq!(is_transient_loopback_bind(&error), retry);
        }
    }

    #[tokio::test]
    async fn wire_failures_preserve_throttle_hints_and_handshake_account_errors() {
        use crate::pi::provider_failure::ProviderFailure::*;
        for (method, error, expected, wait) in [
            (
                "session/prompt",
                json!({"code":429,"message":"Too many requests","data":{"retryDelay":"10s"}}),
                RateLimited,
                Some(10),
            ),
            (
                "initialize",
                json!({"code":-32000,"message":"Authentication required"}),
                NeedsReconnect,
                None,
            ),
            (
                "session/new",
                json!({"code":429,"message":"subscription_sharing_usage_limit_exceeded"}),
                PlanLimit,
                None,
            ),
            (
                "session/set_config_option",
                json!({"code":-32000,"message":"Authentication required"}),
                NeedsReconnect,
                None,
            ),
        ] {
            let frame = format!("{}\n", json!({"jsonrpc":"2.0","id":1,"error":error}));
            let mut wire = Acp::new(BufReader::new(frame.as_bytes()), tokio::io::sink());
            let err = wire
                .request(method, json!({}), |_| Ok(()))
                .await
                .unwrap_err();
            let account = AccountError::from_io(&err).unwrap();
            assert_eq!((account.0, account.1), (expected, wait));
            let command = super::super::google::handshake_error(err);
            assert_eq!(
                command.code.as_str(),
                match expected {
                    RateLimited => "rate_limited",
                    NeedsReconnect => "authorization_required",
                    PlanLimit => "provider_plan_limit",
                    _ => unreachable!(),
                }
            );
            assert_eq!(command.detail.unwrap()["retryAfterSeconds"], json!(wait));
        }
    }

    #[tokio::test]
    async fn tool_free_generation_can_receive_wrap_up_in_the_same_session() {
        let response = br#"{"jsonrpc":"2.0","id":1,"result":{"stopReason":"cancelled"}}
"#;
        let mut wire = Acp::new(BufReader::new(&response[..]), Vec::new());
        wire.selected_model = Some("gemini".into());
        wire.session = Some("session-a".into());
        let id = wire
            .send_prompt_blocks(&[AcpPromptBlock::Text("Research".into())])
            .await
            .unwrap();
        wire.cancel_session().await.unwrap();
        assert!(matches!(
            wire.read_next_prompt_message(id).await.unwrap(),
            AcpMessage::Completed(AcpStopReason::Cancelled)
        ));
        wire.send_prompt_blocks(&[AcpPromptBlock::Text(crate::runs::budget::time_limit_note())])
            .await
            .unwrap();
        let frames: Vec<Value> = String::from_utf8(wire.writer)
            .unwrap()
            .lines()
            .map(|line| serde_json::from_str(line).unwrap())
            .collect();
        assert_eq!(frames[1]["method"], "session/cancel");
        assert_eq!(frames[2]["params"]["sessionId"], "session-a");
        assert!(frames[2]["params"]["prompt"][0]["text"]
            .as_str()
            .unwrap()
            .contains("publish"));
    }

    #[test]
    fn generic_errors_do_not_establish_a_signed_out_session() {
        assert!(authentication_required(
            &json!({"code":-32000,"message":"Authentication required"})
        ));
        assert!(!authentication_required(
            &json!({"code":-32000,"message":"Unknown failure","data":{"hint":"Authentication required"}})
        ));
        assert!(!authentication_required(
            &json!({"code":-32000,"message":"Permission denied"})
        ));
        assert!(!authentication_required(
            &json!({"code":-32601,"message":"Authentication required"})
        ));
    }

    #[test]
    fn thought_options_map_advertised_values_and_ignore_unrecognized_choices() {
        let response = json!({"configOptions":[{
            "category":"thought_level","id":"provider-effort","type":"select",
            "currentValue":"effort-3",
            "options":[
                {"group":"Available","name":"Available","options":[
                    {"value":"MINIMAL","name":"Minimal"},
                    {"value":"effort-3","name":"Extra"}
                ]},
                {"value":"unexpected","name":"Unlimited"}
            ]
        }]});
        let thought = ThoughtLevel::from_response(&response).unwrap();
        assert_eq!(thought.current.id, "provider-effort");
        assert_eq!(thought.current.value, "effort-3");
        assert_eq!(
            thought.levels,
            BTreeMap::from([
                ("minimal".into(), "MINIMAL".into()),
                ("xhigh".into(), "effort-3".into()),
            ])
        );
        let mut alternate = response.clone();
        alternate["configOptions"][0]["category"] = Value::Null;
        alternate["configOptions"][0]["id"] = json!("thinking_level");
        assert!(ThoughtLevel::from_response(&alternate).is_some());
        let mut fixed = alternate.clone();
        fixed["configOptions"][0]["options"] = json!([{"value":"effort-3","name":"Extra"}]);
        assert!(ThoughtLevel::from_response(&fixed).is_none());
        alternate["configOptions"][0]["currentValue"] = json!("unexpected");
        assert!(ThoughtLevel::from_response(&alternate).is_none());
        assert!(ThoughtLevel::from_response(&json!({"configOptions":[]})).is_none());
    }

    #[test]
    fn cold_session_projects_only_confirmed_text_up_to_the_admitted_request() {
        use crate::test_fixtures::chat_message;
        let mut failed = chat_message("partial", ChatRole::Assistant, "unconfirmed output");
        failed.status = ChatMessageStatus::Aborted;
        let transcript = [
            chat_message("a1", ChatRole::User, "first question"),
            chat_message("a2", ChatRole::Assistant, "first answer"),
            chat_message("b1", ChatRole::User, "other question"),
            chat_message("b2", ChatRole::Assistant, "other answer"),
            failed,
            chat_message(
                "price-setup-reply-other-session",
                ChatRole::Assistant,
                "delivered Bot card",
            ),
            chat_message("tool", ChatRole::Tool, "private path and tool grant"),
            chat_message("a3", ChatRole::User, "returning question"),
        ];
        assert!(text_blocks(&transcript, "b1").is_err());
        let blocks = text_blocks(&transcript, "a3").unwrap();
        let restored: Value = serde_json::from_str(blocks[0]["text"].as_str().unwrap()).unwrap();
        assert_eq!(
            restored,
            json!({"conversation_history":[
                {"role":"user","text":"first question"},{"role":"assistant","text":"first answer"},
                {"role":"user","text":"other question"},{"role":"assistant","text":"other answer"}
            ]})
        );
        assert_eq!(
            blocks[1],
            json!({"type":"text","text":"returning question"})
        );
    }

    // Scripted stdio peer, with a tool request, an old session's late chunk
    // and a history notification delivered before the new prompt.
    #[tokio::test]
    async fn only_the_current_prompt_can_supply_reply_text() {
        let (client, server) = duplex(32 * 1024);
        let (r, w) = split(client);
        let mut client = Acp::new(BufReader::new(r), w);
        let (r, mut w) = split(server);
        let peer = tokio::spawn(async move {
            let mut lines = BufReader::new(r).lines();
            async fn emit(w: &mut (impl AsyncWrite + Unpin), v: Value) {
                let mut line = serde_json::to_vec(&v).unwrap();
                line.push(b'\n');
                w.write_all(&line).await.unwrap();
            }
            for (id, method, answer) in [
                (
                    1,
                    "initialize",
                    json!({"protocolVersion":1,"authMethods":[{"id":"oauth-personal"}]}),
                ),
                (
                    2,
                    "session/new",
                    json!({"sessionId":"current","models":{"currentModelId":"id-x","availableModels":[{"modelId":"id-g","name":"Gemini Fixture"},{"modelId":"id-x","name":"Other vendor"}]}}),
                ),
                (3, "session/set_model", json!({})),
                (4, "session/prompt", json!({"stopReason":"end_turn"})),
            ] {
                let line = lines.next_line().await.unwrap().unwrap();
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["method"], method);
                match method {
                    "initialize" => assert_eq!(req["params"]["clientCapabilities"], json!({})),
                    "session/new" => {
                        assert_eq!(req["params"]["mcpServers"], json!([]));
                        assert_eq!(req["params"]["disableBuiltInTools"], true);
                    }
                    "session/set_model" => assert_eq!(
                        req["params"],
                        json!({"sessionId":"current","modelId":"id-g"})
                    ),
                    "session/prompt" => assert_eq!(req["params"]["prompt"][0]["text"], "synthetic"),
                    _ => unreachable!(),
                }
                let chunk = |session: &str, text: &str| json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session,"update":{"sessionUpdate":"agent_message_chunk","content":{"type":"text","text":text}}}});
                if method == "session/new" {
                    emit(&mut w, chunk("current", "historic replay")).await;
                }
                if method == "session/prompt" {
                    emit(&mut w, chunk("previous", "late reply")).await;
                    for (id, action) in [
                        (55, "session/request_permission"),
                        (56, "fs/read_text_file"),
                        (57, "terminal/create"),
                    ] {
                        let args = json!({"ServerName":"loupist","ToolName":"read","Arguments":{}});
                        emit(&mut w,json!({"jsonrpc":"2.0","id":id,"method":action,"params":{
                            "sessionId":"current","toolCall":{"sessionUpdate":"tool_call","toolCallId":"fixture",
                            "status":"pending","name":"call_mcp_tool","kind":"execute","args":args,"rawInput":args},
                            "options":[{"kind":"allow_once","optionId":"allow"}]}})).await;
                        let response: Value =
                            serde_json::from_str(&lines.next_line().await.unwrap().unwrap())
                                .unwrap();
                        assert_eq!(response["id"], id);
                        if id == 55 {
                            assert_eq!(response["result"]["outcome"]["outcome"], "cancelled");
                        } else {
                            assert_eq!(response["error"]["code"], -32601);
                        }
                    }
                    emit(&mut w, chunk("current", "synthetic answer")).await;
                }
                emit(&mut w, json!({"jsonrpc":"2.0","id":id,"result":answer})).await;
            }
        });
        client.initialize().await.unwrap();
        let models = client
            .start(Path::new("disposable"), None, None)
            .await
            .unwrap();
        let messages = [crate::test_fixtures::chat_message(
            "user-1",
            ChatRole::User,
            "synthetic",
        )];
        assert_eq!(models.offered.len(), 1);
        assert!(client
            .prompt(&messages, "user-1", |_| Ok(()))
            .await
            .is_err());
        client.configure(models, "id-g", None).await.unwrap();
        let mut collected = String::new();
        client
            .prompt(&messages, "user-1", |chunk| {
                collected.push_str(chunk);
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(collected, "synthetic answer");
        assert!(client
            .prompt(&messages, "user-1", |_| Ok(()))
            .await
            .is_err());
        assert!(client
            .start(Path::new("another"), None, None)
            .await
            .is_err());
        peer.await.unwrap();
    }

    #[tokio::test]
    async fn discover_models_and_configure_accept_config_option_update_before_model_lock() {
        async fn emit(w: &mut (impl AsyncWrite + Unpin), v: Value) {
            let mut line = serde_json::to_vec(&v).unwrap();
            line.push(b'\n');
            w.write_all(&line).await.unwrap();
        }
        let config_options = |current_model: &str, current_thought: Option<&str>| {
            let mut options = vec![json!({
                "id": "model",
                "category": "model",
                "type": "select",
                "currentValue": current_model,
                "options": [
                    {"value": "gemini-fixed", "name": "Gemini Fixed"},
                    {"value": "gemini-think", "name": "Gemini Think"}
                ]
            })];
            if let Some(thought) = current_thought {
                options.push(json!({
                    "id": "thought_level",
                    "category": "thought_level",
                    "type": "select",
                    "currentValue": thought,
                    "options": [
                        {"value": "low", "name": "Low"},
                        {"value": "high", "name": "High"}
                    ]
                }));
            }
            options
        };

        // 1. discover_models: server emits config_option_update on session/set_config_option
        //    while self.selected_model is still None.
        let (client_io, server_io) = duplex(32 * 1024);
        let (r, w) = split(client_io);
        let mut client = Acp::new(BufReader::new(r), w);
        let (r, mut w) = split(server_io);
        let peer = tokio::spawn(async move {
            let mut lines = BufReader::new(r).lines();
            let init: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(init["method"], "initialize");
            emit(&mut w, json!({"jsonrpc":"2.0","id":init["id"],"result":{"protocolVersion":1,"authMethods":[{"id":"oauth-personal"}]}})).await;

            let open: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(open["method"], "session/new");
            emit(&mut w, json!({"jsonrpc":"2.0","id":open["id"],"result":{"sessionId":"s-discover","configOptions":config_options("gemini-fixed", None)}})).await;

            let set_model: Value =
                serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
            assert_eq!(set_model["method"], "session/set_config_option");
            assert_eq!(set_model["params"]["value"], "gemini-think");
            let updated = config_options("gemini-think", Some("low"));
            emit(&mut w, json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":"s-discover","update":{"sessionUpdate":"config_option_update","configOptions":updated}}})).await;
            emit(
                &mut w,
                json!({"jsonrpc":"2.0","id":set_model["id"],"result":{"configOptions":updated}}),
            )
            .await;
        });

        client.initialize().await.unwrap();
        let choices = client
            .start(Path::new("disposable"), None, None)
            .await
            .unwrap();
        let models = client.discover_models(choices).await.unwrap();
        assert_eq!(models.len(), 2);
        assert_eq!(models[1].id, "gemini-think");
        assert_eq!(
            models[1].thinking_level_map.get("high").map(String::as_str),
            Some("high")
        );
        peer.await.unwrap();

        // 2. configure: config_option_update during select_model / select_thinking succeeds,
        //    then pure model drift (thought unchanged) AND pure thinking drift (model unchanged)
        //    during session/prompt each independently fail closed after configure() locks them.
        for (session_id, drifted_options) in [
            (
                "s-model-drift",
                config_options("gemini-fixed", Some("high")),
            ),
            (
                "s-thought-drift",
                config_options("gemini-think", Some("low")),
            ),
        ] {
            let (client_io, server_io) = duplex(32 * 1024);
            let (r, w) = split(client_io);
            let mut client = Acp::new(BufReader::new(r), w);
            let (r, mut w) = split(server_io);
            let peer = tokio::spawn(async move {
                let mut lines = BufReader::new(r).lines();
                let init: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                emit(&mut w, json!({"jsonrpc":"2.0","id":init["id"],"result":{"protocolVersion":1,"authMethods":[{"id":"oauth-personal"}]}})).await;

                let open: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                emit(&mut w, json!({"jsonrpc":"2.0","id":open["id"],"result":{"sessionId":session_id,"configOptions":config_options("gemini-fixed", None)}})).await;

                let set_model: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                let after_model = config_options("gemini-think", Some("low"));
                emit(&mut w, json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session_id,"update":{"sessionUpdate":"config_option_update","configOptions":after_model}}})).await;
                emit(&mut w, json!({"jsonrpc":"2.0","id":set_model["id"],"result":{"configOptions":after_model}})).await;

                let set_thought: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                let after_thought = config_options("gemini-think", Some("high"));
                emit(&mut w, json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session_id,"update":{"sessionUpdate":"config_option_update","configOptions":after_thought}}})).await;
                emit(&mut w, json!({"jsonrpc":"2.0","id":set_thought["id"],"result":{"configOptions":after_thought}})).await;

                let prompt: Value =
                    serde_json::from_str(&lines.next_line().await.unwrap().unwrap()).unwrap();
                assert_eq!(prompt["method"], "session/prompt");
                emit(&mut w, json!({"jsonrpc":"2.0","method":"session/update","params":{"sessionId":session_id,"update":{"sessionUpdate":"config_option_update","configOptions":drifted_options}}})).await;
                emit(
                    &mut w,
                    json!({"jsonrpc":"2.0","id":prompt["id"],"result":{"stopReason":"end_turn"}}),
                )
                .await;
            });

            client.initialize().await.unwrap();
            let choices = client
                .start(Path::new("disposable"), None, None)
                .await
                .unwrap();
            let (model, level) = client
                .configure(choices, "gemini-think", Some("high"))
                .await
                .unwrap();
            assert_eq!(model.id, "gemini-think");
            assert_eq!(level, "high");
            let messages = [crate::test_fixtures::chat_message(
                "user-1",
                ChatRole::User,
                "synthetic",
            )];
            assert!(
                client
                    .prompt(&messages, "user-1", |_| Ok(()))
                    .await
                    .is_err(),
                "expected drift rejection for {session_id}"
            );
            peer.await.unwrap();
        }
    }
}

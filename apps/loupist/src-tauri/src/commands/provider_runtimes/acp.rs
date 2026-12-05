//! One official agent process owns one ACP session. A new turn starts with
//! session/new; prior conversation text is projected by the Chat host.
use crate::domain::{ChatMessage, ChatMessageStatus, ChatRole};
use serde_json::{json, Value};
use std::{io, path::Path};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Populate only a newly created application-owned vendor profile. The
/// official client handles authentication and stores its own session data.
pub(in crate::commands) fn initialize_profile(root: &Path) -> io::Result<()> {
    let agent = root.join("config/agents/loupist-chat");
    let config = root.join("antigravity-cli");
    std::fs::create_dir_all(&agent)?;
    std::fs::create_dir_all(&config)?;
    std::fs::write(agent.join("agent.md"), include_str!("antigravity-agent.md"))?;
    std::fs::write(
        config.join("settings.json"),
        include_str!("antigravity-settings.json"),
    )?;
    Ok(())
}

#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, PartialEq, Eq)]
pub(in crate::commands) struct GeminiModel {
    pub id: String,
    pub name: String,
}

impl GeminiModel {
    fn parse(id: &Value, name: &Value) -> Option<Self> {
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
        Some(Self {
            id: id.to_owned(),
            name: name.to_owned(),
        })
    }
}

pub(in crate::commands) struct SessionModels {
    pub offered: Vec<GeminiModel>,
    current: String,
    config_id: Option<String>,
}

impl SessionModels {
    fn from_response(response: &Value) -> io::Result<Self> {
        fn collect(items: &[Value], out: &mut Vec<GeminiModel>) {
            for item in items {
                if let Some(nested) = item["options"].as_array() {
                    collect(nested, out);
                } else if let Some(model) = GeminiModel::parse(&item["value"], &item["name"]) {
                    if !out.iter().any(|existing| existing.id == model.id) {
                        out.push(model);
                    }
                }
            }
        }
        let mut offered = Vec::new();
        let config = response["configOptions"].as_array().and_then(|options| {
            options
                .iter()
                .find(|opt| opt["category"] == "model" || opt["id"] == "model")
        });
        let (current, config_id) = if let Some(opt) = config {
            collect(opt["options"].as_array().ok_or_else(invalid)?, &mut offered);
            (
                opt["currentValue"].as_str(),
                opt["id"].as_str().map(str::to_owned),
            )
        } else {
            let models = &response["models"];
            for entry in models["availableModels"].as_array().ok_or_else(invalid)? {
                if let Some(model) = GeminiModel::parse(&entry["modelId"], &entry["name"]) {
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
        })
    }
}

/// The store snapshot ends at the newly admitted request. Rebuild from text
/// each turn; neither runtime's opaque cursor nor tool records cross providers.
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
            || message.delivery.is_some()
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
    next_id: u64,
    session: Option<String>,
    started: bool,
    prompted: bool,
    selected_model: Option<String>,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Unexpected Antigravity response",
    )
}

fn authentication_required(error: &Value) -> bool {
    if error["code"] != -32000 {
        return false;
    }
    let message = error["message"].as_str().unwrap_or_default();
    let data = error.get("data").map(Value::to_string).unwrap_or_default();
    let reason = format!("{message} {data}").to_ascii_lowercase();
    [
        "authentication required",
        "authentication is required",
        "unauthenticated",
        "not authenticated",
        "please sign in",
        "please log in",
        "login required",
        "sign-in required",
        "must authenticate",
    ]
    .iter()
    .any(|marker| reason.contains(marker))
}

impl<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin> Acp<R, W> {
    pub(in crate::commands) fn new(reader: R, writer: W) -> Self {
        Self {
            reader,
            writer,
            next_id: 0,
            session: None,
            started: false,
            prompted: false,
            selected_model: None,
        }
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
        let mut total = 0;
        for _ in 0..16_384 {
            const FRAME: usize = 1024 * 1024;
            let mut line = Vec::new();
            (&mut self.reader)
                .take((FRAME + 1) as u64)
                .read_until(b'\n', &mut line)
                .await?;
            total += line.len();
            if line.len() > FRAME || total > 16 * FRAME || line.last() != Some(&b'\n') {
                return Err(invalid());
            }
            let v: Value = serde_json::from_slice(&line)?;
            if v["jsonrpc"] != "2.0" {
                return Err(invalid());
            }
            if let Some(incoming) = v["method"].as_str() {
                if let Some(request_id) = v.get("id") {
                    // Neither an account grant nor conversation history grants
                    // an agent permission to read files or execute a command.
                    if incoming == "session/request_permission" {
                        self.write(json!({"jsonrpc":"2.0","id":request_id,"result":{"outcome":{"outcome":"cancelled"}}})).await?;
                    } else {
                        self.write(json!({"jsonrpc":"2.0","id":request_id,"error":{"code":-32601,"message":"Capability unavailable"}})).await?;
                    }
                } else if incoming == "session/update"
                    && method == "session/prompt"
                    && self
                        .session
                        .as_deref()
                        .is_some_and(|s| v["params"]["sessionId"] == s)
                {
                    let update = &v["params"]["update"];
                    match update["sessionUpdate"].as_str() {
                        Some("agent_message_chunk") if update["content"]["type"] == "text" => {
                            text(update["content"]["text"].as_str().ok_or_else(invalid)?)?;
                        }
                        Some("config_option_update") => {
                            if let Some(options) = update["configOptions"].as_array() {
                                if let Some(model) = options
                                    .iter()
                                    .find(|opt| opt["category"] == "model" || opt["id"] == "model")
                                {
                                    if model["currentValue"].as_str()
                                        != self.selected_model.as_deref()
                                    {
                                        return Err(invalid());
                                    }
                                }
                            } else {
                                return Err(invalid());
                            }
                        }
                        Some("tool_call" | "tool_call_update") => return Err(invalid()),
                        _ => {}
                    }
                }
                continue;
            }
            if v["id"].as_u64() != Some(id) {
                continue;
            }
            if let Some(error) = v.get("error") {
                return Err(if authentication_required(error) {
                    io::Error::new(
                        io::ErrorKind::PermissionDenied,
                        "Sign in to Google Antigravity",
                    )
                } else {
                    invalid()
                });
            }
            return v.get("result").cloned().ok_or_else(invalid);
        }
        Err(invalid())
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

    #[cfg(test)]
    pub(in crate::commands) async fn authenticate(&mut self) -> io::Result<()> {
        self.request("authenticate", json!({"methodId":"oauth-personal"}), |_| {
            Ok(())
        })
        .await?;
        Ok(())
    }

    #[cfg(any(target_os = "macos", windows, test))]
    pub(in crate::commands) async fn check_disconnected(
        &mut self,
        directory: &Path,
    ) -> io::Result<()> {
        match self.open_session(directory).await {
            Err(error) if error.kind() == io::ErrorKind::PermissionDenied => Ok(()),
            _ => Err(invalid()),
        }
    }

    async fn open_session(&mut self, directory: &Path) -> io::Result<Value> {
        if self.started {
            return Err(invalid());
        }
        self.started = true;
        self.request(
            "session/new",
            json!({"cwd":directory,"mcpServers":[]}),
            |_| Ok(()),
        )
        .await
    }

    pub(in crate::commands) async fn start(
        &mut self,
        directory: &Path,
    ) -> io::Result<SessionModels> {
        let opened = self.open_session(directory).await?;
        let id = opened["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
            .ok_or_else(invalid)?;
        self.session = Some(id.to_owned());
        SessionModels::from_response(&opened)
    }

    pub(in crate::commands) async fn select_model(
        &mut self,
        available: &SessionModels,
        model: &GeminiModel,
    ) -> io::Result<()> {
        if !available.offered.contains(model) {
            return Err(invalid());
        }
        if available.current == model.id {
            self.selected_model = Some(model.id.clone());
            return Ok(());
        }
        let session = self.session.as_deref().ok_or_else(invalid)?;
        if let Some(config_id) = available.config_id.as_deref() {
            let result = self
                .request(
                    "session/set_config_option",
                    json!({"sessionId":session,"configId":config_id,"value":model.id}),
                    |_| Ok(()),
                )
                .await?;
            let after = SessionModels::from_response(&result)?;
            if after.current != model.id {
                return Err(invalid());
            }
        } else {
            self.request(
                "session/set_model",
                json!({"sessionId":session,"modelId":model.id}),
                |_| Ok(()),
            )
            .await?;
        }
        self.selected_model = Some(model.id.clone());
        Ok(())
    }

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
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::{duplex, split, BufReader};

    #[test]
    fn generic_errors_do_not_establish_a_signed_out_session() {
        assert!(authentication_required(
            &json!({"code":-32000,"message":"Authentication required"})
        ));
        assert!(!authentication_required(
            &json!({"code":-32000,"message":"Permission denied"})
        ));
        assert!(!authentication_required(
            &json!({"code":-32601,"message":"Authentication required"})
        ));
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
                (2, "authenticate", json!({})),
                (
                    3,
                    "session/new",
                    json!({"sessionId":"current","models":{"currentModelId":"id-x","availableModels":[{"modelId":"id-g","name":"Gemini Fixture"},{"modelId":"id-x","name":"Other vendor"}]}}),
                ),
                (4, "session/set_model", json!({})),
                (5, "session/prompt", json!({"stopReason":"end_turn"})),
            ] {
                let line = lines.next_line().await.unwrap().unwrap();
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["method"], method);
                match method {
                    "initialize" => assert_eq!(req["params"]["clientCapabilities"], json!({})),
                    "authenticate" => assert_eq!(req["params"]["methodId"], "oauth-personal"),
                    "session/new" => assert_eq!(req["params"]["mcpServers"], json!([])),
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
                        emit(&mut w,json!({"jsonrpc":"2.0","id":id,"method":action,"params":{"sessionId":"current"}})).await;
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
        client.authenticate().await.unwrap();
        let models = client.start(Path::new("disposable")).await.unwrap();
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
        client
            .select_model(&models, &models.offered[0])
            .await
            .unwrap();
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
        assert!(client.start(Path::new("another")).await.is_err());
        peer.await.unwrap();
    }
}

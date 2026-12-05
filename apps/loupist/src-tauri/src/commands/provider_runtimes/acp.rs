//! One official agent process owns one ACP session. A new turn starts with
//! session/new; prior conversation text is projected by the Chat host.
use serde_json::{json, Value};
use std::{io, path::Path};
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncReadExt, AsyncWrite, AsyncWriteExt};

/// Populate only a newly created application-owned vendor profile. The
/// official client handles authentication and stores its own session data.
pub(super) fn initialize_profile(root: &Path) -> io::Result<()> {
    let agent = root.join("config/agents/loupist-chat");
    let config = root.join("antigravity-cli");
    std::fs::create_dir_all(&agent)?;
    std::fs::create_dir(&config)?;
    std::fs::write(agent.join("agent.md"), include_str!("antigravity-agent.md"))?;
    std::fs::write(
        config.join("settings.json"),
        include_str!("antigravity-settings.json"),
    )?;
    Ok(())
}

pub(super) struct Acp<R, W> {
    reader: R,
    writer: W,
    next_id: u64,
    session: Option<String>,
    started: bool,
    prompted: bool,
}

fn invalid() -> io::Error {
    io::Error::new(
        io::ErrorKind::InvalidData,
        "Unexpected Antigravity response",
    )
}

impl<R: AsyncBufRead + Unpin, W: AsyncWrite + Unpin> Acp<R, W> {
    pub(super) fn new(reader: R, writer: W) -> Self {
        Self {
            reader,
            writer,
            next_id: 0,
            session: None,
            started: false,
            prompted: false,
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
                return Err(if error["code"] == -32000 {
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

    pub(super) async fn initialize(&mut self) -> io::Result<()> {
        let hello = self
            .request(
                "initialize",
                json!({"protocolVersion":1,"clientCapabilities":{},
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
        Ok(())
    }

    pub(super) async fn authenticate(&mut self) -> io::Result<()> {
        self.request("authenticate", json!({"methodId":"oauth-personal"}), |_| {
            Ok(())
        })
        .await?;
        Ok(())
    }

    pub(super) async fn start(&mut self, directory: &Path) -> io::Result<Value> {
        if self.started {
            return Err(invalid());
        }
        self.started = true;
        let opened = self
            .request(
                "session/new",
                json!({"cwd":directory,"mcpServers":[]}),
                |_| Ok(()),
            )
            .await?;
        let id = opened["sessionId"]
            .as_str()
            .filter(|s| !s.is_empty() && s.len() <= 256 && !s.chars().any(char::is_control))
            .ok_or_else(invalid)?;
        self.session = Some(id.to_owned());
        Ok(opened)
    }

    pub(super) async fn prompt(
        &mut self,
        message: &str,
        delta: impl FnMut(&str) -> io::Result<()>,
    ) -> io::Result<()> {
        if self.prompted {
            return Err(invalid());
        }
        let session = self.session.clone().ok_or_else(invalid)?;
        self.prompted = true;
        let reply = self
            .request(
                "session/prompt",
                json!({"sessionId":session,
            "prompt":[{"type":"text","text":message}]}),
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
                (3, "session/new", json!({"sessionId":"current"})),
                (4, "session/prompt", json!({"stopReason":"end_turn"})),
            ] {
                let line = lines.next_line().await.unwrap().unwrap();
                let req: Value = serde_json::from_str(&line).unwrap();
                assert_eq!(req["method"], method);
                match method {
                    "initialize" => assert_eq!(req["params"]["clientCapabilities"], json!({})),
                    "authenticate" => assert_eq!(req["params"]["methodId"], "oauth-personal"),
                    "session/new" => assert_eq!(req["params"]["mcpServers"], json!([])),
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
        client.start(Path::new("disposable")).await.unwrap();
        let mut collected = String::new();
        client
            .prompt("synthetic", |chunk| {
                collected.push_str(chunk);
                Ok(())
            })
            .await
            .unwrap();
        assert_eq!(collected, "synthetic answer");
        assert!(client.prompt("duplicate", |_| Ok(())).await.is_err());
        assert!(client.start(Path::new("another")).await.is_err());
        peer.await.unwrap();
    }
}

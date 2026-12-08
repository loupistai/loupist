//! Turn-scoped, in-process Loupist MCP server exposing Loupist's financial research,
//! workspace, memory, and automation tools to Antigravity (`agy`) over Streamable HTTP.

pub(crate) mod adapter;
pub(crate) mod catalog;
mod http_server;
pub(crate) mod workspace_mcp;

use std::{
    collections::BTreeSet,
    io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU32, Ordering},
        Arc,
    },
};

use serde_json::Value;
use tokio::{sync::watch, task::JoinHandle};

use crate::broker::{new_broker_token, InProcessBroker, ToolExecutor, ToolPolicy};

use adapter::McpAdapter;

/// Fail-closed initial peer PID until `set_peer_pid` binds the spawned child PID.
const PEER_PID_UNSET: u32 = u32::MAX;

#[cfg(unix)]
const MAX_UNIX_SOCKET_PATH_BYTES: usize = 90;

#[derive(Clone, Debug)]
pub(crate) struct McpConnectionTool {
    pub name: String,
    pub server_id: String,
    pub mcp_name: String,
    pub description: String,
    pub input_schema: Value,
}

pub(crate) struct McpBridgeConfig {
    pub policy: ToolPolicy,
    pub executor: Arc<dyn ToolExecutor>,
    pub broker_dir: PathBuf,
    pub workspace_dir: PathBuf,
    pub enabled_capabilities: BTreeSet<String>,
    pub preloaded_capabilities: BTreeSet<String>,
    pub initial_mcp_tools: Vec<McpConnectionTool>,
}

pub(crate) struct McpBridgeHandle {
    pub mcp_url: String,
    pub socket_path: PathBuf,
    pub token: String,
    expected_peer_pid: Arc<AtomicU32>,
    shutdown: watch::Sender<bool>,
    task: Option<JoinHandle<()>>,
    _short_dir: Option<tempfile::TempDir>,
}

impl McpBridgeHandle {
    pub(crate) async fn start(config: McpBridgeConfig) -> io::Result<Self> {
        let token = new_broker_token();
        let session_id = new_broker_token();
        let broker = Arc::new(InProcessBroker::new(config.policy, config.executor));
        let adapter = McpAdapter::new(
            broker,
            config.workspace_dir,
            config.enabled_capabilities,
            config.preloaded_capabilities,
            config.initial_mcp_tools,
        );
        let expected_peer_pid = Arc::new(AtomicU32::new(PEER_PID_UNSET));
        let (shutdown, shutdown_rx) = watch::channel(false);

        #[cfg(unix)]
        let (mcp_url, socket_path, task, short_dir) = {
            let (socket_path, short_dir) = prepare_unix_socket_path(&config.broker_dir)?;
            let _ = std::fs::remove_file(&socket_path);
            let listener = tokio::net::UnixListener::bind(&socket_path)?;
            {
                use std::os::unix::fs::PermissionsExt;
                let _ =
                    std::fs::set_permissions(&socket_path, std::fs::Permissions::from_mode(0o600));
            }
            let canonical_sock = socket_path
                .canonicalize()
                .unwrap_or_else(|_| socket_path.clone());
            let mcp_url = format!("unix://{}", canonical_sock.display());
            let pid_ref = Arc::clone(&expected_peer_pid);
            let token_clone = token.clone();
            let session_clone = session_id.clone();
            let handle = tokio::spawn(async move {
                http_server::serve_unix(
                    listener,
                    adapter,
                    token_clone,
                    session_clone,
                    pid_ref,
                    shutdown_rx,
                )
                .await;
            });
            (mcp_url, canonical_sock, handle, short_dir)
        };

        #[cfg(windows)]
        let (mcp_url, socket_path, task, short_dir) = {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
            let port = listener.local_addr()?.port();
            let mcp_url = format!("http://127.0.0.1:{port}/mcp");
            let token_clone = token.clone();
            let session_clone = session_id.clone();
            let handle = tokio::spawn(async move {
                http_server::serve_tcp(
                    listener,
                    port,
                    adapter,
                    token_clone,
                    session_clone,
                    shutdown_rx,
                )
                .await;
            });
            (mcp_url, PathBuf::new(), handle, None)
        };

        Ok(Self {
            mcp_url,
            socket_path,
            token,
            expected_peer_pid,
            shutdown,
            task: Some(task),
            _short_dir: short_dir,
        })
    }

    pub(crate) fn set_peer_pid(&self, pid: u32) {
        self.expected_peer_pid.store(pid, Ordering::Release);
    }

    pub(crate) fn socket_path_opt(&self) -> Option<&Path> {
        if self.socket_path.as_os_str().is_empty() {
            None
        } else {
            Some(self.socket_path.as_path())
        }
    }

    pub(crate) async fn shutdown(mut self) {
        let _ = self.shutdown.send(true);
        if let Some(mut task) = self.task.take() {
            if tokio::time::timeout(std::time::Duration::from_secs(2), &mut task)
                .await
                .is_err()
            {
                task.abort();
                let _ = task.await;
            }
        }
        #[cfg(unix)]
        if !self.socket_path.as_os_str().is_empty() {
            let _ = std::fs::remove_file(&self.socket_path);
        }
    }
}

impl Drop for McpBridgeHandle {
    fn drop(&mut self) {
        let _ = self.shutdown.send(true);
        if let Some(task) = self.task.take() {
            task.abort();
        }
        #[cfg(unix)]
        if !self.socket_path.as_os_str().is_empty() {
            let _ = std::fs::remove_file(&self.socket_path);
        }
    }
}

#[cfg(unix)]
fn prepare_unix_socket_path(broker_dir: &Path) -> io::Result<(PathBuf, Option<tempfile::TempDir>)> {
    std::fs::create_dir_all(broker_dir)?;
    let candidate_dir = broker_dir
        .canonicalize()
        .unwrap_or_else(|_| broker_dir.to_path_buf());
    let suffix = &uuid::Uuid::new_v4().simple().to_string()[..12];
    let candidate = candidate_dir.join(format!("mcp-{suffix}.sock"));
    if candidate.as_os_str().len() < MAX_UNIX_SOCKET_PATH_BYTES {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&candidate_dir, std::fs::Permissions::from_mode(0o700));
        return Ok((candidate, None));
    }

    // macOS AF_UNIX SUN_LEN is 104 bytes; fall back to a private 0700 dir in /tmp.
    let short_base = Path::new("/tmp");
    let canonical_base = short_base
        .canonicalize()
        .unwrap_or_else(|_| short_base.to_path_buf());
    let temp = tempfile::Builder::new()
        .prefix("lm")
        .tempdir_in(&canonical_base)?;
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::set_permissions(temp.path(), std::fs::Permissions::from_mode(0o700))?;
    }
    let sock = temp.path().join("mcp.sock");
    Ok((sock, Some(temp)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::broker::{BrokerError, ToolMethod};
    use async_trait::async_trait;
    use serde_json::json;
    #[cfg(unix)]
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    struct MockExecutor {
        calls: std::sync::Mutex<Vec<(String, Value, String)>>,
        committed: std::sync::Mutex<Vec<String>>,
        discarded: std::sync::Mutex<Vec<String>>,
    }

    impl MockExecutor {
        fn new() -> Self {
            Self {
                calls: std::sync::Mutex::new(Vec::new()),
                committed: std::sync::Mutex::new(Vec::new()),
                discarded: std::sync::Mutex::new(Vec::new()),
            }
        }
    }

    #[async_trait]
    impl ToolExecutor for MockExecutor {
        fn tool_trace(&self) -> Option<Arc<crate::broker::ToolTraceCapture>> {
            None
        }

        async fn execute(
            &self,
            _policy: &ToolPolicy,
            method: ToolMethod,
            _params: Value,
        ) -> Result<Value, BrokerError> {
            Err(BrokerError::Execution(format!(
                "unexpected unattributed call to {}",
                method.as_str()
            )))
        }

        async fn execute_attributed(
            &self,
            _policy: &ToolPolicy,
            method: ToolMethod,
            params: Value,
            delivery_id: &str,
            _call_id: Option<String>,
        ) -> Result<Value, BrokerError> {
            self.calls.lock().unwrap().push((
                method.as_str().to_owned(),
                params.clone(),
                delivery_id.to_owned(),
            ));
            if method == ToolMethod::NativeAuthorize {
                if params
                    .get("path")
                    .and_then(Value::as_str)
                    .is_some_and(|p| p.contains(".loupist"))
                {
                    return Err(BrokerError::ProtectedPath);
                }
                return Err(BrokerError::ProtectedPath);
            }
            if method == ToolMethod::NoteSave {
                return Ok(json!({ "saved": true }));
            }
            if method == ToolMethod::WebSearch {
                return Ok(json!({ "results": [{ "title": "AAPL 10-K" }] }));
            }
            Err(BrokerError::MethodDenied)
        }

        async fn commit_delivery(
            &self,
            _policy: &ToolPolicy,
            delivery_id: &str,
        ) -> Result<(), BrokerError> {
            self.committed.lock().unwrap().push(delivery_id.to_owned());
            Ok(())
        }

        async fn discard_delivery(&self, _policy: &ToolPolicy, delivery_id: &str) {
            self.discarded.lock().unwrap().push(delivery_id.to_owned());
        }
    }

    fn test_policy(use_memory: bool, propose_memory: bool) -> ToolPolicy {
        ToolPolicy {
            loupist_id: "loupist-test".into(),
            session_id: "thread-test".into(),
            use_memory,
            propose_memory_updates: propose_memory,
            memory_proposal_budget: 1,
            as_of: None,
            display_currency: None,
        }
    }

    #[cfg(unix)]
    async fn send_unix_http_headers(
        sock: &Path,
        method: &str,
        host: &str,
        auth: Option<&str>,
        extra_headers: &[(&str, &str)],
        body: &str,
    ) -> (u16, String) {
        let mut stream = tokio::net::UnixStream::connect(sock).await.unwrap();
        let mut req = format!(
            "{method} /mcp HTTP/1.1\r\nHost: {host}\r\nConnection: close\r\nContent-Type: application/json\r\nContent-Length: {}\r\n",
            body.len()
        );
        if let Some(auth) = auth {
            req.push_str(&format!("Authorization: {auth}\r\n"));
        }
        for (name, val) in extra_headers {
            req.push_str(&format!("{name}: {val}\r\n"));
        }
        req.push_str("\r\n");
        req.push_str(body);
        stream.write_all(req.as_bytes()).await.unwrap();
        let mut raw = Vec::new();
        stream.read_to_end(&mut raw).await.unwrap();
        let text = String::from_utf8_lossy(&raw).into_owned();
        let (head, resp_body) = text.split_once("\r\n\r\n").unwrap_or((&text, ""));
        let code = head
            .lines()
            .next()
            .and_then(|l| l.split_whitespace().nth(1))
            .and_then(|s| s.parse::<u16>().ok())
            .unwrap_or(0);
        (code, resp_body.to_owned())
    }

    #[cfg(unix)]
    async fn send_unix_http(
        sock: &Path,
        method: &str,
        host: &str,
        auth: Option<&str>,
        body: &str,
    ) -> (u16, String) {
        send_unix_http_headers(sock, method, host, auth, &[], body).await
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mcp_server_enforces_peer_pid_host_bearer_and_executes_tools() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let executor = Arc::new(MockExecutor::new());
        let mut enabled = BTreeSet::new();
        enabled.insert("web-research".into());
        enabled.insert("memory-save".into());

        let handle = McpBridgeHandle::start(McpBridgeConfig {
            policy: test_policy(true, true),
            executor: executor.clone(),
            broker_dir: tmp.path().join("run"),
            workspace_dir: ws.clone(),
            enabled_capabilities: enabled,
            preloaded_capabilities: BTreeSet::new(),
            initial_mcp_tools: vec![],
        })
        .await
        .unwrap();

        // Fail-closed before set_peer_pid
        let mut early = tokio::net::UnixStream::connect(&handle.socket_path)
            .await
            .unwrap();
        let _ = early
            .write_all(b"POST /mcp HTTP/1.1\r\nHost: localhost\r\n\r\n")
            .await;
        let mut early_buf = Vec::new();
        let _ = early.read_to_end(&mut early_buf).await;
        assert!(
            early_buf.is_empty(),
            "peer must be closed before set_peer_pid"
        );

        handle.set_peer_pid(std::process::id());

        // Host header check -> 403
        let (code, _) = send_unix_http(
            &handle.socket_path,
            "POST",
            "evil.example.com",
            Some(&format!("Bearer {}", handle.token)),
            "{}",
        )
        .await;
        assert_eq!(code, 403);

        // Origin header check -> 403 (anti-CSRF)
        let (code, _) = send_unix_http_headers(
            &handle.socket_path,
            "POST",
            "localhost",
            Some(&format!("Bearer {}", handle.token)),
            &[("Origin", "https://evil.example")],
            "{}",
        )
        .await;
        assert_eq!(code, 403);

        // Missing or wrong bearer -> 401
        let (code, _) = send_unix_http(&handle.socket_path, "POST", "localhost", None, "{}").await;
        assert_eq!(code, 401);
        let (code, _) = send_unix_http(
            &handle.socket_path,
            "POST",
            "localhost",
            Some("Bearer wrong"),
            "{}",
        )
        .await;
        assert_eq!(code, 401);

        // Valid initialize -> 200
        let (code, body) = send_unix_http(
            &handle.socket_path,
            "POST",
            "localhost",
            Some(&format!("Bearer {}", handle.token)),
            &json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-03-26"}}).to_string(),
        )
        .await;
        assert_eq!(code, 200);
        let parsed: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(parsed["result"]["serverInfo"]["name"], "loupist");

        // tools/list returns web_search and workspace tools, never disabled charts
        let (code, body) = send_unix_http(
            &handle.socket_path,
            "POST",
            "localhost",
            Some(&format!("Bearer {}", handle.token)),
            &json!({"jsonrpc":"2.0","id":2,"method":"tools/list","params":{}}).to_string(),
        )
        .await;
        assert_eq!(code, 200);
        let listed: Value = serde_json::from_str(&body).unwrap();
        let names: Vec<&str> = listed["result"]["tools"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|t| t["name"].as_str())
            .collect();
        assert!(names.contains(&"web_search"));
        assert!(names.contains(&"read"));
        assert!(names.contains(&"mcp_call"));
        assert!(!names.contains(&"chart_publish"));

        // tools/call web_search -> 200 non-error
        let (code, body) = send_unix_http(
            &handle.socket_path,
            "POST",
            "localhost",
            Some(&format!("Bearer {}", handle.token)),
            &json!({"jsonrpc":"2.0","id":3,"method":"tools/call","params":{"name":"web_search","arguments":{"query":"AAPL"}}}).to_string(),
        )
        .await;
        assert_eq!(code, 200);
        let res: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(res["result"]["isError"], false);

        // Staged save commits delivery only on Ok
        let (code, body) = send_unix_http(
            &handle.socket_path,
            "POST",
            "localhost",
            Some(&format!("Bearer {}", handle.token)),
            &json!({"jsonrpc":"2.0","id":4,"method":"tools/call","params":{"name":"note_save","arguments":{"note":"x"}}}).to_string(),
        )
        .await;
        assert_eq!(code, 200);
        let note_res: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(note_res["result"]["isError"], false);
        assert_eq!(executor.committed.lock().unwrap().len(), 2);

        // Protected path refusal flows through NativeAuthorize -> isError=true
        let (code, body) = send_unix_http(
            &handle.socket_path,
            "POST",
            "localhost",
            Some(&format!("Bearer {}", handle.token)),
            &json!({"jsonrpc":"2.0","id":5,"method":"tools/call","params":{"name":"read","arguments":{"path":".loupist/secret"}}}).to_string(),
        )
        .await;
        assert_eq!(code, 200);
        let read_res: Value = serde_json::from_str(&body).unwrap();
        assert_eq!(read_res["result"]["isError"], true);

        handle.shutdown().await;
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn capability_load_activates_enabled_on_demand_component() {
        let tmp = tempfile::tempdir().unwrap();
        let ws = tmp.path().join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let executor = Arc::new(MockExecutor::new());
        let mut enabled = BTreeSet::new();
        enabled.insert("charts".into());

        let broker = Arc::new(InProcessBroker::new(test_policy(false, false), executor));
        let adapter = adapter::McpAdapter::new(broker, ws, enabled, BTreeSet::new(), vec![]);

        // Enabled component tools are exposed eagerly for Antigravity compatibility
        assert!(adapter
            .registered_tool_names()
            .iter()
            .any(|n| n == "chart_publish"));
        assert!(adapter
            .registered_tool_names()
            .iter()
            .any(|n| n == "mcp_call"));

        // Disabled component tool stays hidden/denied
        let outcome = adapter
            .handle_rpc(json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"dart_filings_list","arguments":{}}}))
            .await;
        let adapter::DispatchOutcome::Response(resp) = outcome else {
            panic!("expected response");
        };
        assert_eq!(resp["error"]["code"], -32602);

        // capability_load confirms loaded component cleanly
        let outcome = adapter
            .handle_rpc(json!({"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"capability_load","arguments":{"id":"charts"}}}))
            .await;
        let adapter::DispatchOutcome::Response(resp) = outcome else {
            panic!("expected response");
        };
        assert_eq!(resp["result"]["isError"], false);
        assert!(adapter
            .registered_tool_names()
            .iter()
            .any(|n| n == "chart_publish"));
    }
}

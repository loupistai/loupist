//! Lightweight Tokio HTTP/1.1 Streamable HTTP transport for the Loupist MCP bridge.
//! Enforces strict localhost `Host` checks, constant-time 256-bit Bearer authentication,
//! bounded body size, and (on macOS/Linux) kernel peer UID + PID/PGID checks.

#[cfg(unix)]
use std::sync::atomic::{AtomicU32, Ordering};
use std::{collections::HashMap, io, sync::Arc};

use tokio::{
    io::{AsyncBufReadExt, AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, BufReader},
    sync::{broadcast, watch},
};

use super::adapter::{DispatchOutcome, McpAdapter};

const MAX_HEADER_BYTES: usize = 32 * 1024;
const MAX_CONNECTIONS: usize = 32;
const MAX_BODY_BYTES: usize = 5 * 1024 * 1024;

#[cfg(unix)]
pub(crate) async fn serve_unix(
    listener: tokio::net::UnixListener,
    adapter: Arc<McpAdapter>,
    token: String,
    session_id: String,
    expected_peer_pid: Arc<AtomicU32>,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut handlers = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown) => break,
            _ = handlers.join_next(), if !handlers.is_empty() => {},
            accepted = listener.accept(), if handlers.len() < MAX_CONNECTIONS => {
                let Ok((stream, _)) = accepted else {
                    break;
                };
                if !verify_unix_peer(&stream, expected_peer_pid.load(Ordering::Acquire)) {
                    drop(stream);
                    continue;
                }
                let adapter = Arc::clone(&adapter);
                let token = token.clone();
                let session_id = session_id.clone();
                let conn_shutdown = shutdown.clone();
                handlers.spawn(async move {
                    let _ = handle_http_connection(
                        stream,
                        &adapter,
                        &token,
                        &session_id,
                        None,
                        conn_shutdown,
                    )
                    .await;
                });
            }
        }
    }
    drop(listener);
    while handlers.join_next().await.is_some() {}
}

#[cfg(windows)]
pub(crate) async fn serve_tcp(
    listener: tokio::net::TcpListener,
    bound_port: u16,
    adapter: Arc<McpAdapter>,
    token: String,
    session_id: String,
    mut shutdown: watch::Receiver<bool>,
) {
    let mut handlers = tokio::task::JoinSet::new();
    loop {
        tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown) => break,
            _ = handlers.join_next(), if !handlers.is_empty() => {},
            accepted = listener.accept(), if handlers.len() < MAX_CONNECTIONS => {
                let Ok((stream, peer)) = accepted else {
                    break;
                };
                if !peer.ip().is_loopback() {
                    drop(stream);
                    continue;
                }
                let adapter = Arc::clone(&adapter);
                let token = token.clone();
                let session_id = session_id.clone();
                let conn_shutdown = shutdown.clone();
                handlers.spawn(async move {
                    let _ = handle_http_connection(
                        stream,
                        &adapter,
                        &token,
                        &session_id,
                        Some(bound_port),
                        conn_shutdown,
                    )
                    .await;
                });
            }
        }
    }
    drop(listener);
    while handlers.join_next().await.is_some() {}
}

async fn wait_shutdown(shutdown: &mut watch::Receiver<bool>) {
    if *shutdown.borrow_and_update() {
        return;
    }
    loop {
        if shutdown.changed().await.is_err() || *shutdown.borrow_and_update() {
            return;
        }
    }
}

#[cfg(target_os = "macos")]
fn verify_unix_peer(stream: &tokio::net::UnixStream, expected_pid: u32) -> bool {
    use std::os::fd::AsRawFd;

    let expected = match i32::try_from(expected_pid) {
        Ok(pid) if pid > 0 => pid,
        _ => return false,
    };
    let fd = stream.as_raw_fd();
    let mut euid: libc::uid_t = libc::uid_t::MAX;
    let mut egid: libc::gid_t = libc::gid_t::MAX;
    if unsafe { libc::getpeereid(fd, &mut euid, &mut egid) } != 0 {
        return false;
    }
    if euid != unsafe { libc::geteuid() } {
        return false;
    }
    let mut pid: libc::pid_t = 0;
    let mut len = std::mem::size_of::<libc::pid_t>() as libc::socklen_t;
    let ok = unsafe {
        libc::getsockopt(
            fd,
            libc::SOL_LOCAL,
            libc::LOCAL_PEERPID,
            (&mut pid as *mut libc::pid_t).cast(),
            &mut len,
        )
    };
    if ok != 0 || pid <= 0 {
        return false;
    }
    if pid == expected {
        return true;
    }
    let pgrp = unsafe { libc::getpgid(pid) };
    pgrp > 0 && pgrp == expected
}

#[cfg(all(unix, not(target_os = "macos")))]
fn verify_unix_peer(stream: &tokio::net::UnixStream, expected_pid: u32) -> bool {
    let Ok(expected) = i32::try_from(expected_pid) else {
        return false;
    };
    if expected <= 0 {
        return false;
    }
    let Ok(cred) = stream.peer_cred() else {
        return false;
    };
    if cred.uid() != unsafe { libc::geteuid() } {
        return false;
    }
    let Some(pid) = cred.pid() else {
        return false;
    };
    if pid == expected {
        return true;
    }
    let pgrp = unsafe { libc::getpgid(pid) };
    pgrp > 0 && pgrp == expected
}

struct HttpRequestHead {
    method: String,
    target: String,
    headers: HashMap<String, String>,
}

pub(super) async fn handle_http_connection<S>(
    stream: S,
    adapter: &McpAdapter,
    expected_token: &str,
    session_id: &str,
    required_port: Option<u16>,
    mut shutdown: watch::Receiver<bool>,
) -> io::Result<()>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let (read_half, mut writer) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);
    loop {
        let mut delivery = adapter.delivery();
        let response = respond(
            &mut reader,
            &mut writer,
            adapter,
            &mut delivery,
            expected_token,
            session_id,
            required_port,
        );
        let result = tokio::select! {
            biased;
            _ = wait_shutdown(&mut shutdown) => None,
            result = response => Some(result),
        };
        match result {
            Some(Ok(keep_alive)) => {
                // Every response writer has completed write_all and flush.
                delivery.commit().await.map_err(io::Error::other)?;
                if !keep_alive {
                    return Ok(());
                }
            }
            interrupted => {
                delivery.discard().await;
                return interrupted.transpose().map(|_| ());
            }
        }
    }
}

/// Writes and flushes one response. The caller settles its broker receipt.
async fn respond<R: AsyncRead + Unpin, W: AsyncWrite + Unpin>(
    reader: &mut BufReader<R>,
    writer: &mut W,
    adapter: &McpAdapter,
    delivery: &mut crate::broker::BrokerDelivery<'_>,
    expected_token: &str,
    session_id: &str,
    required_port: Option<u16>,
) -> io::Result<bool> {
    let head = match read_http_head(reader).await {
        Ok(Some(head)) => head,
        Ok(None) => return Ok(false),
        Err(HttpParseError::PayloadTooLarge) => {
            write_simple_response(writer, "413 Payload Too Large", "Payload too large", true)
                .await?;
            return Ok(false);
        }
        Err(HttpParseError::BadRequest) => {
            write_simple_response(writer, "400 Bad Request", "Bad request", true).await?;
            return Ok(false);
        }
        Err(HttpParseError::Io(err)) => return Err(err),
    };
    let close_after = head
        .headers
        .get("connection")
        .is_some_and(|v| v.eq_ignore_ascii_case("close"));

    if head.headers.contains_key("origin") {
        write_simple_response(writer, "403 Forbidden", "Origin not allowed", true).await?;
        return Ok(false);
    }

    if !valid_host_header(head.headers.get("host").map(String::as_str), required_port) {
        write_simple_response(writer, "403 Forbidden", "Invalid Host", true).await?;
        return Ok(false);
    }

    if !valid_bearer_auth(
        head.headers.get("authorization").map(String::as_str),
        expected_token,
    ) {
        write_simple_response(writer, "401 Unauthorized", "Unauthorized", true).await?;
        return Ok(false);
    }

    let body = match read_http_body(reader, writer, &head.headers).await {
        Ok(body) => body,
        Err(HttpParseError::PayloadTooLarge) => {
            write_simple_response(writer, "413 Payload Too Large", "Payload too large", true)
                .await?;
            return Ok(false);
        }
        Err(HttpParseError::BadRequest) => {
            write_simple_response(writer, "400 Bad Request", "Bad request", true).await?;
            return Ok(false);
        }
        Err(HttpParseError::Io(err)) => return Err(err),
    };

    let path = head.target.split('?').next().unwrap_or("");
    if path != "/mcp" {
        write_simple_response(writer, "404 Not Found", "Not found", close_after).await?;
        return Ok(!close_after);
    }

    if let Some(client_session) = head.headers.get("mcp-session-id") {
        if !crate::broker::constant_time_eq(client_session.as_bytes(), session_id.as_bytes()) {
            write_simple_response(writer, "404 Not Found", "Unknown session", close_after).await?;
            return Ok(!close_after);
        }
    }

    let has_session = head.headers.contains_key("mcp-session-id");
    if !has_session && head.method != "POST" {
        write_simple_response(writer, "400 Bad Request", "Missing session", close_after).await?;
        return Ok(!close_after);
    }
    match head.method.as_str() {
        "POST" => {
            let parsed: serde_json::Value = match serde_json::from_slice(&body) {
                Ok(v) => v,
                Err(_) if !has_session => {
                    write_simple_response(
                        writer,
                        "400 Bad Request",
                        "Invalid session request",
                        close_after,
                    )
                    .await?;
                    return Ok(!close_after);
                }
                Err(_) => {
                    write_json_response(
                        writer,
                        "400 Bad Request",
                        session_id,
                        &serde_json::json!({
                            "jsonrpc": "2.0",
                            "id": serde_json::Value::Null,
                            "error": { "code": -32700, "message": "Parse error" }
                        })
                        .to_string(),
                        close_after,
                    )
                    .await?;
                    return Ok(!close_after);
                }
            };
            if !has_session
                && !(parsed["method"] == "initialize"
                    && parsed["jsonrpc"] == "2.0"
                    && !parsed["id"].is_null())
            {
                write_simple_response(writer, "400 Bad Request", "Missing session", close_after)
                    .await?;
                return Ok(!close_after);
            }
            match adapter.handle_rpc(parsed, delivery).await {
                DispatchOutcome::Response(value) => {
                    let body = value.to_string();
                    write_json_response(writer, "200 OK", session_id, &body, close_after).await?;
                }
                DispatchOutcome::Accepted => {
                    write_accepted_response(writer, session_id, close_after).await?;
                }
            }
        }
        "GET" => {
            serve_sse_notifications(writer, session_id, adapter.subscribe_notifications()).await?;
            return Ok(false);
        }
        "DELETE" => {
            write_accepted_response(writer, session_id, true).await?;
            return Ok(false);
        }
        _ => {
            write_simple_response(
                writer,
                "405 Method Not Allowed",
                "Method not allowed",
                close_after,
            )
            .await?;
        }
    }

    Ok(!close_after)
}

async fn serve_sse_notifications<W: AsyncWrite + Unpin>(
    writer: &mut W,
    session_id: &str,
    mut rx: broadcast::Receiver<String>,
) -> io::Result<()> {
    let head = format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nCache-Control: no-cache\r\nConnection: close\r\nMcp-Session-Id: {session_id}\r\n\r\n"
    );
    writer.write_all(head.as_bytes()).await?;
    writer.flush().await?;
    loop {
        match rx.recv().await {
            Ok(data) => {
                let event = format!("event: message\ndata: {data}\n\n");
                if writer.write_all(event.as_bytes()).await.is_err() {
                    break;
                }
                if writer.flush().await.is_err() {
                    break;
                }
            }
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => break,
        }
    }
    Ok(())
}

enum HttpParseError {
    BadRequest,
    PayloadTooLarge,
    Io(io::Error),
}

impl From<io::Error> for HttpParseError {
    fn from(err: io::Error) -> Self {
        Self::Io(err)
    }
}

async fn read_http_head<R>(
    reader: &mut BufReader<R>,
) -> Result<Option<HttpRequestHead>, HttpParseError>
where
    R: AsyncRead + Unpin,
{
    let mut header_bytes = Vec::new();
    let mut request_line = String::new();
    let n = (&mut *reader)
        .take(MAX_HEADER_BYTES as u64)
        .read_line(&mut request_line)
        .await?;
    if n == 0 {
        return Ok(None);
    }
    header_bytes.extend_from_slice(request_line.as_bytes());
    let trimmed = request_line.trim_end_matches(['\r', '\n']);
    let mut parts = trimmed.split_whitespace();
    let method = parts.next().ok_or(HttpParseError::BadRequest)?.to_owned();
    let target = parts.next().ok_or(HttpParseError::BadRequest)?.to_owned();
    let version = parts.next().ok_or(HttpParseError::BadRequest)?;
    if !version.starts_with("HTTP/1.") || parts.next().is_some() {
        return Err(HttpParseError::BadRequest);
    }

    let mut headers = HashMap::new();
    loop {
        let mut line = String::new();
        let remaining = MAX_HEADER_BYTES.saturating_sub(header_bytes.len());
        if remaining == 0 {
            return Err(HttpParseError::BadRequest);
        }
        let read = (&mut *reader)
            .take(remaining as u64)
            .read_line(&mut line)
            .await?;
        if read == 0 {
            return Err(HttpParseError::BadRequest);
        }
        header_bytes.extend_from_slice(line.as_bytes());
        let line_trimmed = line.trim_end_matches(['\r', '\n']);
        if line_trimmed.is_empty() {
            break;
        }
        let Some((name, value)) = line_trimmed.split_once(':') else {
            return Err(HttpParseError::BadRequest);
        };
        headers.insert(name.trim().to_ascii_lowercase(), value.trim().to_owned());
    }

    Ok(Some(HttpRequestHead {
        method,
        target,
        headers,
    }))
}

async fn read_http_body<R, W>(
    reader: &mut BufReader<R>,
    writer: &mut W,
    headers: &HashMap<String, String>,
) -> Result<Vec<u8>, HttpParseError>
where
    R: AsyncRead + Unpin,
    W: AsyncWrite + Unpin,
{
    if headers
        .get("expect")
        .is_some_and(|v| v.eq_ignore_ascii_case("100-continue"))
    {
        writer.write_all(b"HTTP/1.1 100 Continue\r\n\r\n").await?;
        writer.flush().await?;
    }

    let body = if headers
        .get("transfer-encoding")
        .is_some_and(|v| v.to_ascii_lowercase().contains("chunked"))
    {
        read_chunked_body(reader).await?
    } else if let Some(len_str) = headers.get("content-length") {
        let len: usize = len_str.parse().map_err(|_| HttpParseError::BadRequest)?;
        if len > MAX_BODY_BYTES {
            return Err(HttpParseError::PayloadTooLarge);
        }
        let mut buf = vec![0_u8; len];
        reader
            .read_exact(&mut buf)
            .await
            .map_err(|_| HttpParseError::BadRequest)?;
        buf
    } else {
        Vec::new()
    };

    Ok(body)
}

async fn read_chunked_body<R: AsyncRead + Unpin>(
    reader: &mut BufReader<R>,
) -> Result<Vec<u8>, HttpParseError> {
    let mut body = Vec::new();
    loop {
        let mut size_line = String::new();
        let n = (&mut *reader).take(256).read_line(&mut size_line).await?;
        if n == 0 {
            return Err(HttpParseError::BadRequest);
        }
        let hex_part = size_line
            .trim_end_matches(['\r', '\n'])
            .split(';')
            .next()
            .unwrap_or("")
            .trim();
        let size = usize::from_str_radix(hex_part, 16).map_err(|_| HttpParseError::BadRequest)?;
        if size == 0 {
            loop {
                let mut trailer = String::new();
                if (&mut *reader).take(4096).read_line(&mut trailer).await? == 0 {
                    return Err(HttpParseError::BadRequest);
                }
                if trailer.trim_end_matches(['\r', '\n']).is_empty() {
                    break;
                }
            }
            break;
        }
        if body.len().saturating_add(size) > MAX_BODY_BYTES {
            return Err(HttpParseError::PayloadTooLarge);
        }
        let prev_len = body.len();
        body.resize(prev_len + size, 0);
        reader
            .read_exact(&mut body[prev_len..])
            .await
            .map_err(|_| HttpParseError::BadRequest)?;
        let mut crlf = [0_u8; 2];
        reader
            .read_exact(&mut crlf)
            .await
            .map_err(|_| HttpParseError::BadRequest)?;
        if &crlf != b"\r\n" {
            return Err(HttpParseError::BadRequest);
        }
    }
    Ok(body)
}

async fn write_simple_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    status: &str,
    message: &str,
    close: bool,
) -> io::Result<()> {
    let connection = if close { "close" } else { "keep-alive" };
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: text/plain; charset=utf-8\r\nContent-Length: {}\r\nConnection: {connection}\r\n\r\n{message}",
        message.len()
    );
    writer.write_all(resp.as_bytes()).await?;
    writer.flush().await
}

async fn write_json_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    status: &str,
    session_id: &str,
    body: &str,
    close: bool,
) -> io::Result<()> {
    let connection = if close { "close" } else { "keep-alive" };
    let resp = format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nMcp-Session-Id: {session_id}\r\nConnection: {connection}\r\n\r\n{body}",
        body.len()
    );
    writer.write_all(resp.as_bytes()).await?;
    writer.flush().await
}

async fn write_accepted_response<W: AsyncWrite + Unpin>(
    writer: &mut W,
    session_id: &str,
    close: bool,
) -> io::Result<()> {
    let connection = if close { "close" } else { "keep-alive" };
    let resp = format!(
        "HTTP/1.1 202 Accepted\r\nContent-Length: 0\r\nMcp-Session-Id: {session_id}\r\nConnection: {connection}\r\n\r\n"
    );
    writer.write_all(resp.as_bytes()).await?;
    writer.flush().await
}

pub(crate) fn valid_host_header(header: Option<&str>, required_port: Option<u16>) -> bool {
    let Some(raw) = header else {
        return false;
    };
    let host = raw.trim();
    if let Some(port) = required_port {
        return host.eq_ignore_ascii_case(&format!("127.0.0.1:{port}"))
            || host.eq_ignore_ascii_case(&format!("localhost:{port}"))
            || host.eq_ignore_ascii_case(&format!("[::1]:{port}"));
    }
    let (hostname, port_opt) = if let Some(rest) = host.strip_prefix('[') {
        let Some((addr, after)) = rest.split_once(']') else {
            return false;
        };
        if !after.is_empty() && !after.starts_with(':') {
            return false;
        }
        (addr, after.strip_prefix(':'))
    } else if let Some((name, port)) = host.rsplit_once(':') {
        (name, Some(port))
    } else {
        (host, None)
    };
    if let Some(port) = port_opt {
        if port.is_empty() || !port.bytes().all(|b| b.is_ascii_digit()) {
            return false;
        }
    }
    hostname.eq_ignore_ascii_case("localhost") || hostname == "127.0.0.1" || hostname == "::1"
}

fn valid_bearer_auth(header: Option<&str>, expected_token: &str) -> bool {
    let Some(raw) = header else {
        return false;
    };
    let Some(supplied) = raw
        .strip_prefix("Bearer ")
        .or_else(|| raw.strip_prefix("bearer "))
    else {
        return false;
    };
    crate::broker::constant_time_eq(supplied.trim().as_bytes(), expected_token.as_bytes())
}

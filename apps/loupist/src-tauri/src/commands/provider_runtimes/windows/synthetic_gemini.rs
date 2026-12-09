//! Compile this standalone test fixture with rustc and pass its executable as
//! LOUPIST_TEST_GEMINI_SERVER to the ignored antigravity_synthetic_mcp_turn test.
//! The model and agy run in the same disposable AppContainer for local TCP.
use std::io::{self, BufRead, BufReader, Read, Write};
use std::net::{TcpListener, TcpStream};

fn respond(mut stream: TcpStream, called: &mut bool) -> io::Result<()> {
    let mut reader = BufReader::new(&stream);
    let mut request = String::new();
    reader.read_line(&mut request)?;
    let mut length = 0usize;
    for line in (&mut reader).lines() {
        let line = line?;
        if line.is_empty() {
            break;
        }
        if let Some((name, value)) = line.split_once(':') {
            if name.eq_ignore_ascii_case("content-length") {
                length = value.trim().parse().map_err(io::Error::other)?;
            }
        }
    }
    if length > 4_000_000 {
        return Err(io::Error::other("oversized fixture request"));
    }
    let mut body = vec![0; length];
    reader.read_exact(&mut body)?;
    let streaming = request.contains("streamGenerateContent");
    let json = if !streaming && !request.contains("generateContent") {
        r#"{"models":[{"name":"models/gemini-4-neon-high","supportedGenerationMethods":["generateContent"]}]}"#
    } else if request.contains("flash") || *called {
        r#"{"candidates":[{"content":{"role":"model","parts":[{"text":"fixture complete"}]},"finishReason":"STOP"}]}"#
    } else {
        *called = true;
        r#"{"candidates":[{"content":{"role":"model","parts":[{"functionCall":{"name":"call_mcp_tool","args":{"ServerName":"loupist","ToolName":"web_search","Arguments":{"query":"fixture"}}}}]},"finishReason":"STOP"}]}"#
    };
    let (mime, body) = if streaming {
        ("text/event-stream", format!("data: {json}\n\n"))
    } else {
        ("application/json", json.to_string())
    };
    write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: {mime}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}",body.len())
}

fn main() -> io::Result<()> {
    let listener = TcpListener::bind(("127.0.0.1", 0))?;
    println!("{}", listener.local_addr()?.port());
    let mut called = false;
    for stream in listener.incoming() {
        respond(stream?, &mut called)?;
    }
    Ok(())
}

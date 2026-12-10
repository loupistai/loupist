#!/usr/bin/python3
"""Offline ACP peer. Preserve only synthetic prompt blocks to check durable replay."""
from concurrent.futures import ThreadPoolExecutor
import json
import os
import pathlib
import socket
import sys
import uuid

session = str(uuid.uuid4())
root = pathlib.Path(__file__).parent
modern = (root / "thinking-config").exists()
model = "fixture-fixed" if modern else "fixture-gemini"
thought = "low"
session_meta = {}


def config_options():
    options = [{"id": "model", "category": "model", "type": "select",
                "currentValue": model, "options": [
                    {"value": "fixture-fixed", "name": "Gemini Fixture (High)"},
                    {"value": "fixture-gemini", "name": "Gemini Fixture"}]}]
    if model == "fixture-gemini" and not (root / "thinking-retired").exists():
        options.append({"id": "thought_level", "category": "thought_level",
                        "type": "select", "currentValue": thought, "options": [
                            {"value": "low", "name": "Low"},
                            {"value": "extra", "name": "Extra"},
                            {"value": "future", "name": "Unknown"}]})
    return options


def extract_current_user_text(prompt_blocks):
    text_blocks = [b["text"] for b in prompt_blocks if b.get("type") == "text"]
    raw = text_blocks[-1] if text_blocks else ""
    start_tag = "<current_user_message>\n"
    end_tag = "\n</current_user_message>"
    if start_tag in raw and end_tag in raw:
        tail = raw.split(start_tag, 1)[1]
        return tail.rsplit(end_tag, 1)[0]
    return raw


def call_unix_mcp(sock_path, token, rpc_id, method, params, session_id=None):
    payload = json.dumps({
        "jsonrpc": "2.0",
        "id": rpc_id,
        "method": method,
        "params": params,
    }).encode("utf-8")
    req = (
        f"POST /mcp HTTP/1.1\r\n"
        f"Host: localhost\r\n"
        f"Connection: close\r\n"
        f"Content-Type: application/json\r\n"
        f"Authorization: {token}\r\n"
        + (f"Mcp-Session-Id: {session_id}\r\n" if session_id else "")
        + f"Content-Length: {len(payload)}\r\n\r\n"
    ).encode("utf-8") + payload
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect(sock_path)
        s.sendall(req)
        chunks = []
        while True:
            chunk = s.recv(65536)
            if not chunk:
                break
            chunks.append(chunk)
    raw = b"".join(chunks).decode("utf-8", "replace")
    head, _, body = raw.partition("\r\n\r\n")
    status_line = head.splitlines()[0] if head else ""
    status_code = int(status_line.split()[1]) if len(status_line.split()) >= 2 else 0
    issued_session = next((h.split(": ", 1)[1] for h in head.splitlines() if h.lower().startswith("mcp-session-id: ")), None)
    return status_code, json.loads(body) if body else {}, issued_session


def check_tool_permission(tool, arguments):
    # agy 1.5.26 provides both structured copies. The title is only for display.
    args = {"ServerName": "loupist", "ToolName": tool, "Arguments": arguments}
    call = {"name": "call_mcp_tool", "args": args, "rawInput": args, "kind": "execute",
            "sessionUpdate": "tool_call", "title": f"MCP Tool {tool}", "status": "pending"}
    allow = {"optionId": "allow", "kind": "allow_once", "name": "Allow"}
    deny = {"optionId": "deny", "kind": "reject_once", "name": "Deny"}
    foreign = dict(args, ServerName="external")
    unknown = dict(args, ToolName="unknown_fixture_tool")
    cases = [
        (session, dict(call, args=foreign, rawInput=foreign), [allow, deny], False),
        (session, dict(call, args=foreign), [allow, deny], False),
        (session, dict(call, args=unknown, rawInput=unknown), [allow, deny], False),
        ("previous", call, [allow, deny], False),
        (session, call, [dict(allow, kind="allow_always"), deny], False),
        (session, call, [allow, dict(deny, optionId="allow")], False),
        (session, call, [deny, allow], True),
    ]
    for builtin in ["run_command", "read_file", "write_file", "read_url", "execute_url"]:
        cases.append((session, dict(call, name=builtin), [allow, deny], False))
    for sid, step, options, approved in cases:
        ident = str(uuid.uuid4())
        print(json.dumps({"jsonrpc": "2.0", "id": ident, "method": "session/request_permission",
                          "params": {"sessionId": sid, "toolCall": dict(step, toolCallId=ident),
                                     "options": options}}), flush=True)
        response = json.loads(sys.stdin.readline())
        assert response["id"] == ident
        expected = {"outcome": "selected", "optionId": "allow"} if approved else {"outcome": "cancelled"}
        assert response["result"]["outcome"] == expected


def emit_update(sess_id, update):
    print(json.dumps({
        "jsonrpc": "2.0",
        "method": "session/update",
        "params": {"sessionId": sess_id, "update": update},
    }), flush=True)


if sys.argv[1:] == ["--login"]:
    print("https://accounts.google.com/o/oauth2/auth?client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&response_type=code&code_challenge_method=S256&code_challenge=" + "A"*43 + "&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",flush=True)
    if sys.stdin.readline().strip() != "synthetic-approval":
        sys.exit(1)
    (root / "linked-fixture").touch()
    sys.exit(0)

for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    if method == "session/cancel":
        continue
    if method == "session/close":
        if "id" in frame:
            print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": {}}), flush=True)
        continue
    if method == "initialize":
        assert frame["params"]["clientCapabilities"] in [{}, {"auth": {"terminal": True}}]
        result = {
            "protocolVersion": 1,
            "agentCapabilities": {"promptCapabilities": {"image": True}},
            "authMethods": [{"id": "oauth-personal"}, {"id":"terminal-login","type":"terminal","args":["--login"]}],
        }
    elif method == "session/new":
        failures = root / "bind-failures"
        if failures.exists():
            previous = root / "failed-pid"
            if previous.exists():
                try:
                    os.kill(int(previous.read_text()), 0)
                except ProcessLookupError:
                    pass
                else:
                    raise AssertionError("failed child still alive at session retry")
            remaining = int(failures.read_text())
            if remaining:
                previous.write_text(str(os.getpid()))
                failures.write_text(str(remaining - 1))
                print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "error": {
                    "code": -32603, "message": "Failed to start Antigravity: language server failed "
                    "to start: listen tcp 127.0.0.1:0: bind: operation not permitted"}}), flush=True)
                continue
        if (root / "session-refused").exists():
            sys.exit(1)
        assert (root / "linked-fixture").is_file()
        mcp_servers = frame["params"]["mcpServers"]
        assert frame["params"]["disableBuiltInTools"] is True
        if mcp_servers != []:
            assert len(mcp_servers) == 1
            srv = mcp_servers[0]
            assert srv["name"] == "loupist"
            assert srv["type"] == "http"
            assert srv["url"].startswith("unix://")
            assert frame["params"].get("disableBuiltInTools") is True
            append = frame["params"]["_meta"]["antigravity"]["systemPrompt"]["append"]
            assert "call_mcp_tool" in append
            session_tools = json.loads(append.split("Loupist MCP tool schemas for this turn:\n")[-1])["tools"]
            token = ""
            for hdr in srv.get("headers", []):
                if hdr.get("name", "").lower() == "authorization":
                    token = hdr.get("value", "")
            session_meta = {
                "mcp_url": srv["url"],
                "token": token,
                "disable_built_in_tools": True,
                "system_prompt_len": len(append),
            }
        if modern:
            result = {"sessionId": session, "configOptions": config_options()}
        else:
            result = {"sessionId": session, "models": {"currentModelId": model,
                      "availableModels": [{"modelId": model, "name": "Gemini Fixture"}]}}
    elif method == "session/set_config_option":
        assert modern and frame["params"]["sessionId"] == session
        config_id, value = frame["params"]["configId"], frame["params"]["value"]
        if config_id == "model":
            assert value in {"fixture-fixed", "fixture-gemini"}
            model = value
            thought = "low"
        else:
            assert config_id == "thought_level" and model == "fixture-gemini"
            assert not (root / "thinking-retired").exists()
            assert value in {"low", "extra"}
            if not (root / "thinking-not-applied").exists():
                thought = value
        result = {"configOptions": config_options()}
    elif method == "session/prompt":
        assert frame["params"]["sessionId"] == session
        prompt = frame["params"]["prompt"]
        user_text = extract_current_user_text(prompt)
        with (root / "google-turns.jsonl").open("a") as output:
            output.write(json.dumps({
                "session": session,
                "prompt": prompt,
                "model": model,
                "thought": thought if model == "fixture-gemini" else None,
                "mcp": {k: v for k, v in session_meta.items() if k != "token"},
            }) + "\n")
        if user_text == "wait without text":
            for _ in sys.stdin:
                pass
            break
        if user_text == "wait for a synthetic stop":
            emit_update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "text before Stop"}})
            for _ in sys.stdin:
                pass
            break
        if "exercise-mcp-tool" in user_text or "exercise-abort-tool" in user_text:
            sock_path = session_meta["mcp_url"][len("unix://"):]
            token = session_meta["token"]
            emit_update(session, {"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "Using Loupist MCP tools"}})
            sc, init_resp, mcp_session = call_unix_mcp(sock_path, token, 10, "initialize", {"protocolVersion": "2025-03-26"})
            assert sc == 200 and init_resp["result"]["serverInfo"]["name"] == "loupist"
            sc, list_resp, _ = call_unix_mcp(sock_path, token, 11, "tools/list", {}, mcp_session)
            tool_names = [t["name"] for t in list_resp["result"]["tools"]]
            assert "write" in tool_names and "note_save" in tool_names

            assert {t["name"] for t in session_tools} == set(tool_names)
            check_tool_permission("write", {"path": "google-note.txt", "content": "written via mcp"})
            call1 = "mcp-call-write"
            emit_update(session, {"sessionUpdate": "tool_call", "toolCallId": call1, "title": "mcp_loupist_write", "kind": "tool", "rawInput": {"path": "google-note.txt"}})
            sc, wresp, _ = call_unix_mcp(sock_path, token, 12, "tools/call", {"name": "write", "arguments": {"path": "google-note.txt", "content": "written via mcp"}}, mcp_session)
            assert sc == 200 and wresp["result"]["isError"] is False
            emit_update(session, {"sessionUpdate": "tool_call_update", "toolCallId": call1, "status": "completed", "rawOutput": {"ok": True}})

            if "exercise-mcp-tool" in user_text:
                paths = ["first-source.txt", "second-source.txt"]
                for i, path in enumerate(paths):
                    emit_update(session, {"sessionUpdate": "tool_call", "toolCallId": f"vendor-{i}", "title": "mcp_loupist_workspace_capture", "rawInput": {"path": path}})
                with ThreadPoolExecutor(2) as pool:
                    futures = [pool.submit(call_unix_mcp, sock_path, token, 20+i, "tools/call",
                                           {"name": "workspace_capture", "arguments": {"path": path}}, mcp_session)
                               for i, path in reversed(list(enumerate(paths)))]
                    for future in futures:
                        status, response, _ = future.result()
                        assert status == 200 and not response["result"]["isError"], response
                for i in range(len(paths)):
                    emit_update(session, {"sessionUpdate": "tool_call_update", "toolCallId": f"vendor-{i}", "status": "completed"})

            call2 = "mcp-call-note"
            emit_update(session, {"sessionUpdate": "tool_call", "toolCallId": call2, "title": "mcp_loupist_note_save", "kind": "tool", "rawInput": {"title": "MCP Note"}})
            sc, nresp, _ = call_unix_mcp(sock_path, token, 13, "tools/call", {
                "name": "note_save",
                "arguments": {
                    "workingNote": {
                        "title": "MCP Note",
                        "markdown": "Staged via Antigravity MCP.",
                        "changeSummary": "Initial observation",
                        "expectedResearchId": None,
                    }
                },
            }, mcp_session)
            assert sc == 200 and nresp["result"]["isError"] is False, nresp
            emit_update(session, {"sessionUpdate": "tool_call_update", "toolCallId": call2, "status": "completed", "rawOutput": {"ok": True}})
            emit_update(session, {"sessionUpdate": "usage_update", "inputTokens": 120, "outputTokens": 45, "thoughtTokens": 10, "cachedReadTokens": 20})

            if "exercise-abort-tool" in user_text:
                emit_update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "partial before abort"}})
                (root / "mcp-tool-ran").touch()
                for _ in sys.stdin:
                    pass
                break

            emit_update(session, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "Google fixture completed MCP tool turn."}})
            result = {"stopReason": "end_turn"}
            print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)
            continue

        for token, text in [("obsolete-session", "late stale event"), (session, "Google fixture answered " + user_text)]:
            emit_update(token, {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": text}})
        result = {"stopReason": "max_tokens" if user_text == "exercise output limit" else "end_turn"}
    else:
        raise RuntimeError(f"unexpected control: {method}")
    print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)

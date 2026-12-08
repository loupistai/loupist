#!/usr/bin/python3
"""Offline ACP peer. Preserve only synthetic prompt blocks to check durable replay."""
import json
import pathlib
import sys
import uuid

session = str(uuid.uuid4())
root = pathlib.Path(__file__).parent
modern = (root / "thinking-config").exists()
model = "fixture-fixed" if modern else "fixture-gemini"
thought = "low"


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


if sys.argv[1:] == ["--login"]:
    print("https://accounts.google.com/o/oauth2/auth?client_id=1071006060591-tmhssin2h21lcre235vtolojh4g403ep.apps.googleusercontent.com&response_type=code&code_challenge_method=S256&code_challenge=" + "A"*43 + "&redirect_uri=https%3A%2F%2Fantigravity.google%2Foauth-callback",flush=True)
    if sys.stdin.readline().strip() != "synthetic-approval":
        sys.exit(1)
    (root / "linked-fixture").touch()
    sys.exit(0)
for line in sys.stdin:
    frame = json.loads(line)
    method = frame.get("method")
    if method == "initialize":
        assert frame["params"]["clientCapabilities"] in [{}, {"auth": {"terminal": True}}]
        result = {"protocolVersion": 1, "authMethods": [{"id": "oauth-personal"}, {"id":"terminal-login","type":"terminal","args":["--login"]}]}
    elif method == "session/new":
        if (root / "session-refused").exists():
            sys.exit(1)
        assert (root / "linked-fixture").is_file()
        assert frame["params"]["mcpServers"] == []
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
        with (root / "google-turns.jsonl").open("a") as output:
            output.write(json.dumps({"session": session, "prompt": prompt, "model": model,
                                     "thought": thought if model == "fixture-gemini" else None}) + "\n")
        if prompt[-1]["text"] == "wait without text":
            for _ in sys.stdin:
                pass
            break
        if prompt[-1]["text"] == "wait for a synthetic stop":
            print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": session, "update": {"sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": "text before Stop"}}}}), flush=True)
            for _ in sys.stdin:
                pass
            break
        for token, text in [("obsolete-session", "late stale event"), (session, "Google fixture answered " + prompt[-1]["text"])]:
            print(json.dumps({"jsonrpc": "2.0", "method": "session/update", "params": {
                "sessionId": token, "update": {"sessionUpdate": "agent_message_chunk",
                "content": {"type": "text", "text": text}}}}), flush=True)
        result = {"stopReason": "end_turn"}
    else:
        raise RuntimeError("unexpected control")
    print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)

#!/usr/bin/python3
"""Offline personal ACP peer for structured World requests."""
import json
import sys

session = "world-fixture"
model = "gemini-4-hydrogen"
level = "HIGH"


def options():
    return [{"id": "model", "category": "model", "type": "select", "currentValue": model,
             "options": [{"value": model, "name": "Gemini Hydrogen"}]},
            {"id": "thought_level", "type": "select", "currentValue": level,
             "options": [{"value": "LOW", "name": "Low"}, {"value": "HIGH", "name": "High"}]}]


def update(payload):
    print(json.dumps({"jsonrpc": "2.0", "method": "session/update",
                      "params": {"sessionId": session, "update": payload}}), flush=True)


for line in sys.stdin:
    frame = json.loads(line)
    params = frame["params"]
    method = frame["method"]
    if method == "initialize":
        assert params["clientCapabilities"] == {}
        result = {"protocolVersion": 1, "authMethods": [{"id": "oauth-personal"}]}
    elif method == "session/new":
        assert params["disableBuiltInTools"] is True and params["mcpServers"] == []
        prompt = params["_meta"]["antigravity"]["systemPrompt"]["append"]
        assert "one JSON object" in prompt and '"required":["claims"]' in prompt
        result = {"sessionId": session, "configOptions": options()}
    elif method == "session/set_config_option":
        assert params["sessionId"] == session and params["configId"] == "thought_level"
        level = params["value"]
        result = {"configOptions": options()}
    elif method == "session/prompt":
        assert level == "LOW" and params["sessionId"] == session
        mode = json.loads(params["prompt"][0]["text"])[0]["content"]
        if mode == "tool":
            update({"sessionUpdate": "tool_call", "toolCallId": "unexpected", "title": "file"})
            continue
        if mode in ("limited", "throttled"):
            error = ({"code": 429, "message": "subscription_sharing_usage_limit_exceeded"}
                     if mode == "limited" else
                     {"code": 429, "message": "Too many requests", "data": {"retryDelay": "25s"}})
            print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "error":
                              error}), flush=True)
            continue
        if mode == "timeout":
            continue
        update({"sessionUpdate": "usage_update", "inputTokens": 28, "outputTokens": 8})
        body = {"valid": '```json\n{"claims":["ok"]}\n```', "schema": '{"claims":[false]}',
                "invalid": "invalid", "oversized": "X" * (512 * 1024 + 1)}[mode]
        update({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": body}})
        result = {"stopReason": "end_turn"}
    elif method == "session/close":
        break
    elif method == "session/cancel":
        continue
    else:
        raise AssertionError(method)
    print(json.dumps({"jsonrpc": "2.0", "id": frame["id"], "result": result}), flush=True)

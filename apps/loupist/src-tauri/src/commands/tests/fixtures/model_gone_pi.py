"""RPC fixture: the model named `gone-model` answers 404 model_not_found; any
other model answers. Each launch appends its model to `launches.txt`."""

import json
import pathlib
import sys


def argument(name):
    return sys.argv[sys.argv.index(name) + 1]


def emit(payload):
    print(json.dumps(payload), flush=True)


def respond(request, data=None):
    emit({"type": "response", "id": request["id"], "success": True, "data": data})


session_id = argument("--session-id")
session_file = pathlib.Path(argument("--session-dir")) / f"fixture_{session_id}.jsonl"
model = argument("--model")
root = pathlib.Path(__file__).parent
with (root / "launches.txt").open("a") as launches:
    launches.write(model + "\n")
entries = []
prompt_count = 0

for line in sys.stdin:
    request = json.loads(line)
    command = request["type"]
    if command == "get_available_thinking_levels":
        respond(request, {"levels": [argument("--thinking")]})
    elif command == "get_state":
        respond(request, {
            "model": {"provider": argument("--provider"), "id": model},
            "thinkingLevel": argument("--thinking"),
            "sessionId": session_id,
            "sessionFile": str(session_file),
            "messageCount": len(entries),
            "autoCompactionEnabled": True,
            "isStreaming": False,
            "isCompacting": False,
            "pendingMessageCount": 0,
        })
    elif command == "get_entries":
        respond(request, {"entries": entries, "leafId": entries[-1]["id"] if entries else None})
    elif command == "prompt" and request.get("message", "").startswith("/loupist-verify-settings "):
        respond(request, {"disposition": "handled"})
    elif command == "prompt":
        if model == "gone-model" and (root / "replace-plan-with-fixture-key").is_file():
            (root / "app/pi/auth.json").write_text(json.dumps({
                "openai": {"type": "api_key", "key": "synthetic-key"}
            }))
        appearance = root / "retry-appearance.toml"
        (root / f"{model}-prompt.txt").write_text(request["message"])
        if appearance.exists() and model == "gone-model":
            (root / "app" / "config.toml").write_text(appearance.read_text())
        respond(request, {})
        scripted = root / "prompt-events.json"
        if scripted.exists():
            prompt_count += 1
            if prompt_count > 1:
                assert prompt_count == 2, "unexpected extra continuation"
                scripted = root / "continuation-events.json"
                (root / "continuation.txt").write_text(request["message"])
            for event in json.loads(scripted.read_text()):
                emit(event)
            continue
        emit({"type": "message_start", "message": {"role": "assistant"}})
        if (root / "rate-limited").exists():
            emit({"type": "message_end", "message": {
                "role": "assistant", "stopReason": "error", "content": [],
                "errorMessage": "429 Too Many Requests",
            }})
        elif model == "gone-model":
            emit({"type": "message_end", "message": {
                "role": "assistant", "stopReason": "error", "content": [],
                "errorMessage": '404 {"error":{"code":"model_not_found","message":"The model does not exist"}}',
            }})
        else:
            answer = "Answered on Auto."
            message = {"role": "assistant", "stopReason": "stop", "content": [{"type": "text", "text": answer}]}
            entries = [{"id": "assistant-answer", "type": "message", "message": message}]
            session_file.write_text("\n".join(json.dumps(entry) for entry in entries) + "\n")
            emit({"type": "message_update", "assistantMessageEvent": {"type": "text_delta", "delta": answer}})
            emit({"type": "message_end", "message": message})
        emit({"type": "agent_settled"})
    elif command == "steer" and (root / "steer-events.json").exists():
        for event in json.loads((root / "steer-events.json").read_text()):
            if event["type"] == "response":
                emit({**event, "id": request["id"], "command": "steer"})
            else:
                emit(event)
        (root / "steer-observed").write_text("observed")
    elif command == "abort":
        respond(request, {})
        emit({"type": "agent_settled"})
    else:
        emit({"type": "response", "id": request["id"], "success": False, "error": "Unexpected fixture control"})

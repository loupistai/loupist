#!/usr/bin/env python3
"""Synthetic OpenAI Chat Completions fixture for the signed native guest."""

import argparse
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
from pathlib import Path
import re
from threading import Lock

MODEL = "signed-qa-fixture"
FIRST_REQUEST = "SIGNED-QA-FIRST-REQUEST"
FIRST_ANSWER = "SIGNED-QA-FIRST-ANSWER"
READ_REQUEST = "SIGNED-QA-READ-REQUEST"
MARKER = re.compile(r"QA-SOURCE-[A-F0-9]{16}")
READ_CODE = """
from loupist import sources, call

hits = sources("Signed QA Source")
assert len(hits) == 1, hits
hit = hits[0]
read = call("world_read", scope="source", recordId=hit["recordId"], spanId=hit["objectId"])
print(read["text"])
""".strip()


def content(message):
    value = message.get("content", "")
    if isinstance(value, str):
        return value
    return json.dumps(value)


def response(messages, tools):
    users = [content(message) for message in messages if message["role"] == "user"]
    latest = next(
        (
            text
            for text in reversed(users)
            if READ_REQUEST in text or FIRST_REQUEST in text
        ),
        "",
    )
    if FIRST_REQUEST in latest:
        return "first", {"content": FIRST_ANSWER}, "stop"
    if READ_REQUEST not in latest:
        return "other", {"content": "Synthetic acceptance fixture is ready."}, "stop"
    if MARKER.search(latest):
        return (
            "refused-echo",
            {"content": "The test marker must be absent from the Chat prompt."},
            "stop",
        )
    last_user = max(
        i
        for i, message in enumerate(messages)
        if message["role"] == "user" and READ_REQUEST in content(message)
    )
    after = messages[last_user + 1 :]
    tool_result = next(
        (
            content(m)
            for m in reversed(after)
            if m["role"] == "tool" and m.get("tool_call_id") == "call_signed_memory"
        ),
        None,
    )
    if tool_result is not None:
        marker = MARKER.search(tool_result)
        if marker:
            return (
                "retained-read",
                {"content": "Retained Source marker: " + marker.group(0)},
                "stop",
            )
        return (
            "read-missing",
            {
                "content": "The actual retained Source result did not contain the test marker."
            },
            "stop",
        )
    if not any(tool.get("function", {}).get("name") == "run_python" for tool in tools):
        return (
            "tool-missing",
            {"content": "The actual host did not expose the Memory bridge."},
            "stop",
        )
    return (
        "tool-request",
        {
            "tool_calls": [
                {
                    "index": 0,
                    "id": "call_signed_memory",
                    "type": "function",
                    "function": {
                        "name": "run_python",
                        "arguments": json.dumps({"code": READ_CODE}),
                    },
                }
            ]
        },
        "tool_calls",
    )


def handler(evidence):
    lock = Lock()

    class Handler(BaseHTTPRequestHandler):
        def log_message(self, *_args):
            pass

        def do_GET(self):
            if self.path != "/v1/models":
                self.send_error(404)
                return
            data = json.dumps(
                {
                    "object": "list",
                    "data": [
                        {
                            "id": MODEL,
                            "object": "model",
                            "owned_by": "local-test-fixture",
                        }
                    ],
                }
            ).encode()
            self.send_response(200)
            self.send_header("Content-Type", "application/json")
            self.send_header("Content-Length", str(len(data)))
            self.end_headers()
            self.wfile.write(data)

        def do_POST(self):
            count = int(self.headers.get("Content-Length", "0"))
            if self.path != "/v1/chat/completions" or not 0 < count <= 4 * 1024 * 1024:
                self.send_error(400)
                return
            payload = json.loads(self.rfile.read(count))
            if payload.get("model") != MODEL or payload.get("stream") is not True:
                self.send_error(400)
                return
            stage, delta, finish = response(
                payload.get("messages", []), payload.get("tools", [])
            )
            with lock, evidence.open("a", encoding="utf-8") as log:
                log.write(json.dumps({"stage": stage, "model": MODEL}) + "\n")
            self.send_response(200)
            self.send_header("Content-Type", "text/event-stream")
            self.end_headers()
            prefix = {
                "id": "synthetic-signed-test",
                "object": "chat.completion.chunk",
                "created": 1,
                "model": MODEL,
            }
            for details in (
                {
                    "choices": [
                        {
                            "index": 0,
                            "delta": {"role": "assistant", **delta},
                            "finish_reason": None,
                        }
                    ]
                },
                {
                    "choices": [{"index": 0, "delta": {}, "finish_reason": finish}],
                    "usage": {
                        "prompt_tokens": 16,
                        "completion_tokens": 6,
                        "total_tokens": 22,
                    },
                },
            ):
                self.wfile.write(
                    ("data: " + json.dumps({**prefix, **details}) + "\n\n").encode()
                )
            self.wfile.write(b"data: [DONE]\n\n")

    return Handler


def main():
    cli = argparse.ArgumentParser(description=__doc__)
    cli.add_argument("--connection-file", required=True, type=Path)
    cli.add_argument("--evidence", required=True, type=Path)
    args = cli.parse_args()
    with ThreadingHTTPServer(("127.0.0.1", 0), handler(args.evidence)) as server:
        args.connection_file.write_text(
            f"http://127.0.0.1:{server.server_port}/v1\n", encoding="utf-8"
        )
        server.serve_forever()


if __name__ == "__main__":
    main()

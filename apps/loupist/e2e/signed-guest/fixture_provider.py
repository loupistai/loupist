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
DISCOVERY_REQUEST = "SIGNED-QA-DISCOVERY-REQUEST"
DISCOVERY_RESULT = "Retained discovery result:"
MARKER = re.compile(r"QA-SOURCE-[A-F0-9]{16}")
DISCOVERY_CODE = """
import json
from loupist import sources

hits = sources("Signed QA Source")
print(json.dumps([{"recordId": hit.get("recordId"), "objectId": hit.get("objectId")} for hit in hits]))
""".strip()


def content(message):
    value = message.get("content", "")
    if isinstance(value, str):
        return value
    return json.dumps(value)


def parse_json(value):
    try:
        return json.loads(value)
    except json.JSONDecodeError:
        return None


def completed_tool_output(result, name):
    body = parse_json(result)
    if (
        not isinstance(body, dict)
        or body.get("status") != "completed"
        or body.get("exit_code") != 0
        or not any(
            read.get("tool") == name and read.get("status") == "ok"
            for read in body.get("reads", [])
        )
    ):
        return None
    return parse_json(body.get("stdout", ""))


def response(messages, tools, locator):
    targets = (FIRST_REQUEST, READ_REQUEST, DISCOVERY_REQUEST)
    user_turns = [
        (index, content(message))
        for index, message in enumerate(messages)
        if message["role"] == "user"
    ]
    matching = [
        (index, text)
        for index, text in user_turns
        if any(key in text for key in targets)
    ]
    if not matching:
        return (
            "other",
            {"content": "Synthetic acceptance fixture is ready."},
            "stop",
            None,
        )
    turn_index, prompt = matching[-1]
    if FIRST_REQUEST in prompt:
        return "first", {"content": FIRST_ANSWER}, "stop", None
    if MARKER.search(prompt):
        return (
            "refused-echo",
            {"content": "The test marker must be absent from the Chat prompt."},
            "stop",
            None,
        )
    discovery = DISCOVERY_REQUEST in prompt
    call_id = "call_signed_discovery" if discovery else "call_signed_memory"
    tool_result = next(
        (
            content(message)
            for message in reversed(messages[turn_index + 1 :])
            if message["role"] == "tool" and message.get("tool_call_id") == call_id
        ),
        None,
    )
    if tool_result is not None:
        if discovery:
            hits = completed_tool_output(tool_result, "world_search")
            matched = (
                locator is not None
                and isinstance(hits, list)
                and any(hit.get("recordId") == locator[0] for hit in hits)
            )
            decision = "matched" if matched else "unmatched"
            return (
                f"discovery-{decision}",
                {"content": f"{DISCOVERY_RESULT} {decision}."},
                "stop",
                {"hits": hits} if matched else tool_result,
            )
        read = completed_tool_output(tool_result, "world_read")
        if isinstance(read, dict) and locator is not None:
            marker = MARKER.search(read.get("text", ""))
            if (
                marker
                and read.get("status") == "delivered_for_this_turn"
                and (read.get("recordId"), read.get("spanId")) == locator
                and read.get("readRef")
            ):
                return (
                    "retained-read",
                    {"content": "Retained Source marker: " + marker.group(0)},
                    "stop",
                    {key: read[key] for key in ("recordId", "spanId", "readRef")},
                )
        return (
            "read-missing",
            {
                "content": "The actual retained Source result did not contain the test marker."
            },
            "stop",
            tool_result,
        )
    if locator is None or not any(
        tool.get("function", {}).get("name") == "run_python" for tool in tools
    ):
        stage = "discovery-unmatched" if discovery else "tool-missing"
        text = (
            f"{DISCOVERY_RESULT} unmatched."
            if discovery
            else "The actual host did not expose the Memory bridge."
        )
        return stage, {"content": text}, "stop", "Source identity or run_python missing"
    record_id, span_id = locator
    exact_read = (
        "import json\nfrom loupist import call\n"
        f"read = call('world_read', scope='source', recordId={record_id!r}, spanId={span_id!r})\n"
        "output = {key: read.get(key) for key in ('status', 'recordId', 'readRef', 'text')}\n"
        "output['spanId'] = read.get('source', {}).get('spanId')\n"
        "print(json.dumps(output))"
    )
    return (
        "discovery-request" if discovery else "tool-request",
        {
            "tool_calls": [
                {
                    "index": 0,
                    "id": call_id,
                    "type": "function",
                    "function": {
                        "name": "run_python",
                        "arguments": json.dumps(
                            {"code": DISCOVERY_CODE if discovery else exact_read}
                        ),
                    },
                }
            ]
        },
        "tool_calls",
        None,
    )


def handler(evidence, source_locator=lambda: None):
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
            stage, delta, finish, detail = response(
                payload.get("messages", []), payload.get("tools", []), source_locator()
            )
            with lock, evidence.open("a", encoding="utf-8") as log:
                diagnostic = {"stage": stage, "model": MODEL}
                if isinstance(detail, dict):
                    diagnostic["tool_delivery"] = detail
                elif detail is not None:
                    redacted = MARKER.sub("<synthetic marker>", detail)
                    diagnostic["tool_result_excerpt"] = re.sub(
                        r"/(?:private/)?(?:var|Users)/[^\s]+", "<guest path>", redacted
                    )[:900]
                log.write(json.dumps(diagnostic) + "\n")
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

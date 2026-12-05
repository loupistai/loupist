"""Check only Antigravity's terminal-auth descriptor in the existing Windows probe."""

import queue
import threading
import time

import agy_appcontainer_probe_access as base


def terminal_metadata(initialize):
    if not isinstance(initialize, dict) or initialize.get("protocolVersion") != 1:
        raise RuntimeError("ACP initialize did not negotiate protocol 1")
    methods = initialize.get("authMethods")
    if not isinstance(methods, list):
        raise RuntimeError("ACP initialize did not advertise authentication methods")
    methods = [method for method in methods if isinstance(method, dict)]
    personal = [method for method in methods if method.get("id") == "oauth-personal"]
    terminal = [method for method in methods if method.get("id") == "terminal-login"]
    if len(personal) != 1 or len(terminal) > 1:
        raise RuntimeError("ACP initialize returned missing or ambiguous auth methods")
    method = terminal[0] if terminal else {}
    env = method.get("env", {})
    return {
        "protocol_version": 1,
        "oauth_personal": personal[0].get("type", "agent") == "agent",
        "terminal_login_advertised": bool(terminal),
        "terminal_method_type": method.get("type") == "terminal",
        "terminal_uses_login_flag": method.get("args") == ["--login"],
        "terminal_environment_override": bool(env),
        "terminal_descriptor_has_command": "command" in method,
    }


def verify_terminal_auth(api, process, input_pipe, output_pipe, workspace, deadline):
    items = queue.Queue()
    worker = threading.Thread(target=base.reader, args=(output_pipe, items), daemon=True)
    worker.start()
    base.send(input_pipe, 1, "initialize", {
        "protocolVersion": 1,
        "clientCapabilities": {"auth": {"terminal": True}},
    })
    initialize = base.reply(items, deadline, 1).get("result")
    metadata = terminal_metadata(initialize)
    base.receipt("auth_metadata", **metadata)

    # No authenticate, terminal login, external URL, session, or prompt.
    input_pipe.close()
    wait_ms = int(max(0.0, deadline - time.monotonic()) * 1000)
    if api.wait(process, wait_ms) != 0:
        raise RuntimeError("client did not exit after stdin EOF within the deadline")
    code = base.w.DWORD()
    base.check(api.exit_code(process, base.ct.byref(code)), "GetExitCodeProcess")
    if code.value != 0:
        raise RuntimeError(f"client exited after stdin EOF with code {code.value}")
    try:
        eof = items.get(timeout=max(0.0, deadline - time.monotonic()))
    except queue.Empty:
        raise RuntimeError("stdout did not reach EOF within the deadline") from None
    if eof is not None:
        raise RuntimeError("unexpected output after initialize")
    worker.join(timeout=1)
    base.receipt("eof", exit_code=0, requests_sent=1)
    if (
        not metadata["oauth_personal"]
        or not metadata["terminal_method_type"]
        or not metadata["terminal_uses_login_flag"]
        or metadata["terminal_descriptor_has_command"]
    ):
        raise RuntimeError("pinned client did not advertise the expected terminal login method")


if __name__ == "__main__":
    base.acp_probe = verify_terminal_auth
    raise SystemExit(base.main())

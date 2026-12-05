"""One-shot credential-free probe for pinned Antigravity ACP in Windows LPAC."""

import argparse
import ctypes as ct
from ctypes import wintypes as w
import hashlib
import json
import os
from pathlib import Path
import queue
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid

PIN = (
    "e1fed5a7e87a1235822a3714f898481bffa0597be98fa72bc6"
    "b1fce7e31930daf1b0d47c1d6ba949202d8853862551b3c9a"
    "b382d7c935a7af0e1d0bbc646f2e5"
)
LINE_LIMIT = 1024 * 1024
ALL_APPLICATION_PACKAGES = "S-1-15-2-1"
AUTH_REQUIRED = re.compile(
    r"authentication (?:is )?required|not authenticated|"
    r"(?:must|please|need to) (?:sign[ -]in|log[ -]in|authenticate)|"
    r"(?:sign[ -]in|log[ -]in) (?:is )?required|unauthenticated",
    re.IGNORECASE,
)
PTR = ct.c_void_p
SIZE = ct.c_size_t
INVALID = PTR(-1).value


class SecurityAttributes(ct.Structure):
    _fields_ = [("length", w.DWORD), ("descriptor", PTR), ("inherit", w.BOOL)]


class Capabilities(ct.Structure):
    _fields_ = [
        ("sid", PTR), ("capabilities", PTR), ("count", w.DWORD), ("reserved", w.DWORD)
    ]


class StartupInfo(ct.Structure):
    _fields_ = [
        ("cb", w.DWORD), ("reserved", w.LPWSTR), ("desktop", w.LPWSTR),
        ("title", w.LPWSTR), ("x", w.DWORD), ("y", w.DWORD),
        ("x_size", w.DWORD), ("y_size", w.DWORD), ("x_chars", w.DWORD),
        ("y_chars", w.DWORD), ("fill", w.DWORD), ("flags", w.DWORD),
        ("show", w.WORD), ("reserved_length", w.WORD), ("reserved_bytes", PTR),
        ("stdin", w.HANDLE), ("stdout", w.HANDLE), ("stderr", w.HANDLE),
    ]


class StartupInfoEx(ct.Structure):
    _fields_ = [("info", StartupInfo), ("attributes", PTR)]


class ProcessInfo(ct.Structure):
    _fields_ = [
        ("process", w.HANDLE), ("thread", w.HANDLE),
        ("process_id", w.DWORD), ("thread_id", w.DWORD),
    ]


class BasicJobLimits(ct.Structure):
    _fields_ = [
        ("process_time", ct.c_longlong), ("job_time", ct.c_longlong),
        ("flags", w.DWORD), ("min_working_set", SIZE), ("max_working_set", SIZE),
        ("active_limit", w.DWORD), ("affinity", SIZE),
        ("priority", w.DWORD), ("scheduling", w.DWORD),
    ]


class ExtendedJobLimits(ct.Structure):
    _fields_ = [
        ("basic", BasicJobLimits), ("io_counters", ct.c_ulonglong * 6),
        ("process_memory_limit", SIZE), ("job_memory_limit", SIZE),
        ("peak_process_memory", SIZE), ("peak_job_memory", SIZE),
    ]


def bind(module, name, result, *arguments):
    fn = getattr(module, name)
    fn.restype = result
    fn.argtypes = arguments
    return fn


class Win32:
    def __init__(self):
        kernel = ct.WinDLL("kernel32", use_last_error=True)
        security = ct.WinDLL("advapi32", use_last_error=True)
        userenv = ct.WinDLL("userenv", use_last_error=True)
        handle = w.HANDLE
        boolean = w.BOOL
        dword = w.DWORD
        text = w.LPCWSTR
        self.derive_sid = bind(
            userenv, "DeriveAppContainerSidFromAppContainerName", ct.c_long,
            text, ct.POINTER(PTR)
        )
        self.create_profile = bind(
            userenv, "CreateAppContainerProfile", ct.c_long,
            text, text, text, PTR, dword, ct.POINTER(PTR)
        )
        self.delete_profile = bind(userenv, "DeleteAppContainerProfile", ct.c_long, text)
        self.free_sid = bind(security, "FreeSid", PTR, PTR)
        self.current_process = bind(kernel, "GetCurrentProcess", handle)
        self.local_free = bind(kernel, "LocalFree", PTR, PTR)
        self.close = bind(kernel, "CloseHandle", boolean, handle)
        self.open_token = bind(
            security, "OpenProcessToken", boolean, handle, dword, ct.POINTER(handle)
        )
        self.token_info = bind(
            security, "GetTokenInformation", boolean, handle, ct.c_int,
            PTR, dword, ct.POINTER(dword)
        )
        self.sid_to_string = bind(
            security, "ConvertSidToStringSidW", boolean, PTR, ct.POINTER(PTR)
        )
        self.equal_sid = bind(security, "EqualSid", boolean, PTR, PTR)
        self.convert_sddl = bind(
            security, "ConvertStringSecurityDescriptorToSecurityDescriptorW", boolean,
            text, dword, ct.POINTER(PTR), PTR
        )
        self.get_dacl = bind(
            security, "GetSecurityDescriptorDacl", boolean,
            PTR, ct.POINTER(boolean), ct.POINTER(PTR), ct.POINTER(boolean)
        )
        self.set_security = bind(
            security, "SetNamedSecurityInfoW", dword, text, ct.c_int,
            dword, PTR, PTR, PTR, PTR
        )
        self.duplicate_token = bind(
            security, "DuplicateTokenEx", boolean, handle, dword,
            PTR, ct.c_int, ct.c_int, ct.POINTER(handle)
        )
        self.impersonate = bind(security, "ImpersonateLoggedOnUser", boolean, handle)
        self.revert = bind(security, "RevertToSelf", boolean)
        self.open_file = bind(
            kernel, "CreateFileW", handle, text, dword, dword, PTR, dword, dword, handle
        )
        self.create_pipe = bind(
            kernel, "CreatePipe", boolean,
            ct.POINTER(handle), ct.POINTER(handle), PTR, dword
        )
        self.set_handle_info = bind(
            kernel, "SetHandleInformation", boolean, handle, dword, dword
        )
        self.init_attributes = bind(
            kernel, "InitializeProcThreadAttributeList", boolean,
            PTR, dword, dword, ct.POINTER(SIZE)
        )
        self.add_attribute = bind(
            kernel, "UpdateProcThreadAttribute", boolean,
            PTR, dword, SIZE, PTR, SIZE, PTR, PTR
        )
        self.delete_attributes = bind(
            kernel, "DeleteProcThreadAttributeList", None, PTR
        )
        self.create_process = bind(
            kernel, "CreateProcessW", boolean, text, w.LPWSTR, PTR, PTR, boolean,
            dword, PTR, text, ct.POINTER(StartupInfoEx), ct.POINTER(ProcessInfo)
        )
        self.create_job = bind(kernel, "CreateJobObjectW", handle, PTR, text)
        self.set_job_info = bind(
            kernel, "SetInformationJobObject", boolean, handle, ct.c_int, PTR, dword
        )
        self.assign_job = bind(
            kernel, "AssignProcessToJobObject", boolean, handle, handle
        )
        self.terminate_job = bind(kernel, "TerminateJobObject", boolean, handle, dword)
        self.terminate_process = bind(kernel, "TerminateProcess", boolean, handle, dword)
        self.resume = bind(kernel, "ResumeThread", dword, handle)
        self.wait = bind(kernel, "WaitForSingleObject", dword, handle, dword)
        self.exit_code = bind(
            kernel, "GetExitCodeProcess", boolean, handle, ct.POINTER(dword)
        )


def check(result, operation):
    if not result:
        raise RuntimeError(f"{operation}: Win32 error {ct.get_last_error()}")


def receipt(stage, **fields):
    print(json.dumps({"stage": stage, **fields}, separators=(",", ":")), flush=True)


def query_token(api, token, kind):
    length = w.DWORD()
    api.token_info(token, kind, None, 0, ct.byref(length))
    if not length.value:
        raise RuntimeError(f"GetTokenInformation({kind}): Win32 error {ct.get_last_error()}")
    buffer = ct.create_string_buffer(length.value)
    check(
        api.token_info(token, kind, buffer, length, ct.byref(length)),
        f"GetTokenInformation({kind})",
    )
    return buffer


def token_scalar(api, token, kind):
    buffer = query_token(api, token, kind)
    return w.DWORD.from_buffer(buffer).value


def as_sid_string(api, pointer):
    output = PTR()
    check(api.sid_to_string(pointer, ct.byref(output)), "ConvertSidToStringSidW")
    try:
        return ct.wstring_at(output)
    finally:
        api.local_free(output)


def current_user_sid(api):
    token = w.HANDLE()
    check(api.open_token(api.current_process(), 8, ct.byref(token)), "OpenProcessToken(host)")
    try:
        buffer = query_token(api, token, 1)
        return as_sid_string(api, PTR.from_buffer(buffer))
    finally:
        api.close(token)


def acl(api, path, user_sid, container_sid=None, read_only=False):
    sddl = f"D:P(A;OICI;FA;;;SY)(A;OICI;FA;;;{user_sid})"
    if container_sid:
        access = "GRGX" if read_only else "FA"
        sddl += f"(A;OICI;{access};;;{container_sid})"
    descriptor = PTR()
    dacl = PTR()
    present = w.BOOL()
    defaulted = w.BOOL()
    check(
        api.convert_sddl(sddl, 1, ct.byref(descriptor), None),
        "ConvertStringSecurityDescriptorToSecurityDescriptorW",
    )
    try:
        check(
            api.get_dacl(descriptor, ct.byref(present), ct.byref(dacl), ct.byref(defaulted)),
            "GetSecurityDescriptorDacl",
        )
        if not present.value or not dacl.value:
            raise RuntimeError("generated DACL missing")
        result = api.set_security(str(path), 1, 0x80000004, None, None, dacl, None)
        if result:
            raise RuntimeError(f"SetNamedSecurityInfoW: Win32 error {result}")
    finally:
        api.local_free(descriptor)


def open_canary(api, path, expected_error):
    access = api.open_file(str(path), 0x80000000, 1, None, 3, 0x80, None)
    if access == INVALID:
        error = ct.get_last_error()
    else:
        api.close(access)
        error = 0
    if error != expected_error:
        raise RuntimeError(f"canary expected Win32 {expected_error}, observed {error}")


def verify_token_and_canaries(api, process, expected_sid, canaries, lpac):
    read_canary, denied_canary, all_packages_canary = canaries
    child = w.HANDLE()
    check(api.open_token(process, 0xA, ct.byref(child)), "OpenProcessToken(child)")
    try:
        if token_scalar(api, child, 29) != 1 or token_scalar(api, child, 30) != 0:
            raise RuntimeError("child must have an AppContainer token with zero capabilities")
        token_sid = query_token(api, child, 31)
        if not api.equal_sid(PTR.from_buffer(token_sid), expected_sid):
            raise RuntimeError("child token contains the wrong AppContainer SID")
        receipt("token", appcontainer=True, capabilities=0)

        open_canary(api, denied_canary, expected_error=0)
        open_canary(api, all_packages_canary, expected_error=0)
        duplicate = w.HANDLE()
        check(
            api.duplicate_token(child, 0xC, None, 2, 2, ct.byref(duplicate)),
            "DuplicateTokenEx(child)",
        )
        try:
            check(api.impersonate(duplicate), "ImpersonateLoggedOnUser(child)")
            try:
                open_canary(api, read_canary, expected_error=0)
                open_canary(api, denied_canary, expected_error=5)
                # Access through ALL APPLICATION PACKAGES is the effective
                # distinction between a standard container and LPAC.
                open_canary(api, all_packages_canary, expected_error=5 if lpac else 0)
            finally:
                if not api.revert():
                    os._exit(92)
        finally:
            api.close(duplicate)
        receipt(
            "canary", granted="open", ungranted="ERROR_ACCESS_DENIED", host_ungranted="open",
            all_application_packages="ERROR_ACCESS_DENIED" if lpac else "open",
            lpac=lpac,
        )
    finally:
        api.close(child)


def reader(pipe, items):
    try:
        for _ in range(16):
            line = pipe.readline(LINE_LIMIT + 1)
            if not line:
                items.put(None)
                return
            if len(line) > LINE_LIMIT:
                raise ValueError("wire line limit exceeded")
            message = json.loads(line)
            if not isinstance(message, dict):
                raise ValueError("wire message must be an object")
            items.put(message)
        raise ValueError("wire message limit exceeded")
    except (OSError, ValueError):
        items.put(False)


def send(pipe, request_id, method, params):
    request = {"jsonrpc": "2.0", "id": request_id, "method": method, "params": params}
    pipe.write((json.dumps(request) + "\n").encode())
    pipe.flush()


def reply(items, deadline, request_id):
    try:
        message = items.get(timeout=max(0.0, deadline - time.monotonic()))
    except queue.Empty:
        raise RuntimeError(f"ACP response {request_id} timed out") from None
    if not isinstance(message, dict) or message.get("jsonrpc") != "2.0":
        raise RuntimeError(f"ACP response {request_id} missing or malformed")
    if message.get("id") != request_id or "method" in message:
        raise RuntimeError(f"unexpected ACP message before response {request_id}")
    return message


def acp_probe(api, process, input_pipe, output_pipe, workspace, deadline):
    items = queue.Queue()
    worker = threading.Thread(target=reader, args=(output_pipe, items), daemon=True)
    worker.start()
    send(input_pipe, 1, "initialize", {"protocolVersion": 1, "clientCapabilities": {}})
    initialize = reply(items, deadline, 1).get("result")
    if not isinstance(initialize, dict) or initialize.get("protocolVersion") != 1:
        raise RuntimeError("ACP initialize did not negotiate protocol 1")
    methods = initialize.get("authMethods", [])
    if not any(isinstance(method, dict) and method.get("id") == "oauth-personal" for method in methods):
        raise RuntimeError("ACP initialize did not advertise oauth-personal")
    receipt("initialize", protocol_version=1, oauth_personal=True)
    send(input_pipe, 2, "session/new", {"cwd": str(workspace), "mcpServers": []})
    error = reply(items, deadline, 2).get("error")
    if not isinstance(error, dict) or error.get("code") != -32000:
        raise RuntimeError("ACP unauthenticated session/new did not return error -32000")
    message = error.get("message")
    if not isinstance(message, str):
        raise RuntimeError("ACP error lacked a message")
    # ACP can carry the specific reason in data under a generic JSON-RPC message.
    # Classify locally without writing raw vendor output to the hosted log.
    details = message + " " + json.dumps(error.get("data"), ensure_ascii=False)
    if not AUTH_REQUIRED.search(details):
        reason = details.lower()
        error_class = "unclassified"
        if any(marker in reason for marker in ("denied", "permission", "eperm", "eacces")):
            error_class = "access_or_permission"
        receipt("session_new", error_code=-32000, error_class=error_class)
        raise RuntimeError("ACP error did not identify authentication as the reason")
    receipt("session_new", error_code=-32000, error_class="authentication_required")
    input_pipe.close()
    wait_ms = int(max(0.0, deadline - time.monotonic()) * 1000)
    if api.wait(process, wait_ms) != 0:
        raise RuntimeError("client did not exit after stdin EOF within the deadline")
    code = w.DWORD()
    check(api.exit_code(process, ct.byref(code)), "GetExitCodeProcess")
    if code.value != 0:
        raise RuntimeError(f"client exited after stdin EOF with code {code.value}")
    try:
        eof = items.get(timeout=max(0.0, deadline - time.monotonic()))
    except queue.Empty:
        raise RuntimeError("stdout did not reach EOF within the deadline") from None
    if eof is not None:
        raise RuntimeError("unexpected output after session/new")
    worker.join(timeout=1)
    receipt("eof", exit_code=0, requests_sent=2)


def launch(api, sid, executable, folders, lpac, timeout):
    import msvcrt

    gemini, home, workspace, canaries = folders
    system_root = os.environ["SystemRoot"]
    environment = {
        "APPDATA": str(home / "roaming"),
        "HOME": str(home),
        "LOCALAPPDATA": str(home / "local"),
        "NO_COLOR": "1",
        "SYSTEMROOT": system_root,
        "TEMP": str(home / "tmp"),
        "TMP": str(home / "tmp"),
        "USERPROFILE": str(home),
        "WINDIR": system_root,
    }
    rows = sorted(f"{name}={value}" for name, value in environment.items())
    env = ct.create_unicode_buffer("\0".join(rows) + "\0\0")
    command_line = ct.create_unicode_buffer(subprocess.list2cmdline([
        str(executable), "acp", "--disable-telemetry", "--gemini-dir", str(gemini),
        "--include-default-customizations=false",
    ]))
    inheritable = SecurityAttributes(ct.sizeof(SecurityAttributes), None, True)
    child_in, output_to_child = w.HANDLE(), w.HANDLE()
    input_from_child, child_out = w.HANDLE(), w.HANDLE()
    process = ProcessInfo()
    input_pipe = None
    output_pipe = None
    stderr = None
    job = None
    assigned = False
    attribute_storage = None
    initialized = False
    try:
        check(api.create_pipe(ct.byref(child_in), ct.byref(output_to_child),
                              ct.byref(inheritable), 0), "CreatePipe(stdin)")
        check(api.create_pipe(ct.byref(input_from_child), ct.byref(child_out),
                              ct.byref(inheritable), 0), "CreatePipe(stdout)")
        for parent_handle in (output_to_child, input_from_child):
            check(api.set_handle_info(parent_handle, 1, 0), "SetHandleInformation")
        stderr = api.open_file("NUL", 0x40000000, 3, ct.byref(inheritable), 3, 0, None)
        check(stderr != INVALID, "CreateFileW(NUL)")

        attribute_count = 3 if lpac else 2
        length = SIZE()
        api.init_attributes(None, attribute_count, 0, ct.byref(length))
        check(length.value, "InitializeProcThreadAttributeList(size)")
        attribute_storage = ct.create_string_buffer(length.value)
        check(api.init_attributes(attribute_storage, attribute_count, 0, ct.byref(length)),
              "InitializeProcThreadAttributeList")
        initialized = True
        capabilities = Capabilities(sid, None, 0, 0)
        inherited_handles = (w.HANDLE * 3)(child_in.value, child_out.value, stderr)
        attributes = [
            (0x00020009, capabilities, "security capabilities"),
            (0x00020002, inherited_handles, "stdio handles"),
        ]
        if lpac:
            attributes.append((0x0002000F, w.DWORD(1), "all application packages opt-out"))
        for kind, value, name in attributes:
            check(api.add_attribute(attribute_storage, 0, kind, ct.byref(value),
                                    ct.sizeof(value), None, None), f"UpdateProcThreadAttribute({name})")

        # Make a single-process job before allowing the client to execute any code.
        job = api.create_job(None, None)
        check(job, "CreateJobObjectW")
        limits = ExtendedJobLimits()
        limits.basic.flags = 0x2000 | 0x8
        limits.basic.active_limit = 1
        check(api.set_job_info(job, 9, ct.byref(limits), ct.sizeof(limits)),
              "SetInformationJobObject")
        info = StartupInfoEx()
        info.info.cb = ct.sizeof(StartupInfoEx)
        info.info.flags = 0x100
        info.info.stdin = child_in.value
        info.info.stdout = child_out.value
        info.info.stderr = stderr
        info.attributes = ct.cast(attribute_storage, PTR)
        flags = 0x00080000 | 0x400 | 0x4 | 0x08000000
        check(api.create_process(str(executable), command_line, None, None, True, flags,
                                 env, str(workspace), ct.byref(info), ct.byref(process)),
              "CreateProcessW(AppContainer)")
        check(api.assign_job(job, process.process), "AssignProcessToJobObject")
        assigned = True
        verify_token_and_canaries(api, process.process, sid, canaries, lpac)
        for child_handle in (child_in, child_out):
            api.close(child_handle)
            child_handle.value = None
        api.close(stderr)
        stderr = None

        input_fd = msvcrt.open_osfhandle(output_to_child.value, os.O_WRONLY | os.O_BINARY)
        output_to_child.value = None
        input_pipe = os.fdopen(input_fd, "wb", buffering=0)
        output_fd = msvcrt.open_osfhandle(input_from_child.value, os.O_RDONLY | os.O_BINARY)
        input_from_child.value = None
        output_pipe = os.fdopen(output_fd, "rb")
        if api.resume(process.thread) == 0xFFFFFFFF:
            raise RuntimeError(f"ResumeThread: Win32 error {ct.get_last_error()}")
        try:
            acp_probe(api, process.process, input_pipe, output_pipe, workspace, time.monotonic() + timeout)
        except (RuntimeError, OSError):
            if api.wait(process.process, 100) == 0:
                code = w.DWORD()
                if api.exit_code(process.process, ct.byref(code)):
                    receipt("client_exit_before_completion", exit_code=code.value)
            raise
    finally:
        if process.process and api.wait(process.process, 0) != 0:
            if assigned:
                api.terminate_job(job, 91)
            else:
                api.terminate_process(process.process, 91)
            if api.wait(process.process, 5000) != 0:
                if job:
                    api.close(job)
                # End the harness promptly instead of blocking on a live thread's pipe.
                os._exit(93)
        for pipe in (input_pipe, output_pipe):
            if pipe is not None:
                pipe.close()
        for handle in (process.process, process.thread, job, stderr, child_in.value,
                       output_to_child.value, input_from_child.value, child_out.value):
            if handle and handle != INVALID:
                api.close(handle)
        if initialized:
            api.delete_attributes(attribute_storage)


def run(source, lpac, timeout, temporary_runner_profile):
    with source.open("rb") as reader:
        if hashlib.file_digest(reader, "sha512").hexdigest() != PIN:
            raise RuntimeError("vendor binary does not match the pinned SHA-512")
    version = sys.getwindowsversion()
    receipt("candidate", vendor_version="1.5.25", pinned_sha512=True, windows_build=version.build)
    api = Win32()
    package_sid = PTR()
    name = "LoupistAgyQa" + uuid.uuid4().hex
    if temporary_runner_profile:
        title = "Disposable Loupist Antigravity qualification"
        status = api.create_profile(name, title, title, None, 0, ct.byref(package_sid))
        operation = "CreateAppContainerProfile"
    else:
        status = api.derive_sid(name, ct.byref(package_sid))
        operation = "DeriveAppContainerSidFromAppContainerName"
    if status != 0 or not package_sid.value:
        raise RuntimeError(f"{operation}: HRESULT {status & 0xffffffff:08x}")
    receipt("container_identity", temporary_appcontainer_profile=temporary_runner_profile)
    try:
        app_sid = as_sid_string(api, package_sid)
        user_sid = current_user_sid(api)
        with tempfile.TemporaryDirectory(prefix="agy-ac-") as temporary:
            root = Path(temporary).resolve()
            acl(api, root, user_sid, app_sid, read_only=True)
            binary = root / "bin"
            binary.mkdir()
            executable = binary / "agy.exe"
            shutil.copyfile(source, executable)
            with executable.open("rb") as reader:
                if hashlib.file_digest(reader, "sha512").hexdigest() != PIN:
                    raise RuntimeError("staged vendor binary does not match the pinned SHA-512")
            read_canary = binary / "allowed.txt"
            read_canary.write_text("grant", encoding="ascii")
            blocked = root / "ungranted"
            blocked.mkdir()
            acl(api, blocked, user_sid)
            denied_canary = blocked / "denied.txt"
            denied_canary.write_text("deny", encoding="ascii")
            all_packages = root / "all-packages"
            all_packages.mkdir()
            acl(api, all_packages, user_sid, ALL_APPLICATION_PACKAGES, read_only=True)
            all_packages_canary = all_packages / "all-packages.txt"
            all_packages_canary.write_text("all application packages", encoding="ascii")
            canaries = read_canary, denied_canary, all_packages_canary
            work = root / "work"
            work.mkdir()
            acl(api, work, user_sid, app_sid)
            icacls = Path(os.environ["SystemRoot"]) / "System32" / "icacls.exe"
            integrity = subprocess.run(
                [str(icacls), str(work), "/setintegritylevel", "(OI)(CI)L", "/Q"],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=10, check=False,
            )
            if integrity.returncode:
                raise RuntimeError(f"icacls failed to label scratch low integrity: {integrity.returncode}")
            gemini, home, workspace = work / "gemini", work / "home", work / "workspace"
            for directory in (gemini, home, workspace, home / "local", home / "roaming", home / "tmp"):
                directory.mkdir()
            launch(api, package_sid, executable,
                   (gemini, home, workspace, canaries), lpac, timeout)
    finally:
        api.free_sid(package_sid)
        if temporary_runner_profile:
            status = api.delete_profile(name)
            if status != 0:
                status = api.delete_profile(name)
            if status != 0:
                receipt("container_cleanup", temporary_appcontainer_profile_deleted=False)
                raise RuntimeError(f"DeleteAppContainerProfile: HRESULT {status & 0xffffffff:08x}")
            receipt("container_cleanup", temporary_appcontainer_profile_deleted=True)
    receipt("complete", passed=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--agy", required=True, type=Path, help="path to pinned Windows agy.exe")
    parser.add_argument("--timeout", type=int, choices=range(5, 61), default=30,
                        metavar="5..60", help="seconds for ACP and vendor exit")
    parser.add_argument("--appcontainer", action="store_true",
                        help="explicit diagnostic run without LPAC opt-out")
    parser.add_argument("--temporary-runner-profile", action="store_true",
                        help="create and delete a one-off Windows AppContainer registration")
    args = parser.parse_args()
    if os.name != "nt" or ct.sizeof(PTR) != 8:
        parser.error("this qualification requires 64-bit Windows")
    hosted_actions = (
        os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
    )
    if args.temporary_runner_profile and not hosted_actions:
        parser.error("temporary AppContainer registration is available only on GitHub-hosted Actions")
    try:
        run(args.agy.resolve(strict=True), not args.appcontainer, args.timeout,
            args.temporary_runner_profile)
    except RuntimeError as exc:
        receipt("failed", reason=str(exc))
        return 1
    except (OSError, subprocess.TimeoutExpired) as exc:
        receipt("failed", reason=type(exc).__name__, winerror=getattr(exc, "winerror", None))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())

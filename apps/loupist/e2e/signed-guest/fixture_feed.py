"""Temporarily expose the exact signed draft feed in one disposable hosted guest."""
from contextlib import ExitStack, contextmanager
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

from signed_qa import REPO, ensure, guest_root

HOSTS = Path("/etc/hosts")
SYSTEM_KEYCHAIN = "/Library/Keychains/System.keychain"
FEED = f"https://github.com/{REPO}/releases/latest/download/latest.json"


class FixtureDiagnostics:
    def __init__(self, path, env):
        self.path = path
        self.env = {
            key: value for key, value in env.items()
            if key not in ("GH_TOKEN", "GITHUB_TOKEN", "ACTIONS_RUNTIME_TOKEN",
                           "ACTIONS_ID_TOKEN_REQUEST_TOKEN")
        }

    def mark(self, stage, outcome, **fields):
        event = json.dumps({"stage": stage, "outcome": outcome, **fields})
        with self.path.open("a", encoding="utf-8") as receipt:
            receipt.write(event + "\n")
        print("Fixture diagnostics:", event, flush=True)

    @contextmanager
    def stage(self, name):
        start = time.monotonic()
        self.mark(name, "start")
        try:
            yield
        except BaseException as error:
            detail = {}
            if isinstance(error, subprocess.TimeoutExpired):
                detail["timeout_seconds"] = error.timeout
            elif isinstance(error, subprocess.CalledProcessError):
                detail["exit_code"] = error.returncode
            self.mark(name, "error", error=type(error).__name__,
                      elapsed_ms=round((time.monotonic() - start) * 1000), **detail)
            raise
        else:
            self.mark(name, "complete", elapsed_ms=round((time.monotonic() - start) * 1000))

    def run(self, name, *args, timeout=20, check=True, capture=False):
        with self.stage(name):
            return subprocess.run(list(map(str, args)), env=self.env, timeout=timeout,
                                  check=check, text=True, capture_output=capture)

    def sudo(self, name, *args, **kwargs):
        return self.run(name, "/usr/bin/sudo", "-n", *args, **kwargs)


def restore_hosts(trace, original):
    trace.sudo("cleanup restore hosts", "/bin/cp", original, HOSTS)
    trace.sudo("cleanup flush resolver cache", "/usr/bin/dscacheutil", "-flushcache")


def make_test_identity(trace, directory):
    openssl = "/usr/bin/openssl"
    ca_key, ca = directory / "ca.key", directory / "ca.pem"
    server_key, csr, server = (directory / name for name in ("server.key", "server.csr", "server.pem"))
    config = directory / "extensions.cnf"
    config.write_text(
        "[req]\ndistinguished_name=dn\n[dn]\n[ca]\n"
        "basicConstraints=critical,CA:true,pathlen:0\nkeyUsage=critical,keyCertSign,cRLSign\n"
        "[server]\nbasicConstraints=critical,CA:false\nkeyUsage=digitalSignature,keyEncipherment\n"
        "extendedKeyUsage=serverAuth\nsubjectAltName=DNS:github.com\n"
    )
    trace.run("generate fixture CA", openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
        "-subj", f"/CN=Loupist signed QA {uuid4()}", "-config", config, "-extensions", "ca",
        "-keyout", ca_key, "-out", ca, capture=True)
    trace.run("generate fixture CSR", openssl, "req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
        "-subj", "/CN=github.com", "-config", config, "-keyout", server_key, "-out", csr, capture=True)
    trace.run("sign fixture leaf", openssl, "x509", "-req", "-in", csr, "-CA", ca, "-CAkey", ca_key, "-CAcreateserial",
        "-sha256", "-days", "1", "-extfile", config, "-extensions", "server", "-out", server,
        capture=True)
    fingerprint = trace.run("read fixture CA fingerprint", openssl, "x509", "-in", ca,
                            "-noout", "-fingerprint", "-sha1", capture=True)
    fingerprint = fingerprint.stdout.split("=", 1)[1].strip().replace(":", "")
    return ca, fingerprint, server, server_key


def stop_server(trace, child, pid_file):
    with trace.stage("cleanup stop TLS server"):
        try:
            if pid_file.is_file() and child.poll() is None:
                pid = int(pid_file.read_text().strip())
                result = trace.sudo("cleanup signal TLS server", "/bin/kill", "-TERM", pid,
                                    timeout=8, check=False, capture=True)
                trace.mark("cleanup signal TLS server", "result", exit_code=result.returncode)
        finally:
            try:
                child.wait(timeout=10)
            except subprocess.TimeoutExpired:
                trace.mark("cleanup wait for TLS server", "timeout", timeout_seconds=10)
                child.terminate()
                child.wait(timeout=5)


@contextmanager
def candidate_feed(root, source, assets, trace):
    guest_root(root)
    ensure(os.environ.get("GITHUB_REPOSITORY") == REPO
           and os.environ.get("GITHUB_ACTIONS") == "true"
           and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
           "The candidate TLS fixture is restricted to an isolated hosted Mac VM.")
    trace.sudo("verify noninteractive sudo", "-v")
    with tempfile.TemporaryDirectory(prefix="feed-", dir=root) as temporary, ExitStack() as cleanup:
        directory = Path(temporary)
        original = directory / "hosts-original"
        trace.run("read original hosts", "/bin/cp", HOSTS, original)
        ensure(not any("github.com" in row.split("#", 1)[0].split()[1:]
                       for row in original.read_text().splitlines()),
               "The disposable guest already overrides the fixture hostname.")
        ca, fingerprint, cert, key = make_test_identity(trace, directory)
        trace.sudo("trust fixture CA", "/usr/bin/security", "add-trusted-cert", "-d", "-r", "trustRoot",
                   "-p", "ssl", "-s", "github.com", "-k", SYSTEM_KEYCHAIN, ca)
        cleanup.callback(trace.sudo, "cleanup delete fixture CA", "/usr/bin/security", "delete-certificate",
                         "-Z", fingerprint, SYSTEM_KEYCHAIN)
        cleanup.callback(trace.sudo, "cleanup remove fixture trust", "/usr/bin/security",
                         "remove-trusted-cert", "-d", ca)

        edited = directory / "hosts-fixture"
        edited.write_text(original.read_text() + "\n127.0.0.1 github.com # Loupist disposable signed QA\n")
        cleanup.callback(restore_hosts, trace, original)
        trace.sudo("install fixture hosts", "/bin/cp", edited, HOSTS)
        trace.sudo("flush resolver cache", "/usr/bin/dscacheutil", "-flushcache")

        pid_file = directory / "server.pid"
        with trace.stage("launch TLS server"), (root / "evidence" / "fixture-server.log").open("w") as log:
            child = subprocess.Popen([
                "/usr/bin/sudo", "-n", "/bin/sh", "-c",
                'printf "%s\\n" "$$" > "$1"; shift; exec "$@"', "fixture", str(pid_file),
                sys.executable, str(source / "apps/loupist/scripts/serve-update-candidate.py"),
                "--assets", str(assets), "--certificate", str(cert), "--private-key", str(key),
            ], stdout=log, stderr=subprocess.STDOUT, start_new_session=True, env=trace.env)
        cleanup.callback(stop_server, trace, child, pid_file)
        with trace.stage("fixture HTTPS readiness"):
            deadline = time.monotonic() + 30
            while child.poll() is None and time.monotonic() < deadline:
                ready = trace.run("HTTPS HEAD probe", "/usr/bin/curl", "--fail", "--silent", "--show-error",
                                  "--head", "--noproxy", "*", "--max-time", 3, FEED,
                                  timeout=5, check=False, capture=True)
                marker = "LoupistQualification/1" in ready.stdout
                trace.mark("HTTPS HEAD probe", "result", exit_code=ready.returncode, fixture_header=marker)
                if ready.returncode == 0 and marker:
                    break
                time.sleep(0.5)
            else:
                raise RuntimeError("The disposable native TLS fixture did not become ready.")
        yield

"""Temporarily expose the exact signed draft feed in one disposable hosted guest."""
from contextlib import ExitStack, contextmanager
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

from signed_qa import REPO, cmd, ensure, guest_root

HOSTS = Path("/etc/hosts")
SYSTEM_KEYCHAIN = "/Library/Keychains/System.keychain"
FEED = f"https://github.com/{REPO}/releases/latest/download/latest.json"


def sudo(*args):
    return cmd("/usr/bin/sudo", "-n", *args)


def flush_hosts():
    sudo("/usr/bin/dscacheutil", "-flushcache")


def restore_hosts(original):
    sudo("/bin/cp", original, HOSTS)
    flush_hosts()


def make_test_identity(directory):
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
    cmd(openssl, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "1",
        "-subj", f"/CN=Loupist signed QA {uuid4()}", "-config", config, "-extensions", "ca",
        "-keyout", ca_key, "-out", ca, capture=True)
    cmd(openssl, "req", "-new", "-newkey", "rsa:2048", "-nodes", "-sha256",
        "-subj", "/CN=github.com", "-config", config, "-keyout", server_key, "-out", csr, capture=True)
    cmd(openssl, "x509", "-req", "-in", csr, "-CA", ca, "-CAkey", ca_key, "-CAcreateserial",
        "-sha256", "-days", "1", "-extfile", config, "-extensions", "server", "-out", server,
        capture=True)
    fingerprint = cmd(openssl, "x509", "-in", ca, "-noout", "-fingerprint", "-sha1",
                      capture=True).stdout.split("=", 1)[1].strip().replace(":", "")
    return ca, fingerprint, server, server_key


def stop_server(child, pid_file):
    if pid_file.is_file():
        pid = int(pid_file.read_text().strip())
        if child.poll() is None:
            cmd("/usr/bin/sudo", "-n", "/bin/kill", "-TERM", pid, check=False, capture=True)
    try:
        child.wait(timeout=10)
    except subprocess.TimeoutExpired:
        child.terminate()
        child.wait(timeout=5)


@contextmanager
def candidate_feed(root, source, assets):
    guest_root(root)
    ensure(os.environ.get("GITHUB_REPOSITORY") == REPO
           and os.environ.get("GITHUB_ACTIONS") == "true"
           and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted",
           "The candidate TLS fixture is restricted to an isolated hosted Mac VM.")
    sudo("-v")
    with tempfile.TemporaryDirectory(prefix="feed-", dir=root) as temporary, ExitStack() as cleanup:
        directory = Path(temporary)
        original = directory / "hosts-original"
        cmd("/bin/cp", HOSTS, original)
        ensure(not any("github.com" in row.split("#", 1)[0].split()[1:]
                       for row in original.read_text().splitlines()),
               "The disposable guest already overrides the fixture hostname.")
        ca, fingerprint, cert, key = make_test_identity(directory)
        sudo("/usr/bin/security", "add-trusted-cert", "-d", "-r", "trustRoot", "-p", "ssl",
             "-s", "github.com", "-k", SYSTEM_KEYCHAIN, ca)
        cleanup.callback(sudo, "/usr/bin/security", "delete-certificate",
                         "-Z", fingerprint, SYSTEM_KEYCHAIN)
        cleanup.callback(sudo, "/usr/bin/security", "remove-trusted-cert", "-d", ca)

        edited = directory / "hosts-fixture"
        edited.write_text(original.read_text() + "\n127.0.0.1 github.com # Loupist disposable signed QA\n")
        cleanup.callback(restore_hosts, original)
        sudo("/bin/cp", edited, HOSTS)
        flush_hosts()

        pid_file = directory / "server.pid"
        with (root / "evidence" / "fixture-server.log").open("w") as log:
            child = subprocess.Popen([
                "/usr/bin/sudo", "-n", "/bin/sh", "-c",
                'printf "%s\\n" "$$" > "$1"; shift; exec "$@"', "fixture", str(pid_file),
                sys.executable, str(source / "apps/loupist/scripts/serve-update-candidate.py"),
                "--assets", str(assets), "--certificate", str(cert), "--private-key", str(key),
            ], stdout=log, stderr=subprocess.STDOUT, start_new_session=True)
        cleanup.callback(stop_server, child, pid_file)
        deadline = time.monotonic() + 30
        while child.poll() is None and time.monotonic() < deadline:
            ready = cmd("/usr/bin/curl", "--fail", "--silent", "--show-error", "--head",
                        "--noproxy", "*", "--max-time", 3, FEED, check=False, capture=True)
            if ready.returncode == 0 and "LoupistQualification/1" in ready.stdout:
                break
            time.sleep(0.5)
        else:
            raise RuntimeError("The disposable native TLS fixture did not become ready.")
        yield

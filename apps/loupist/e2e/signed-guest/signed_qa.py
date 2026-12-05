#!/usr/bin/env python3
"""Prepare and drive an unchanged signed Loupist in a disposable ARM64 macOS guest."""

from __future__ import annotations

from contextlib import closing
import ctypes
import hashlib
import json
import os
from pathlib import Path
import platform
import plistlib
import sqlite3
import subprocess
import sys
import time
import tomllib

REPO = "loupistai/loupist"
TAG = "v0.2.0"
PREDECESSOR = "v0.1.13"
OLD_SOURCE = "f88c0cfbe51cd5d879306462882ed7eb79d43277"
PREDECESSOR_SET = "9a34c367b2e07e5d1748c04cc5843d6f679bbab6f7f03bfd7170f2b7422041a2"
PREDECESSOR_BUILD = "35"
PREDECESSOR_PRODUCER = "47420237194"
TEAM = "FX2J28HNK6"
BUNDLE_ID = "com.monarchjuno.loupist"
HERE = Path(__file__).resolve().parent


def cmd(*args, capture=False, check=True, env=None):
    return subprocess.run(
        list(map(str, args)),
        check=check,
        text=True,
        capture_output=capture,
        env=env,
    )


def ensure(condition, message):
    if not condition:
        raise RuntimeError(message)


def clean_json(path, value):
    path.write_text(
        json.dumps(value, indent=2, sort_keys=True) + "\n", encoding="utf-8"
    )


def digest(path):
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def verify_assets(source, assets, tag, commit, expected_set=None, attest=False):
    assets = assets.resolve(strict=True)
    metadata = json.loads(
        (assets / "RELEASE-METADATA.json").read_text(encoding="utf-8")
    )
    scripts = source / "apps/loupist/scripts"
    cmd(
        sys.executable,
        scripts / "verify-release-assets.py",
        "--repository",
        REPO,
        "--version",
        tag[1:],
        "--tag",
        tag,
        "--source-commit",
        commit,
        "--profile",
        source / "apps/loupist/release-profile.json",
        "--assets",
        assets,
    )
    record = metadata["macos_signing"]
    ensure(
        record["mode"] == "developer-id"
        and record["team_id"] == TEAM
        and record["notarized"] is True,
        "Release metadata is not the expected notarized Developer ID record.",
    )
    set_digest = digest(assets / "SHA256SUMS")
    if expected_set:
        ensure(
            set_digest == expected_set,
            "Candidate-set SHA-256 differs from the sealed draft.",
        )
    if attest:
        for asset in sorted(assets.iterdir()):
            cmd(
                "gh",
                "attestation",
                "verify",
                asset,
                "--repo",
                REPO,
                "--signer-workflow",
                REPO + "/.github/workflows/release.yml",
                "--source-ref",
                "refs/tags/" + tag,
                "--source-digest",
                commit,
                "--deny-self-hosted-runners",
            )
    return {
        "tag": tag,
        "source_commit": commit,
        "candidate_set_sha256": set_digest,
        "team_id": TEAM,
        "artifact_count": len(list(assets.iterdir())),
        "certificate_sha256": record["certificate_sha256"],
        "bundle_version": metadata["macos_bundle_version"],
        "producer_run_id": metadata["workflow_run_id"],
        "attestations_verified": attest,
    }


def guest_root(root):
    ensure(
        platform.system() == "Darwin" and platform.machine() == "arm64",
        "GUI qualification requires ARM64 macOS.",
    )
    hosted = (
        os.environ.get("GITHUB_ACTIONS") == "true"
        and os.environ.get("RUNNER_ENVIRONMENT") == "github-hosted"
        and os.environ.get("RUNNER_OS") == "macOS"
        and os.environ.get("RUNNER_ARCH") == "ARM64"
    )
    virtual = cmd(
        "/usr/sbin/sysctl", "-n", "kern.hv_vmm_present", check=False, capture=True
    )
    local_guest = (
        os.environ.get("LOUPIST_QA_ISOLATED_GUEST") == "1"
        and virtual.stdout.strip() == "1"
    )
    ensure(
        hosted or local_guest,
        "Guest guard refused this machine before app, profile or trust access.",
    )
    home = Path.home().resolve()
    ensure(
        os.stat("/dev/console").st_uid == os.getuid() and os.getuid() != 0,
        "Use the disposable guest's signed-in GUI user.",
    )
    parent = Path(os.environ["RUNNER_TEMP"]).resolve() if hosted else home
    root = root.resolve()
    ensure(
        root.parent == parent and root.name.startswith("loupist-signed-qa-"),
        f"Use a loupist-signed-qa-* directory directly under {parent}.",
    )
    return root, home


def desktop_identity(app, version, expected_cdhash=None):
    info = plistlib.loads((app / "Contents/Info.plist").read_bytes())
    ensure(
        info["CFBundleShortVersionString"] == version,
        "The app version differs from the expected version.",
    )
    ensure(
        info["CFBundleIdentifier"] == BUNDLE_ID
        and info["CFBundleExecutable"] == "loupist",
        "The installed bundle is not the expected Loupist app.",
    )
    cmd("/usr/bin/codesign", "--verify", "--deep", "--strict", app)
    identity = cmd("/usr/bin/codesign", "-dv", "--verbose=4", app, capture=True).stderr
    fields = dict(line.split("=", 1) for line in identity.splitlines() if "=" in line)
    ensure(
        fields.get("TeamIdentifier") == TEAM and fields.get("CDHash"),
        "Signed app has the wrong Apple team.",
    )
    if expected_cdhash:
        ensure(
            fields["CDHash"] == expected_cdhash,
            "Updated app differs from the signed draft app.",
        )
    cmd("/usr/sbin/spctl", "--assess", "--type", "execute", app)
    cmd("xcrun", "stapler", "validate", app)
    return {
        "bundle_id": BUNDLE_ID,
        "version": version,
        "bundle_version": info["CFBundleVersion"],
        "team_id": TEAM,
        "cdhash": fields["CDHash"],
    }


def mounted(source, assets, root, tag, destination=None):
    version = tag[1:]
    mount = root / ("mount-" + version)
    mount.mkdir()
    dmg = assets / f"Loupist-{version}-aarch64-apple-darwin.dmg"
    cmd("/usr/bin/hdiutil", "verify", dmg)
    cmd("xcrun", "stapler", "validate", dmg)
    cmd(
        "/usr/bin/hdiutil",
        "attach",
        dmg,
        "-nobrowse",
        "-readonly",
        "-mountpoint",
        mount,
    )
    try:
        app = mount / "Loupist.app"
        cmd(
            sys.executable,
            source / "apps/loupist/scripts/macos_release_signing.py",
            "verify-bundle",
            "--app",
            app,
            "--dmg",
            dmg,
            "--updater",
            assets / f"Loupist-{version}-darwin-aarch64.app.tar.gz",
            "--metadata",
            assets / "RELEASE-METADATA.json",
        )
        identity = desktop_identity(app, version)
        if destination is not None:
            ensure(not destination.exists(), "Installation destination already exists.")
            destination.parent.mkdir()
            cmd("/usr/bin/ditto", app, destination)
            ensure(
                desktop_identity(destination, version, identity["cdhash"]) == identity,
                "Copied app identity differs from mounted app.",
            )
        return identity
    finally:
        cmd("/usr/bin/hdiutil", "detach", mount)
        mount.rmdir()


def pids():
    result = cmd("/usr/bin/pgrep", "-x", "loupist", check=False, capture=True)
    ensure(result.returncode in (0, 1), "Could not inventory desktop app processes.")
    return [int(value) for value in result.stdout.split()]


def process_path(pid):
    proc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    proc.proc_pidpath.argtypes = [ctypes.c_int, ctypes.c_void_p, ctypes.c_uint32]
    proc.proc_pidpath.restype = ctypes.c_int
    buffer = ctypes.create_string_buffer(4096)
    if proc.proc_pidpath(pid, buffer, len(buffer)) <= 0:
        return None
    return os.fsdecode(buffer.value)


def wait_active(app, old_pid=None, timeout=105):
    expected = str(app / "Contents/MacOS/loupist")
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        running = pids()
        if len(running) == 1 and running[0] != old_pid:
            if process_path(running[0]) == expected:
                return running[0]
        time.sleep(0.5)
    raise RuntimeError(
        f"Timed out waiting for the unique signed app process at {expected}."
    )


def launch(app, *, env=None):
    ensure(not pids(), "A Loupist process already exists in the guest.")
    cmd("/usr/bin/open", "-n", app, env=env)
    return wait_active(app)


def exact_source_reads(chats, marker, locator):
    evidence = []
    for session_id, messages in chats.items():
        for message in messages:
            if marker not in message["content"] or message["observedExactCount"] < 1:
                continue
            for ref in message["memoryRefs"]:
                if (
                    ref["access"] == "exact_read"
                    and ref["kind"] == "source"
                    and (ref["recordId"], ref.get("spanId")) == locator
                    and ref["readRef"]
                    and ref.get("receiptId") == ref["readRef"]
                ):
                    evidence.append(
                        {
                            "sessionId": session_id,
                            "messageId": message["id"],
                            **{
                                key: ref[key]
                                for key in (
                                    "recordId",
                                    "spanId",
                                    "readRef",
                                    "receiptId",
                                )
                            },
                        }
                    )
    return evidence


def database(path, root, workspace, first_answer, marker, locator):
    path = path.resolve(strict=True)
    ensure(
        path.parent == root or path.is_relative_to(workspace),
        "Database is outside the validated disposable app/workspace roots.",
    )
    markers = (first_answer, marker)
    uri = path.as_uri() + "?mode=ro"
    with closing(sqlite3.connect(uri, uri=True, timeout=10)) as db, db:
        ensure(
            db.execute("PRAGMA quick_check").fetchall() == [("ok",)],
            "SQLite quick check failed.",
        )
        profiles = [
            row[0] for row in db.execute("SELECT id FROM loupist_profiles ORDER BY id")
        ]
        chats = {
            session_id: [
                message
                for message in json.loads(payload)["messages"]
                if message["role"] == "assistant" and message["status"] == "complete"
            ]
            for session_id, payload in db.execute(
                "SELECT id,data_json FROM chat_sessions"
            )
        }
        sources = {
            row[0]: row[1]
            for row in db.execute("SELECT record_id,title FROM knowledge_sources")
        }
        settings_rows = db.execute(
            "SELECT data_json FROM app_settings ORDER BY id"
        ).fetchall()
        source_ids = sorted(
            key for key, title in sources.items() if title == "Signed QA Source"
        )
        world_jobs = db.execute(
            """
            SELECT job.job_id, job.loupist_id, job.world_record_id,
                   job.world_revision_id, job.status,
                   world.owner_loupist_id AS world_owner, head.revision_id AS world_head,
                   source.title AS source_title,
                   json_extract(job.payload_json, '$.sourceBinding.sourceRevisionId')
                       AS source_revision_id,
                   json_extract(job.payload_json, '$.sourceBinding.spanId') AS span_id
            FROM knowledge_graph_outbox job
            LEFT JOIN knowledge_records world
                ON world.record_id = job.world_record_id AND world.kind = 'world'
            LEFT JOIN knowledge_record_heads head ON head.record_id = world.record_id
            LEFT JOIN knowledge_records source
                ON source.record_id = json_extract(job.payload_json, '$.sourceBinding.sourceRecordId')
                AND source.kind = 'source'
            WHERE json_extract(job.payload_json, '$.episodeKind') = 'source_span'
            ORDER BY job.job_id
            """
        )
        world_jobs.row_factory = sqlite3.Row
        return {
            "schema": [
                db.execute("PRAGMA user_version").fetchone()[0],
                db.execute(
                    "SELECT version FROM knowledge_schema WHERE id=1"
                ).fetchone()[0],
            ],
            "profiles": profiles,
            "saved_chat": {
                marker: sorted(
                    session_id
                    for session_id, messages in chats.items()
                    if any(marker in message["content"] for message in messages)
                )
                for marker in markers
            },
            "assistant_answer_counts": {
                marker: sum(
                    marker in message["content"]
                    for messages in chats.values()
                    for message in messages
                )
                for marker in markers
            },
            "source_ids": source_ids,
            "exact_source_reads": exact_source_reads(chats, marker, locator),
            "world_source_jobs": [dict(row) for row in world_jobs],
            "settings_digest": hashlib.sha256(
                json.dumps(settings_rows, sort_keys=True).encode()
            ).hexdigest(),
            "backups": sorted(
                backup.name
                for backup in path.parent.glob(path.name + ".upgrade-backup-*")
            ),
        }


def snapshot(home, workspace, first_answer, marker, locator):
    profile = home / ".loupist"
    ensure(
        profile.is_dir() and not profile.is_symlink(),
        "Expected new guest profile was not created.",
    )
    catalogs = list(profile.glob("catalog.sqlite3"))
    libraries = list(workspace.glob("**/.loupist/loupist.sqlite3"))
    ensure(
        len(catalogs) == 1 and len(libraries) == 1,
        "Expected one guest catalog and one native folder Loupist database.",
    )
    config = profile / "config.toml"
    ensure(
        config.is_file() and not config.is_symlink(),
        "No ordinary guest settings file was saved.",
    )
    preferences = tomllib.loads(config.read_text(encoding="utf-8"))
    return {
        "deep_research_minutes": preferences.get("chat", {}).get(
            "deep_research_minutes"
        ),
        "catalog": database(
            catalogs[0], profile, workspace, first_answer, marker, locator
        ),
        "library": database(
            libraries[0], profile, workspace, first_answer, marker, locator
        ),
    }

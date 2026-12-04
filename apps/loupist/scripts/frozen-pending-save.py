"""Rehearse pending-save reset and downgrade with real, separately built readers.

Run from the repository with the usual Cargo build environment. Each scenario
owns a temporary local catalog and external workspace. Historical data comes
from the frozen executable. SQLite backup preserves its genuine schema.
"""

import argparse
from contextlib import closing
import json
import os
import re
import shutil
import sqlite3
import subprocess
import tempfile
from pathlib import Path


ROOT = Path(__file__).resolve().parents[3]
CRATE = Path("apps/loupist/src-tauri")
TESTS = Path("src/commands/loupist_folder_tests")
OLD = "dbee679329fae1ff1a61c2fe3d8dd60660745ec0"
PRE_TICKET = "79bcae59c7873b72d2adb88427e5bbe79e1723bc"
FROZEN = "commands::loupist_folder_tests::frozen_pending::frozen_reset_remove_and_newer_reader_fence"
CANDIDATE = "commands::loupist_folder_tests::pending_candidate::candidate_reset_control_and_relaunch"


def checkout(directory, revision, inject_historical_probe=True):
    directory.mkdir()
    with subprocess.Popen(
        ["git", "archive", revision], cwd=ROOT, stdout=subprocess.PIPE
    ) as archive:
        subprocess.run(["tar", "-x", "-C", directory], stdin=archive.stdout, check=True)
        if archive.wait():
            raise RuntimeError(f"git archive failed for {revision}")
    crate = directory / CRATE
    for component in ["pi-runtime", "python-runtime", "embed_assets"]:
        source = ROOT / CRATE / "resources" / component
        if source.exists():
            (crate / "resources" / component).symlink_to(
                source, target_is_directory=True
            )
    if not inject_historical_probe:
        return directory
    (crate / TESTS).mkdir(exist_ok=True)
    shutil.copyfile(
        ROOT / CRATE / TESTS / "frozen_pending.rs", crate / TESTS / "frozen_pending.rs"
    )
    with (crate / TESTS.with_suffix(".rs")).open("a") as source:
        source.write("\nmod frozen_pending;\n")
    with (crate / "src/app.rs").open("a") as source:
        source.write("""
#[cfg(test)]
#[test]
#[ignore]
fn frozen_pending_catalog_startup_refusal() {
    let path = std::path::PathBuf::from(std::env::var_os("LOUPIST_FENCE_FIXTURE").unwrap());
    assert!(path.join("synthetic-fixture").is_file());
    let result = open_app_store(&path.join("candidate.sqlite3"));
    assert_eq!(result.err().expect("newer catalog refused").code, "catalog_newer_version");
}
""")
    return directory


def build(source, destination, probe):
    # Cargo can reuse the same test executable name for two checkouts of
    # this package. A unique workspace wrapper changes that artifact hash
    # while allowing the four readers to share compiled third-party crates.
    windows = os.name == "nt"
    wrapper = destination.with_suffix(".cmd" if windows else ".sh")
    wrapper.write_text("@echo off\n%*\n" if windows else '#!/bin/sh\nexec "$@"\n')
    wrapper.chmod(0o700)
    env = {**os.environ, "RUSTC_WORKSPACE_WRAPPER": str(wrapper)}
    command = [
        "cargo",
        "test",
        "--manifest-path",
        str(source / CRATE / "Cargo.toml"),
        "--locked",
        "--lib",
        "--no-run",
        "--message-format=json-render-diagnostics",
        "frozen_pending",
    ]
    with subprocess.Popen(command, env=env, stdout=subprocess.PIPE, text=True) as run:
        binary = None
        for line in run.stdout:
            message = json.loads(line)
            if message.get("executable") and message.get("profile", {}).get("test"):
                binary = Path(message["executable"])
        if run.wait() or not binary:
            raise RuntimeError(f"could not build reader in {source}")
    # Keep independent inodes if the next build reuses the executable path.
    shutil.copy2(binary, destination)
    listed = subprocess.check_output(
        [destination, "--list", "--exact", probe], text=True
    )
    if f"{probe}: test" not in listed.splitlines():
        raise AssertionError(f"{destination.name} has no {probe} probe")
    return destination


def invoke(binary, case, fixture, action):
    env = {
        **os.environ,
        "LOUPIST_FENCE_FIXTURE": str(fixture),
        "LOUPIST_FENCE_ACTION": action,
    }
    result = subprocess.run(
        [binary, case, "--ignored", "--exact", "--nocapture"],
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        text=True,
    )
    if result.returncode or "1 passed" not in result.stdout:
        raise AssertionError(
            f"{binary.name} {case} {action} failed ({result.returncode})\n{result.stdout}"
        )
    print(f"{binary.name} {action}: passed", flush=True)


def snapshot(source, destination):
    if not destination.exists():
        destination.touch(mode=0o600)
    with (
        closing(sqlite3.connect(source)) as before,
        closing(sqlite3.connect(destination)) as after,
    ):
        before.backup(after)


def historical_fixture(database, before):
    """Copy only synthetic ticket inputs into the frozen build's own database."""
    with closing(sqlite3.connect(before)) as db, db:
        db.execute("ATTACH DATABASE ? AS staged", [str(database)])
        db.execute("""INSERT OR REPLACE INTO main.app_settings
                      SELECT * FROM staged.app_settings WHERE id GLOB 'pending-*'""")
        db.execute("""INSERT OR REPLACE INTO main.chat_sessions
                      SELECT * FROM staged.chat_sessions WHERE id='chat-pending-save'""")
    snapshot(before, database)


def require_schema(database, expected):
    with closing(sqlite3.connect(database)) as db:
        result = (
            db.execute("PRAGMA user_version").fetchone()[0],
            db.execute("SELECT version FROM knowledge_schema WHERE id=1").fetchone()[0],
        )
    if result != expected:
        raise AssertionError(f"{database} opened with {result}, expected {expected}")


def verify_historical_reader(root, reader, expected):
    fixture = root / f"schema-{reader.name}"
    fixture.mkdir(mode=0o700)
    (fixture / "synthetic-fixture").touch()
    invoke(reader, FROZEN, fixture, "create")
    for database in (
        fixture / "app/catalog.sqlite3",
        fixture / "workspace/.loupist/loupist.sqlite3",
    ):
        require_schema(database, expected)


def rehearse(fixtures, old, previous, ticket_reader, candidate, action, final_schema):
    base = fixtures / action
    base.mkdir(mode=0o700)
    (base / "synthetic-fixture").touch()
    catalog = base / "app/catalog.sqlite3"
    folder = base / "workspace/.loupist/loupist.sqlite3"
    invoke(old, FROZEN, base, "create")
    snapshot(catalog, base / "historical-catalog")
    snapshot(folder, base / "historical-folder")
    invoke(ticket_reader, CANDIDATE, base, "stage")
    for database in [catalog, folder]:
        require_schema(database, (15, 15))
    snapshot(catalog, base / "candidate.sqlite3")
    if action == "control":
        # Each reader owns an isolated catalog that still understands the
        # registered folder. Binding, import, reconnect and catalog startup
        # must refuse before a reset is possible.
        for binary in [old, previous]:
            snapshot(base / "historical-catalog", catalog)
            invoke(binary, FROZEN, base, "fence")
            invoke(
                binary, "app::frozen_pending_catalog_startup_refusal", base, "catalog"
            )
    snapshot(base / "candidate.sqlite3", catalog)
    historical_fixture(catalog, base / "historical-catalog")
    historical_fixture(folder, base / "historical-folder")
    private = base / "workspace/.loupist/knowledge-blobs/pending-v1"
    assert any(p.is_file() for p in private.rglob("*"))
    invoke(old, FROZEN, base, action)
    if action == "reset-remove":
        assert any(p.is_file() for p in private.rglob("*")), (
            "frozen Remove leaves the unreachable bytes"
        )
    for _ in range(2):
        invoke(
            candidate,
            CANDIDATE,
            base,
            "after-control" if action == "control" else "after-reset",
        )
        for database in (catalog, folder):
            require_schema(database, final_schema)
    if action != "control":
        assert not any(p.is_file() for p in private.rglob("*")), (
            "candidate reset left staged bytes"
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--ticket-source",
        type=Path,
        help="separate checkout of the Store 15 / Knowledge 15 SAVE3b implementation",
    )
    ticket_source = parser.parse_args().ticket_source
    with tempfile.TemporaryDirectory(prefix="loupist-frozen-save-") as temporary:
        root = Path(temporary)
        readers = [
            build(checkout(root / rev, rev), root / f"reader-{rev[:9]}", FROZEN)
            for rev in [OLD, PRE_TICKET]
        ]
        for reader, expected in zip(readers, [(14, 12), (14, 15)]):
            verify_historical_reader(root, reader, expected)
        candidate = build(ROOT, root / "candidate", CANDIDATE)
        versions = []
        for name in ("store", "knowledge"):
            schema = (ROOT / CRATE / "src" / name / "schema.rs").read_text()
            version = re.search(
                rf"const {name.upper()}_SCHEMA_VERSION: i64 = (\d+);", schema
            )
            if version is None:
                raise RuntimeError(f"could not read the {name} schema version")
            versions.append(int(version[1]))
        final_schema = tuple(versions)
        if ticket_source is None:
            if (
                "KNOWLEDGE_SCHEMA_VERSION: i64 = 15;"
                in (ROOT / CRATE / "src/knowledge/schema.rs").read_text()
            ):
                ticket_source = ROOT
            else:
                # The Store fence must be tested independently of Knowledge 16.
                commits = subprocess.check_output(
                    [
                        "git",
                        "log",
                        "--format=%H",
                        "-S",
                        "STORE_SCHEMA_VERSION: i64 = 15;",
                        "--",
                        str(CRATE / "src/store/schema.rs"),
                    ],
                    cwd=ROOT,
                    text=True,
                ).splitlines()
                if not commits:
                    raise RuntimeError(
                        "supply --ticket-source pointing to the Store 15 / Knowledge 15 checkout"
                    )
                ticket_source = checkout(
                    root / "ticket-source", commits[-1], inject_historical_probe=False
                )
        ticket_source = ticket_source.resolve()
        ticket_reader = (
            candidate
            if ticket_source == ROOT
            else build(ticket_source, root / "store15-knowledge15", CANDIDATE)
        )
        for action in ["reset", "control", "reset-remove"]:
            rehearse(root, *readers, ticket_reader, candidate, action, final_schema)


if __name__ == "__main__":
    main()

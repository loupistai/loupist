#!/usr/bin/env python3
"""Drive the unchanged signed app and verify synthetic acceptance in a fresh hosted VM."""

import argparse
from contextlib import closing, contextmanager
from http.server import ThreadingHTTPServer
import hashlib
import json
import os
from pathlib import Path
import secrets
import shutil
import signal
import sqlite3
import subprocess
import sys
import time
from threading import Thread

from fixture_provider import (
    DISCOVERY_REQUEST,
    DISCOVERY_RESULT,
    FIRST_ANSWER,
    FIRST_REQUEST,
    MODEL,
    READ_REQUEST,
    handler,
)
from signed_qa import (
    HERE,
    OLD_SOURCE,
    PREDECESSOR,
    SOURCE,
    TAG,
    clean_json,
    cmd,
    digest,
    ensure,
    guest_root,
    launch,
    mounted,
    pids,
    snapshot,
    verify_assets,
)

TITLE = "Signed QA Source"
WORLD_FOLLOWUP_TITLE = "Signed QA World Follow-up"


def terminate_on_signal(_number, _frame):
    raise KeyboardInterrupt


@contextmanager
def fixture(evidence, source_locator):
    with ThreadingHTTPServer(
        ("127.0.0.1", 0), handler(evidence, source_locator)
    ) as server:
        worker = Thread(target=server.serve_forever, daemon=True)
        worker.start()
        try:
            yield f"http://127.0.0.1:{server.server_port}/v1"
        finally:
            server.shutdown()
            worker.join(timeout=5)


def closed_profile_tree(root):
    ensure(root.is_dir() and root == root.resolve(strict=True), "Invalid guest profile root.")
    files, directories = {}, {}
    for item in (root, *root.rglob("*")):
        relative = item.relative_to(root).as_posix()
        ensure(not item.is_symlink(), f"Guest profile has a redirected path: {relative}")
        info = item.stat()
        if item.is_dir():
            directories[relative] = (info.st_dev, info.st_ino, info.st_birthtime)
        else:
            ensure(item.is_file(), f"Guest profile has a non-file entry: {relative}")
            files[relative] = digest(item)
    return files, directories


def restore_closed_profile(profile, saved, expected_files, expected_directories):
    ensure(not pids(), "Guest profile must be closed before baseline restoration.")
    current_files, current_directories = closed_profile_tree(profile)
    ensure(
        all(current_directories.get(name) == identity for name, identity in expected_directories.items()),
        "A bound workspace directory changed identity during the predecessor trial.",
    )
    ensure(closed_profile_tree(saved)[0] == expected_files, "The closed copy changed.")
    for name in current_files.keys() - expected_files.keys():
        (profile / name).unlink()
    for name in sorted(current_directories.keys() - expected_directories.keys(),
                       key=lambda value: len(Path(value).parts), reverse=True):
        (profile / name).rmdir()
    shutil.copytree(saved, profile, dirs_exist_ok=True)
    ensure(
        closed_profile_tree(profile) == (expected_files, expected_directories),
        "Baseline file bytes or bound workspace directory identities differ.",
    )


class SignedRun:
    def __init__(self, args):
        self.root, self.user_home = guest_root(args.root)
        self.source = args.source.resolve(strict=True)
        self.assets = args.assets.resolve(strict=True)
        self.candidate_set = args.candidate_set
        self.app = self.root / "install/Loupist.app"
        self.executable = self.app / "Contents/MacOS/loupist"
        self.evidence = self.root / "evidence"
        self.evidence.mkdir()
        self.driver = self.root / "signed-qa-ax"
        self.marker = "QA-SOURCE-" + secrets.token_hex(8).upper()
        self.locator = None
        self.environment = {
            k: v for k, v in os.environ.items() if k not in ("GH_TOKEN", "GITHUB_TOKEN")
        }
        self.environment["LOUPIST_SIGNED_QA_ROOT"] = str(self.root)
        ensure(
            not (self.user_home / ".loupist").exists() and not pids(),
            "Guest app profile is not fresh.",
        )
        ensure(
            cmd(
                "git", "-C", self.source, "rev-parse", "HEAD", capture=True
            ).stdout.strip()
            == SOURCE,
            "Expected the exact signed source checkout for verification.",
        )
        cmd("xcrun", "swiftc", HERE / "signed-qa-ax.swift", "-o", self.driver)
        self.pid = None

    def local_receipt(self, name, body):
        clean_json(self.evidence / (name + ".json"), body)

    def ax(self, *args, check=True, capture=True):
        ensure(self.pid is not None, "The signed app process is not ready.")
        return cmd(
            self.driver,
            self.pid,
            self.executable,
            *args,
            env=self.environment,
            check=check,
            capture=capture,
        )

    def await_visible(self, label, seconds=50):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            result = self.ax("visible", "*", label, check=False)
            if result.returncode == 0:
                return
            ensure(result.returncode == 1, result.stderr.strip())
            time.sleep(0.45)
        raise RuntimeError(f"Timed out waiting for visible signed-app text: {label!r}")

    def press(self, label, *, role="*", contains=False, seconds=25):
        mode = "press-containing" if contains else "press"
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            result = self.ax(mode, role, label, check=False)
            if result.returncode == 0:
                return
            ensure(result.returncode == 1, result.stderr.strip())
            time.sleep(0.4)
        raise RuntimeError(
            f"The signed GUI did not expose a unique enabled action: {role} {label!r}"
        )

    def fill(self, label, value, role="AXTextField"):
        result = self.ax("fill", role, label, value, check=False)
        ensure(result.returncode == 0, result.stderr.strip())

    def observe(self, name):
        result = self.ax("tree", check=False)
        (self.evidence / (name + "-ax.txt")).write_text(
            result.stdout or result.stderr, encoding="utf-8"
        )

    def launch(self):
        self.pid = launch(self.app)

    def install(self, assets, tag, commit):
        seal = self.candidate_set if tag == TAG else None
        data = verify_assets(self.source, assets, tag, commit, seal, attest=True)
        data["app"] = mounted(self.source, assets, self.root, tag, self.app)
        cmd(self.executable, "--check-bundled-helpers", env=self.environment)
        self.launch()
        self.await_visible("Watch. Remember. Explain.")
        self.local_receipt("installed", data)
        self.observe("initial-window")

    def quit(self):
        if self.pid is None:
            return
        old = self.pid
        if old in pids():
            self.ax("quit")
        for _ in range(40):
            if old not in pids():
                self.pid = None
                return
            time.sleep(0.4)
        raise RuntimeError("The ordinary signed app quit did not complete.")

    def send(self, message, answer):
        self.fill("Message Loupist", message, role="AXTextArea")
        self.press("Send", role="AXButton")
        self.await_visible(answer, seconds=120)

    def await_reopened_research(self):
        # The sidebar renders New research before the workspace has hydrated.
        self.await_visible(READ_REQUEST, seconds=150)

    def open_world(self):
        # Queued work can replace the World sidebar button's accessible name.
        labels = ("World", "Choose another AI model", "World · waiting for a model")
        deadline = time.monotonic() + 25
        while time.monotonic() < deadline:
            for label in labels:
                result = self.ax("press", "AXButton", label, check=False)
                if result.returncode == 0:
                    self.await_visible("Add source")
                    return
                ensure(result.returncode == 1, result.stderr.strip())
            time.sleep(0.4)
        raise RuntimeError("The signed GUI did not expose an enabled World sidebar button.")

    def prepare_world_queue(self):
        # A saved, disconnected World model lets the signed app enqueue its
        # own Source episodes without using an external account or model.
        self.quit()
        ensure(not pids(), "A Loupist process still owns the fixture database.")
        defaults = json.loads(
            (self.source / "apps/loupist/world-model-defaults.json").read_text()
        )
        model = next(row["models"][0] for row in defaults if row["provider"] == "openai")
        uri = self.library_database().as_uri() + "?mode=rw"
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as db, db:
            rows = db.execute(
                "SELECT id, data_json FROM app_settings WHERE id IN "
                "(SELECT 'world_processing:' || id FROM loupist_profiles)"
            ).fetchall()
            ensure(len(rows) == 1, "Expected one signed fixture World settings row.")
            key, payload = rows[0]
            settings = json.loads(payload)
            settings.update(
                enrichmentEnabled=True,
                saveLearning=True,
                paused=False,
                worldModelChoice="chosen",
                helperProvider="openai",
                helperModel=model["id"],
                helperModelProfileId="openai/" + model["id"],
                thinkingLevel=model["thinking_level"],
                runOptions={},
            )
            db.execute(
                "UPDATE app_settings SET data_json = ? WHERE id = ?",
                (json.dumps(settings), key),
            )
        self.launch()
        self.await_visible("New research")

    def save_source(self, title, text):
        self.open_world()
        self.press("Add source", role="AXButton")
        self.await_visible("Source title")
        self.fill("Source title", title)
        self.fill("Source text", text, "AXTextArea")
        self.press("Save source", role="AXButton")
        self.await_visible(title)

    def seed_and_read(self, endpoint, *, queue_world=False):
        self.press("I understand", role="AXCheckBox")
        self.press("Get started")
        self.ax("click-disclosure", "AXDisclosureTriangle", "Other ways to connect")
        self.await_visible("Custom endpoint")
        self.observe("provider-disclosure-open")
        self.press("Custom endpoint")
        self.await_visible("Server address")
        self.fill("Name", "Signed acceptance fixture")
        self.fill("Server address", endpoint)
        self.press("Test connection")
        self.await_visible(MODEL)
        self.press("Add", role="AXButton")
        self.await_visible("Create your first Loupist")
        self.press("Watchlist research", contains=True)
        self.press("Continue", role="AXButton")
        self.await_visible("Name your Loupist")
        self.fill("Name", "Signed QA Loupist")
        self.press("Create Loupist")
        self.await_visible("Message Loupist")
        self.observe("after-onboarding")
        self.press("Settings", role="AXButton")
        self.press("Chat defaults")
        self.press("15 min", contains=True)
        self.press("Back", role="AXButton")
        self.press("New research", role="AXButton")
        self.await_visible("Message Loupist")
        self.send(FIRST_REQUEST + " Verify a native signed Chat turn.", FIRST_ANSWER)
        if queue_world:
            self.prepare_world_queue()
        self.save_source(
            TITLE, "Disposable signed-arm64 fixture. The exact source marker is " + self.marker
        )
        self.record_source_save()
        self.press("New research", role="AXButton")
        self.await_visible("Message Loupist")
        self.send(
            DISCOVERY_REQUEST + f" Search Memory for the retained Source {TITLE}.",
            DISCOVERY_RESULT,
        )
        self.observe("retained-source-discovery")
        self.press("New research", role="AXButton")
        self.await_visible("Message Loupist")
        self.send(
            READ_REQUEST
            + f" Read this retained Source by title: {TITLE}. Return its exact marker.",
            self.marker,
        )
        self.observe("retained-memory-answer")
        if queue_world:
            self.save_source(
                WORLD_FOLLOWUP_TITLE,
                "Disposable World queue fixture. Example Robotics opened its first laboratory.",
            )
            self.observe("predecessor-populated-world")

    def library_database(self):
        workspace = self.user_home / ".loupist" / "loupists"
        ensure(workspace == workspace.resolve(strict=True), "The guest workspace is redirected.")
        libraries = list(workspace.glob("**/.loupist/loupist.sqlite3"))
        ensure(
            len(libraries) == 1 and libraries[0] == libraries[0].resolve(strict=True),
            "No unique managed folder database in the guest workspace.",
        )
        return libraries[0].resolve(strict=True)

    def record_source_save(self):
        uri = self.library_database().as_uri() + "?mode=ro"
        with closing(sqlite3.connect(uri, uri=True, timeout=5)) as db:
            rows = db.execute(
                "SELECT s.record_id,p.span_id,p.selected_digest FROM knowledge_sources s "
                "JOIN knowledge_source_spans p ON p.record_id=s.record_id WHERE s.title=?",
                (TITLE,),
            ).fetchall()
        ensure(
            len(rows) == 1, "No unique persisted span for the UI-saved retained Source."
        )
        record_id, span_id, selected_digest = rows[0]
        self.locator = (record_id, span_id)
        self.local_receipt(
            "source-save",
            {
                "title": TITLE,
                "record_id": record_id,
                "span_id": span_id,
                "selected_digest": selected_digest,
            },
        )

    def state(self, filename):
        profile = self.user_home / ".loupist"
        state = snapshot(
            self.user_home,
            profile / "loupists",
            FIRST_ANSWER,
            self.marker,
            self.locator,
        )
        self.local_receipt(filename, state)
        library = state["library"]
        first = library["saved_chat"][FIRST_ANSWER]
        second = library["saved_chat"][self.marker]
        ensure(
            library["assistant_answer_counts"][FIRST_ANSWER] == 1 and len(first) == 1,
            "The native app did not save exactly one completed first assistant answer.",
        )
        ensure(
            library["assistant_answer_counts"][self.marker] == 1 and len(second) == 1,
            "The marker was not saved in exactly one completed assistant answer.",
        )
        ensure(
            library["source_ids"] == [self.locator[0]] and first[0] != second[0],
            "The saved marker was not recovered in a separate Research session.",
        )
        reads = library["exact_source_reads"]
        deliveries = [
            row["tool_delivery"]
            for line in (self.evidence / "synthetic-provider.jsonl")
            .read_text()
            .splitlines()
            if (row := json.loads(line))["stage"] == "retained-read"
        ]
        ensure(
            len(reads) == len(deliveries) == 1
            and reads[0]["sessionId"] == second[0]
            and all(reads[0][key] == value for key, value in deliveries[0].items()),
            "The completed marker reply lacks the host reference for its exact Source read.",
        )
        return state

    @staticmethod
    def preserve(before, after, versions):
        ensure(
            before["deep_research_minutes"] == after["deep_research_minutes"] == 15,
            "The persisted nondefault Chat preference changed.",
        )
        for key, schema in versions.items():
            ensure(after[key]["schema"] == schema, f"Wrong migrated schema for {key}.")
            for field in (
                "profiles",
                "source_ids",
                "saved_chat",
                "exact_source_reads",
                "world_source_jobs",
                "backups",
            ):
                ensure(
                    before[key][field] == after[key][field],
                    f"Restart changed {key} {field}.",
                )

    def migrate_from_signed_dmg(self, before, receipt="signed-dmg-migration"):
        self.quit()
        self.app = self.root / "candidate-install/Loupist.app"
        self.executable = self.app / "Contents/MacOS/loupist"
        verified = verify_assets(
            self.source, self.assets, TAG, SOURCE, self.candidate_set, attest=True
        )
        verified["app"] = mounted(self.source, self.assets, self.root, TAG, self.app)
        self.local_receipt(receipt, verified)
        self.launch()
        self.await_reopened_research()
        self.open_world()
        self.observe("candidate-populated-world")
        after = self.state("after-dmg-migration")
        self.preserve(before, after, {"catalog": [15, 17], "library": [15, 17]})
        return after


    def compare_queued_world(self, before):
        self.quit()
        ensure(not pids(), "The predecessor still owns the guest profile.")
        profile = self.user_home / ".loupist"
        saved = self.root / "closed-predecessor-profile"
        baseline_files, baseline_directories = closed_profile_tree(profile)
        shutil.copytree(profile, saved)
        copied_files, copied_directories = closed_profile_tree(saved)
        ensure(
            copied_files == baseline_files and copied_directories.keys() == baseline_directories.keys(),
            "The closed fixture copy is incomplete.",
        )
        self.local_receipt("diagnostic-closed-baseline", {
            "file_count": len(baseline_files),
            "directory_count": len(baseline_directories),
            "file_manifest_sha256": hashlib.sha256(
                json.dumps(baseline_files, sort_keys=True).encode()
            ).hexdigest(),
            "workspace_binding_directory_ids_preserved": True,
        })
        versions = {"catalog": [15, 17], "library": [15, 17]}
        predecessor = {"tag": PREDECESSOR, "ready": False}
        try:
            self.launch()
            self.await_reopened_research()
            self.open_world()
            self.observe("diagnostic-predecessor-reopen")
            self.preserve(before, self.state("diagnostic-predecessor-reopen"), versions)
            predecessor["ready"] = True
        except (RuntimeError, subprocess.CalledProcessError) as error:
            predecessor["error"] = str(error)
            if self.pid is not None:
                self.observe("diagnostic-predecessor-stall")
                cmd("/usr/bin/sample", self.pid, 2, 10, "-file",
                    self.evidence / "diagnostic-predecessor-process-sample.txt",
                    check=False, capture=True)
        finally:
            self.local_receipt("diagnostic-predecessor-verdict", predecessor)
            self.quit()

        restore_closed_profile(profile, saved, baseline_files, baseline_directories)
        self.preserve(before, self.state("diagnostic-restored-baseline"), versions)
        candidate = self.migrate_from_signed_dmg(before, receipt="diagnostic-candidate-install")
        self.quit()
        self.launch()
        self.await_reopened_research()
        self.open_world()
        self.observe("diagnostic-candidate-after-restart")
        after = self.state("diagnostic-candidate-after-restart")
        self.preserve(candidate, after, versions)
        self.preserve(before, after, versions)
        self.local_receipt("diagnostic-verdict", {
            "source_commit": SOURCE,
            "candidate_set_sha256": self.candidate_set,
            "predecessor_ready": predecessor["ready"],
            "candidate_ready": True,
            "candidate_restart_preserved_exact_chat_source_and_world_queue": True,
            "verified_closed_baseline_restored": True,
            "qualification_result": "diagnostic-only",
        })


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mode", choices=("clean", "migration", "queued-world-diagnostic"), required=True
    )
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--candidate-set", required=True)
    parser.add_argument("--predecessor-assets", type=Path)
    args = parser.parse_args()
    signal.signal(signal.SIGTERM, terminate_on_signal)
    runner = SignedRun(args)
    provider_log = runner.evidence / "synthetic-provider.jsonl"
    completed = False
    discovery = False
    try:
        with fixture(provider_log, lambda: runner.locator) as endpoint:
            if args.mode == "clean":
                runner.install(runner.assets, TAG, SOURCE)
            else:
                ensure(
                    args.predecessor_assets is not None,
                    "Supply the verified v0.1.12 predecessor.",
                )
                runner.install(
                    args.predecessor_assets.resolve(strict=True),
                    PREDECESSOR,
                    OLD_SOURCE,
                )
            migration = args.mode == "migration"
            diagnostic = args.mode == "queued-world-diagnostic"
            runner.seed_and_read(endpoint, queue_world=migration or diagnostic)
            before = runner.state("before-restart")
            expected = {"catalog": [15, 17], "library": [15, 17]}
            runner.preserve(before, before, expected)
            if migration or diagnostic:
                jobs = before["library"]["world_source_jobs"]
                ensure(
                    {job["source_title"] for job in jobs} == {TITLE, WORLD_FOLLOWUP_TITLE}
                    and len({job["world_record_id"] for job in jobs}) == 1
                    and all(
                        job["status"] == "queued"
                        and job["world_owner"] == job["loupist_id"]
                        and job["world_head"] is not None
                        and job["source_revision_id"]
                        and job["span_id"]
                        for job in jobs
                    ),
                    "The signed predecessor did not create two Source episodes in one pending World.",
                )
                if diagnostic:
                    observed = [json.loads(line)["stage"] for line in provider_log.read_text().splitlines()]
                    ensure(observed.count("discovery-matched") == 1, "The seeded Source was not discovered.")
                    runner.compare_queued_world(before)
                    return
                runner.quit()
                runner.launch()
                runner.await_reopened_research()
                runner.open_world()
                reopened = runner.state("predecessor-world-after-reopen")
                runner.preserve(before, reopened, expected)
                before = runner.migrate_from_signed_dmg(reopened)
            runner.quit()
            runner.launch()
            runner.await_reopened_research()
            if migration:
                runner.open_world()
            after = runner.state("after-ordinary-restart")
            runner.preserve(before, after, expected)
            observed = [
                json.loads(line)["stage"]
                for line in provider_log.read_text().splitlines()
            ]
            ensure(
                all(
                    observed.count(stage) == 1
                    for stage in (
                        "first",
                        "discovery-request",
                        "tool-request",
                        "retained-read",
                    )
                ),
                "The model fixture did not observe one first turn and one successful native tool round.",
            )
            discovery = observed.count("discovery-matched") == 1
            ensure(
                discovery or observed.count("discovery-unmatched") == 1,
                "No unique retained Source discovery result was observed.",
            )
            completed = True
    finally:
        primary = sys.exc_info()[1]
        if runner.pid is not None and primary is not None:
            try:
                runner.observe("failure-window")
                cmd(
                    "/usr/bin/sample",
                    runner.pid,
                    2,
                    10,
                    "-file",
                    runner.evidence / "failure-process-sample.txt",
                    check=False,
                    capture=True,
                )
            except (RuntimeError, subprocess.CalledProcessError) as diagnostic:
                primary.add_note(f"Could not save owned AX tree: {diagnostic}")
        try:
            runner.quit()
        except (RuntimeError, subprocess.CalledProcessError) as cleanup:
            if primary is None:
                raise
            primary.add_note(f"The guest app cleanup also failed: {cleanup}")
    if completed:
        runner.local_receipt(
            "verdict",
            {
                "mode": args.mode,
                "candidate_set_sha256": args.candidate_set,
                "source_commit": SOURCE,
                "provider": "loopback scripted OpenAI Chat Completions, no credentials or live model",
                "completed_native_chat": True,
                "exact_retained_read": True,
                "source_discovery_matched": discovery,
                "restart_verified": True,
                "signed_dmg_migration": migration,
                "populated_world_queue_preserved": migration,
                "native_predecessor_update": False,
            },
        )
        ensure(
            discovery,
            "Exact retained read and restart passed, but Source discovery missed the saved record.",
        )


if __name__ == "__main__":
    main()

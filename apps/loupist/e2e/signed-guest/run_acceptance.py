#!/usr/bin/env python3
"""Drive the unchanged signed app and verify synthetic acceptance in a fresh hosted VM."""

import argparse
from contextlib import contextmanager
from http.server import ThreadingHTTPServer
import json
import os
from pathlib import Path
import secrets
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
    desktop_identity,
    digest,
    ensure,
    guest_root,
    launch,
    mounted,
    pids,
    snapshot,
    verify_assets,
    wait_active,
)

TITLE = "Signed QA Source"
PUBLIC_FEED = (
    "https://github.com/loupistai/loupist/releases/latest/download/latest.json"
)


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

    def seed_and_read(self, endpoint):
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
        self.press("World", role="AXButton")
        self.press("Add source", role="AXButton")
        self.await_visible("Source title")
        self.fill("Source title", TITLE)
        self.fill(
            "Source text",
            "Disposable signed-arm64 fixture. The exact source marker is "
            + self.marker,
            "AXTextArea",
        )
        self.press("Save source", role="AXButton")
        self.await_visible(TITLE)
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

    def record_source_save(self):
        profile = (self.user_home / ".loupist" / "loupists").resolve(strict=True)
        libraries = list(profile.glob("**/.loupist/loupist.sqlite3"))
        ensure(
            len(libraries) == 1 and libraries[0].resolve().is_relative_to(profile),
            "No unique managed folder database for the saved Source.",
        )
        with sqlite3.connect(
            libraries[0].resolve().as_uri() + "?mode=ro", uri=True, timeout=5
        ) as db:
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
            ):
                ensure(
                    before[key][field] == after[key][field],
                    f"Restart changed {key} {field}.",
                )

    def migrate_from_signed_dmg(self, before):
        self.quit()
        self.app = self.root / "candidate-install/Loupist.app"
        self.executable = self.app / "Contents/MacOS/loupist"
        verified = verify_assets(
            self.source, self.assets, TAG, SOURCE, self.candidate_set, attest=True
        )
        verified["app"] = mounted(self.source, self.assets, self.root, TAG, self.app)
        self.local_receipt("signed-dmg-migration", verified)
        self.launch()
        self.await_visible("New research")
        return self.upgraded_state(before, "after-dmg-migration")

    def update_from_public_feed(self, before):
        verified = verify_assets(
            self.source, self.assets, TAG, SOURCE, self.candidate_set, attest=True
        )
        verified["app"] = mounted(self.source, self.assets, self.root, TAG)
        self.local_receipt("expected-public-candidate", verified)
        public_feed = self.evidence / "public-latest.json"
        cmd(
            "/usr/bin/curl",
            "--fail",
            "--silent",
            "--show-error",
            "--location",
            "--max-time",
            "60",
            "--proto",
            "=https",
            "--proto-redir",
            "=https",
            PUBLIC_FEED,
            "-o",
            public_feed,
        )
        feed_digest = digest(public_feed)
        ensure(
            feed_digest == digest(self.assets / "latest.json"),
            "The canonical public update feed differs from the sealed candidate.",
        )

        offer = self.ax(
            "visible", "AXStaticText", f"Loupist {TAG[1:]} available", check=False
        )
        ensure(offer.returncode in (0, 1), offer.stderr.strip())
        if offer.returncode == 1:
            self.press("Settings", role="AXButton")
            self.press("Updates", role="AXButton", contains=True)
            self.press("Check for updates", role="AXButton")
            self.await_visible(f"Loupist {TAG[1:]} is available", seconds=75)
        self.observe("public-update-offer")
        self.press("Install and restart", role="AXButton")
        transition = f"{PREDECESSOR[1:]} → {TAG[1:]}"
        self.await_visible(transition, seconds=15)
        self.observe("native-update-sheet")
        old_pid = self.pid
        self.ax("confirm-update", "*", transition)
        self.local_receipt(
            "public-update-confirmed",
            {
                "from": PREDECESSOR,
                "to": TAG,
                "feed": PUBLIC_FEED,
                "feed_sha256": feed_digest,
                "predecessor_pid": old_pid,
            },
        )
        self.pid = wait_active(self.app, old_pid=old_pid, timeout=360)
        app = desktop_identity(self.app, TAG[1:], verified["app"]["cdhash"])
        ensure(
            app == verified["app"],
            "The restarted app differs from the public signed candidate.",
        )
        self.local_receipt("public-update-installed", {"pid": self.pid, "app": app})
        self.await_visible("New research")
        self.observe("after-native-update")
        return self.upgraded_state(before, "after-native-update")

    def upgraded_state(self, before, filename):
        after = self.state(filename)
        self.preserve(before, after, {"catalog": [15, 17], "library": [15, 17]})
        for key in ("catalog", "library"):
            ensure(
                set(after[key]["backups"]) - set(before[key]["backups"]),
                f"No new upgrade backup for {key}.",
            )
        return after


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mode", choices=("clean", "migration", "public-update"), required=True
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
                    "Supply the verified v0.1.11 predecessor.",
                )
                runner.install(
                    args.predecessor_assets.resolve(strict=True),
                    PREDECESSOR,
                    OLD_SOURCE,
                )
            runner.seed_and_read(endpoint)
            before = runner.state("before-restart")
            expected = [15, 17] if args.mode == "clean" else [14, 14]
            runner.preserve(before, before, {"catalog": expected, "library": expected})
            if args.mode == "migration":
                before = runner.migrate_from_signed_dmg(before)
            if args.mode == "public-update":
                before = runner.update_from_public_feed(before)
            runner.quit()
            runner.launch()
            # Wait for the actual desktop renderer before checking persisted receipts.
            runner.await_visible("New research")
            after = runner.state("after-ordinary-restart")
            runner.preserve(before, after, {"catalog": [15, 17], "library": [15, 17]})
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
                "signed_dmg_migration": args.mode == "migration",
                "native_predecessor_update": args.mode == "public-update",
            },
        )
        ensure(
            discovery,
            "Exact retained read and restart passed, but Source discovery missed the saved record.",
        )


if __name__ == "__main__":
    main()

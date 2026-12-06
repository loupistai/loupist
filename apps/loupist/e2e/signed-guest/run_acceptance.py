#!/usr/bin/env python3
"""Drive the unchanged signed app and verify synthetic acceptance in a fresh hosted VM."""

import argparse
from contextlib import closing, contextmanager, nullcontext
from http.server import ThreadingHTTPServer
from ipaddress import ip_address
import json
import os
from pathlib import Path
import re
import secrets
import signal
import socket
import sqlite3
import subprocess
import sys
import time
from threading import Thread

from fixture_feed import FixtureDiagnostics, candidate_feed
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
    PREDECESSOR_BUILD,
    PREDECESSOR_PRODUCER,
    PREDECESSOR_SET,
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

from staged_archive import verify_staged_archive, replace_closed_app

TITLE = "Signed QA Source"
WORLD_FOLLOWUP_TITLE = "Signed QA World Follow-up"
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
        self.source_commit = args.source_commit
        self.candidate_build = args.candidate_build
        self.producer_run = args.producer_run
        self.predecessor_source = (
            args.predecessor_source.resolve(strict=True) if args.predecessor_source else None
        )
        self.feed_kind = {
            "fixture-update": "guest-loopback-fixture",
            "public-update": "production-public",
        }.get(args.mode)
        self.app = self.root / "install/Loupist.app"
        self.executable = self.app / "Contents/MacOS/loupist"
        self.evidence = self.root / "evidence"
        self.evidence.mkdir()
        self.timing = {
            "mode": "notarized-developer-id-release",
            "acceptance_mode": args.mode,
            "source": self.source_commit,
            "bundle_build": self.candidate_build,
            "runner": {
                "environment": os.environ.get("RUNNER_ENVIRONMENT"),
                "os": os.environ.get("RUNNER_OS"),
                "arch": os.environ.get("RUNNER_ARCH"),
                "display_summary": cmd("/usr/sbin/system_profiler", "SPDisplaysDataType",
                                       capture=True, check=False).stdout.splitlines(),
                "macos_version": cmd("/usr/bin/sw_vers", "-productVersion", capture=True).stdout.strip(),
            },
            "launches": [],
            "renderer_startup": {
                "status": "unavailable",
                "development_ms": 9876,
                "reason": "The signed app exposes no development WebDriver paint marks.",
            },
            "world_1000_frame_p95": {
                "status": "unavailable",
                "development_ms": 42,
                "reason": "The signed app has no development map-1000 preview or frame probe.",
            },
        }
        self.current_launch = None
        self.local_receipt("timing", self.timing)
        self.driver = self.root / "signed-qa-ax"
        self.marker = "QA-SOURCE-" + secrets.token_hex(8).upper()
        self.locator = None
        self.environment = {
            k: v for k, v in os.environ.items() if k not in ("GH_TOKEN", "GITHUB_TOKEN")
        }
        self.environment["LOUPIST_SIGNED_QA_ROOT"] = str(self.root)
        self.fixture_trace = None
        if args.mode == "fixture-update":
            self.fixture_trace = FixtureDiagnostics(self.evidence / "fixture-stages.jsonl", self.environment)
        ensure(
            not (self.user_home / ".loupist").exists() and not pids(),
            "Guest app profile is not fresh.",
        )
        self.check_source(self.source, self.source_commit)
        if self.predecessor_source:
            self.check_source(self.predecessor_source, OLD_SOURCE)
        cmd("xcrun", "swiftc", HERE / "signed-qa-ax.swift", "-o", self.driver)
        self.pid = None

    @staticmethod
    def check_source(source, expected):
        actual = cmd("git", "-C", source, "rev-parse", "HEAD", capture=True).stdout.strip()
        ensure(actual == expected, "Expected the exact signed source checkout for verification.")

    def local_receipt(self, name, body):
        clean_json(self.evidence / (name + ".json"), body)

    def ax(self, *args, check=True, capture=True):
        ensure(self.pid is not None, "The signed app process is not ready.")
        arguments = (self.driver, self.pid, self.executable, *args)
        if self.fixture_trace and args[0] in ("tree", "quit"):
            return self.fixture_trace.run(
                f"AX {args[0]}", *arguments, check=check, capture=capture,
            )
        return cmd(*arguments, env=self.environment, check=check, capture=capture)

    def await_visible(self, label, seconds=50):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            probe_started = time.monotonic()
            result = self.ax("visible", "*", label, check=False)
            probe_ms = (time.monotonic() - probe_started) * 1000
            if self.current_launch is not None:
                self.current_launch["ax_probe_count"] += 1
                self.current_launch["ax_probe_total_ms"] += probe_ms
            if result.returncode == 0:
                if self.current_launch is not None:
                    self.current_launch["ready_observation"] = label
                    self.current_launch["native_ready_observed_ms"] = (
                        time.monotonic() - self.launch_started
                    ) * 1000
                    self.local_receipt("timing", self.timing)
                    self.current_launch = None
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

    def begin_launch_timing(self, kind):
        self.launch_started = time.monotonic()
        self.current_launch = {
            "kind": kind,
            "ax_probe_count": 0,
            "ax_probe_total_ms": 0,
        }
        self.timing["launches"].append(self.current_launch)

    def record_process_identity(self):
        self.current_launch["process_identity_observed_ms"] = (
            time.monotonic() - self.launch_started
        ) * 1000
        self.local_receipt("timing", self.timing)

    def launch(self):
        self.begin_launch_timing("LaunchServices and process lookup")
        self.pid = launch(self.app, env=self.environment)
        self.record_process_identity()

    def verified_release(self, assets, tag):
        if tag == TAG:
            source, commit, seal = self.source, self.source_commit, self.candidate_set
            build, producer = self.candidate_build, self.producer_run
        else:
            ensure(tag == PREDECESSOR and self.predecessor_source is not None,
                   "Expected the pinned public predecessor and its tagged verifier.")
            source, commit, seal = self.predecessor_source, OLD_SOURCE, PREDECESSOR_SET
            build, producer = PREDECESSOR_BUILD, PREDECESSOR_PRODUCER
        verified = verify_assets(source, assets, tag, commit, seal, attest=True)
        ensure(verified["bundle_version"] == build and verified["producer_run_id"] == producer,
               "Release metadata build or producer differs from the pinned release.")
        return source, verified

    def install(self, assets, tag):
        source, data = self.verified_release(assets, tag)
        self.installed_source = source
        data["app"] = mounted(source, assets, self.root, tag, self.app)
        ensure(data["app"]["bundle_version"] == data["bundle_version"],
               "Mounted build differs from the pinned release.")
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
            (self.installed_source / "apps/loupist/world-model-defaults.json").read_text()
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
            ensure(after[key]["schema"] == schema, f"Unexpected persisted schema for {key}.")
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

    def inspect_data_connections(self):
        self.press("Settings", role="AXButton")
        self.press("Data connections")
        self.await_visible("Available connections")
        self.await_visible("Search connections")
        self.observe("keyless-data-connections")
        self.press("Back", role="AXButton")

    def stage_application_migration(self, before):
        source, verified = self.verified_release(self.assets, TAG)
        archive, archive_receipt = verify_staged_archive(
            source, self.assets, self.source_commit, self.producer_run, self.environment,
        )
        self.local_receipt("staged-archive-signature", archive_receipt)
        verified["app"] = mounted(source, self.assets, self.root, TAG)
        ensure(verified["app"]["bundle_version"] == self.candidate_build,
               "Mounted app differs from the pinned staged build.")
        self.local_receipt("expected-candidate", verified)
        predecessor_pid = self.pid
        self.quit()
        closed = self.state("before-staged-replacement")
        expected = {"catalog": [15, 17], "library": [15, 17]}
        self.preserve(before, closed, expected)
        replace_closed_app(self.root, self.app, archive, verified["app"], self.evidence)
        cmd(self.executable, "--check-bundled-helpers", env=self.environment)
        self.launch()
        ensure(self.pid != predecessor_pid, "The predecessor process is still active.")
        self.await_reopened_research()
        self.open_world()
        self.observe("after-staged-install")
        after = self.state("after-staged-install")
        self.preserve(closed, after, expected)
        return after

    def update_from_feed(self, before):
        source, verified = self.verified_release(self.assets, TAG)
        verified["app"] = mounted(source, self.assets, self.root, TAG)
        ensure(verified["app"]["bundle_version"] == self.candidate_build,
               "Mounted updater reference differs from the pinned build.")
        self.local_receipt("expected-candidate", verified)
        trace = self.fixture_trace
        if trace is None:
            return self.install_from_feed(before, verified)
        with trace.stage("fixture route and native update"):
            with candidate_feed(self.root, source, self.assets, trace):
                with trace.stage("native updater using verified fixture"):
                    return self.install_from_feed(before, verified)

    def install_from_feed(self, before, verified):
        expected_loopback = self.feed_kind == "guest-loopback-fixture"
        trace = self.fixture_trace
        if trace is None:
            addresses = {ip_address(row[4][0]) for row in
                         socket.getaddrinfo("github.com", 443, type=socket.SOCK_STREAM)}
        else:
            # A child allows a hard timeout around the same system resolver.
            probe = trace.run(
                "fixture DNS lookup", sys.executable, "-c",
                "import socket; "
                "print(*(row[4][0] for row in socket.getaddrinfo("
                "'github.com', 443, type=socket.SOCK_STREAM)), sep=chr(10))",
                timeout=12, capture=True,
            )
            addresses = {ip_address(address) for address in probe.stdout.splitlines()}
            trace.mark("fixture DNS lookup", "result", address_count=len(addresses),
                       all_loopback=bool(addresses) and all(address.is_loopback for address in addresses))
        ensure(addresses and all(address.is_loopback == expected_loopback for address in addresses),
               "The guest DNS does not match the declared fixture or public feed.")
        feed = self.evidence / "checked-latest.json"
        feed_request = (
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
            "--noproxy",
            "*",
            "--write-out",
            "%{remote_ip}",
            PUBLIC_FEED,
            "-o",
            feed,
        )
        if trace:
            result = trace.run("fixture HTTPS GET", *feed_request, timeout=65, capture=True)
        else:
            result = cmd(*feed_request, capture=True)
        try:
            loopback = ip_address(result.stdout.strip()).is_loopback
        except ValueError as error:
            raise RuntimeError("The checked feed did not report a remote address.") from error
        ensure(loopback == expected_loopback,
               "The canonical URL did not use the declared fixture or public route.")
        feed_digest = digest(feed)
        ensure(
            feed_digest == digest(self.assets / "latest.json"),
            "The canonical update URL returned bytes different from the sealed candidate.",
        )
        self.local_receipt("feed-route", {
            "kind": self.feed_kind,
            "canonical_url": PUBLIC_FEED,
            "loopback": loopback,
            "sha256": feed_digest,
        })
        if trace:
            trace.mark("fixture route", "verified")

        offer = self.ax(
            "visible", "AXStaticText", f"Loupist {TAG[1:]} available", check=False
        )
        ensure(offer.returncode in (0, 1), offer.stderr.strip())
        if offer.returncode == 1:
            self.press("Settings", role="AXButton")
            self.press("Updates", role="AXButton", contains=True)
            self.press("Check for updates", role="AXButton")
            self.await_visible(f"Loupist {TAG[1:]} is available", seconds=75)
        self.observe("native-update-offer")
        if trace:
            trace.mark("native updater offer", "observed")
        self.press("Install and restart", role="AXButton")
        transition = f"{PREDECESSOR[1:]} → {TAG[1:]}"
        self.await_visible(transition, seconds=15)
        self.observe("native-update-sheet")
        old_pid = self.pid
        self.begin_launch_timing("Updater confirmation, transfer and new process lookup")
        confirmation_started = time.monotonic()
        self.ax("confirm-update", "*", transition)
        self.current_launch["native_confirmation_call_ms"] = (
            time.monotonic() - confirmation_started
        ) * 1000
        self.local_receipt(
            "native-update-confirmed",
            {
                "from": PREDECESSOR,
                "to": TAG,
                "feed": PUBLIC_FEED,
                "feed_sha256": feed_digest,
                "feed_kind": self.feed_kind,
                "predecessor_pid": old_pid,
            },
        )
        if trace:
            trace.mark("native updater", "confirmed")
        self.pid = wait_active(self.app, old_pid=old_pid, timeout=360)
        self.record_process_identity()
        self.await_reopened_research()
        app = desktop_identity(self.app, TAG[1:], verified["app"]["cdhash"])
        ensure(
            app == verified["app"],
            "The restarted app differs from the pinned signed candidate.",
        )
        self.local_receipt("native-update-installed", {"pid": self.pid, "app": app})
        if trace:
            trace.mark("native updater signed app identity", "verified")
        self.open_world()
        self.observe("after-native-update")
        after = self.state("after-native-update")
        self.preserve(before, after, {"catalog": [15, 17], "library": [15, 17]})
        return after


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "--mode", choices=("clean", "fixture-update", "staged-migration", "public-update"), required=True
    )
    parser.add_argument("--root", type=Path, required=True)
    parser.add_argument("--source", type=Path, required=True)
    parser.add_argument("--assets", type=Path, required=True)
    parser.add_argument("--candidate-set", required=True)
    parser.add_argument("--source-commit", required=True)
    parser.add_argument("--candidate-build", required=True)
    parser.add_argument("--producer-run", required=True)
    parser.add_argument("--predecessor-assets", type=Path)
    parser.add_argument("--predecessor-source", type=Path)
    args = parser.parse_args()
    if re.fullmatch(r"[a-f0-9]{40}", args.source_commit) is None:
        parser.error("--source-commit must be the exact lowercase SHA-1")
    if re.fullmatch(r"[a-f0-9]{64}", args.candidate_set) is None:
        parser.error("--candidate-set must be the exact SHA256SUMS SHA-256")
    if any(re.fullmatch(r"[1-9][0-9]*", pin) is None for pin in (args.candidate_build, args.producer_run)):
        parser.error("--candidate-build and --producer-run must be positive integers")
    if args.mode != "clean" and (args.predecessor_assets is None or args.predecessor_source is None):
        parser.error("supply both the pinned predecessor assets and its tagged checkout")
    signal.signal(signal.SIGTERM, terminate_on_signal)
    runner = SignedRun(args)
    provider_log = runner.evidence / "synthetic-provider.jsonl"
    completed = False
    discovery = False
    try:
        with fixture(provider_log, lambda: runner.locator) as endpoint:
            if args.mode == "clean":
                runner.install(runner.assets, TAG)
            else:
                runner.install(args.predecessor_assets.resolve(strict=True), PREDECESSOR)
            native_update = runner.feed_kind is not None
            staged_migration = args.mode == "staged-migration"
            queue_world = native_update or staged_migration
            runner.seed_and_read(endpoint, queue_world=queue_world)
            if args.mode == "clean":
                runner.inspect_data_connections()
            before = runner.state("before-restart")
            expected = {"catalog": [15, 17], "library": [15, 17]}
            runner.preserve(before, before, expected)
            if queue_world:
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
                runner.quit()
                runner.launch()
                runner.await_reopened_research()
                runner.open_world()
                reopened = runner.state("predecessor-world-after-reopen")
                runner.preserve(before, reopened, expected)
                if staged_migration:
                    before = runner.stage_application_migration(reopened)
                else:
                    before = runner.update_from_feed(reopened)
            runner.quit()
            runner.launch()
            runner.await_reopened_research()
            if queue_world:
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
        runner.local_receipt("timing", runner.timing)
        if runner.pid is not None and primary is not None:
            try:
                runner.observe("failure-window")
                sample = ("/usr/bin/sample", runner.pid, 2, 10, "-file",
                          runner.evidence / "failure-process-sample.txt")
                if runner.fixture_trace:
                    runner.fixture_trace.run("failure process sample", *sample, check=False, capture=True)
                else:
                    cmd(*sample, check=False, capture=True)
            except (RuntimeError, subprocess.SubprocessError) as diagnostic:
                primary.add_note(f"Could not save owned AX tree: {diagnostic}")
        try:
            runner.quit()
        except (RuntimeError, subprocess.SubprocessError) as cleanup:
            if primary is None:
                raise
            primary.add_note(f"The guest app cleanup also failed: {cleanup}")
    if completed:
        runner.local_receipt(
            "verdict",
            {
                "mode": args.mode,
                "candidate_set_sha256": args.candidate_set,
                "source_commit": runner.source_commit,
                "provider": "loopback scripted OpenAI Chat Completions, no credentials or live model",
                "completed_native_chat": True,
                "keyless_data_connections_visible": args.mode == "clean",
                "exact_retained_read": True,
                "source_discovery_matched": discovery,
                "restart_verified": True,
                "populated_world_queue_preserved": queue_world,
                "native_predecessor_update": native_update,
                "staged_archive_migration": staged_migration,
                "feed_kind": runner.feed_kind,
                "production_public_feed_verified": runner.feed_kind == "production-public",
            },
        )
        ensure(
            discovery,
            "Exact retained read and restart passed, but Source discovery missed the saved record.",
        )


if __name__ == "__main__":
    main()

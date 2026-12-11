#!/usr/bin/env python3
"""Exercise scope selection, real Git diffs and release validation boundaries."""

from __future__ import annotations

import os
import re
import runpy
import subprocess
import sys
import tempfile
import textwrap
import unittest
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parent
SCOPE = runpy.run_path(str(SCRIPTS / "ci_change_scope.py"))
classify = SCOPE["classify"]
git_changed_files = SCOPE["git_changed_files"]
ALL = set(SCOPE["SCOPES"])


def selected(paths, **kwargs):
    return {scope for scope, enabled in classify(paths, **kwargs).items() if enabled}


def condition_matches(expression, values):
    """Exercise workflow comparisons and boolean operators with fixture values."""
    expression = " ".join(expression.splitlines())
    for variable, value in values.items():
        expression = expression.replace(variable, repr(value))
    result = subprocess.run(["bash", "-c", "[[ " + expression + " ]]"])
    if result.returncode not in (0, 1):
        raise ValueError(f"Invalid fixture expression: {expression}")
    return result.returncode == 0


class ChangeScopeTests(unittest.TestCase):
    def test_change_scope_matrix(self) -> None:
        cases = (
            (["README.md", "docs/ci-cd.md", "CHANGELOG.md"], set()),
            (
                [
                    "docs/STYLEGUIDE.md",
                    "docs/styleguide/ux-review-rubric.md",
                    "docs/agents-md-refs/test-antipatterns.md",
                ],
                set(),
            ),
            (["apps/loupist/src/components/map/MapCanvas.tsx"], {"web", "native"}),
            (["apps/loupist/e2e/README.md"], set()),
            (
                [
                    ".cursor/environment.json",
                    ".codex/environments/environment.toml",
                    ".claude/settings.json",
                    "scripts/cloud-setup.sh",
                    "AGENTS.md",
                ],
                set(),
            ),
            (["apps/loupist/src/App.tsx"], {"web", "native"}),
            (["apps/loupist/src/styles.css"], {"web", "native"}),
            (["apps/loupist/vite.config.ts"], {"web", "native"}),
            (["apps/loupist/src/bridge/tauriBridge.ts"], {"web", "rust", "native"}),
            (["apps/loupist/src/bridge/events.ts"], {"web", "rust", "native"}),
            (["apps/loupist/src/bridge/tauriBridge.test.ts"], {"web"}),
            (
                ["apps/loupist/src/app/nativeMenu.json"],
                {"web", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/src/i18n/locales/ko/agent.json"],
                {"web", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/src/i18n/locales/en/onboarding.json"],
                {"web", "rust", "native"},
            ),
            (["apps/loupist/src/i18n/locales/ko/onboarding.json"], {"web", "native"}),
            (["apps/loupist/src/App.test.tsx"], {"web"}),
            (["apps/loupist/src/test/setup.ts"], {"web"}),
            (["apps/loupist/agent/pi-settings.test.mjs"], {"web"}),
            (["apps/loupist/e2e/agent-driver.test.mjs"], {"web"}),
            (["apps/loupist/src-tauri/src/store/tests.rs"], {"rust"}),
            (["apps/loupist/src-tauri/src/commands/tests/tools.rs"], {"rust"}),
            (["apps/loupist/src-tauri/tests/debug_credentials.rs"], {"rust"}),
            (["apps/loupist/src-tauri/src/eval_harness/replay_scenarios.rs"], {"rust"}),
            (["apps/loupist/openbb/tests/test_server.py"], {"python"}),
            (["apps/loupist/scripts/test_ci_change_scope.py"], {"python"}),
            (
                ["apps/loupist/src-tauri/src/lib.rs"],
                {"web", "rust", "native", "packaging"},
            ),
            (
                ["src/knowledge/embed_assets/model.onnx"],
                {"rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/openbb/src/loupist_openbb/server.py"],
                {"python", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/src/contracts/assets.ts"],
                {"web", "rust", "native"},
            ),
            (["apps/loupist/agent/SYSTEM.md"], {"web", "rust", "native", "packaging"}),
            (
                ["apps/loupist/agent/skills/research/SKILL.md"],
                {"web", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/marketplace/catalog.json"],
                {"web", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/evals/agent/suites/replay/opendart-hanbit.json"],
                {"web", "rust"},
            ),
            (["apps/loupist/evals/sharing/fixture/README.md"], {"web", "rust"}),
            (["apps/loupist/e2e/native-smoke.mjs"], {"web", "python", "native"}),
            (
                ["apps/loupist/src-tauri/tauri.conf.json"],
                ALL,
            ),
            (["apps/loupist/src-tauri/tauri.e2e.conf.json"], ALL),
            (
                ["apps/loupist/src-tauri/Cargo.lock"],
                {"python", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/scripts/ci_runtime_cache.py"],
                {"python", "native", "packaging"},
            ),
            (
                ["apps/loupist/scripts/check_agent_resources.py"],
                {"python", "packaging"},
            ),
            (
                ["apps/loupist/scripts/package-macos-release.py"],
                {"python", "packaging"},
            ),
            (
                ["apps/loupist/scripts/python-worker-crate-licenses.json"],
                {"python", "rust", "native", "packaging"},
            ),
            (
                ["apps/loupist/scripts/verify-pi-security.mjs"],
                {"web", "native", "packaging"},
            ),
            (["apps/loupist/THIRD_PARTY_NOTICES.md"], {"python", "packaging"}),
            ([".nvmrc"], ALL),
            (["apps/loupist/package.json"], ALL),
            (["apps/loupist/package-lock.json"], ALL),
            (["apps/loupist/scripts/stage-macos-arm64.sh"], ALL),
            (["apps/loupist/scripts/stage_workspace_tools.py"], ALL),
            ([".github/workflows/ci.yml"], ALL),
            ([".github/workflows/release.yml"], ALL),
            ([".github/workflows/windows-compatibility.yml"], set()),
            ([".github/actions/setup-toolchains/action.yml"], ALL),
            (["apps/loupist/scripts/check_runner.py"], ALL),
            (["new-runtime/unknown.py"], ALL),
            (["apps/loupist/new-config.json"], ALL),
            ([], set()),
        )
        for paths, expected in cases:
            with self.subTest(paths=paths):
                self.assertEqual(selected(paths), expected)

    def test_union_normalization_and_explicit_full(self) -> None:
        self.assertEqual(
            selected(
                [
                    "./apps/loupist/src/App.test.tsx",
                    "apps\\loupist\\openbb\\tests\\test_server.py",
                ]
            ),
            {"web", "python"},
        )
        self.assertEqual(selected(["docs/ci-cd.md"], force_full=True), ALL)

    def test_rename_out_of_native_surface_keeps_deleted_path(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            self._git(repo, "init", "-b", "main")
            source = repo / "apps/loupist/src/retired.ts"
            source.parent.mkdir(parents=True)
            source.write_text("export const retired = true;\n")
            base = self.commit(repo)
            source.rename(repo / "retired.md")
            self.commit(repo)
            for merge_base in (True, False):
                paths = git_changed_files(
                    base, "HEAD", root=repo, merge_base=merge_base
                )
                self.assertIn("apps/loupist/src/retired.ts", paths)
                self.assertEqual(selected(paths), {"web", "native"})

    def test_push_includes_all_commits_not_only_last_commit(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            self._git(repo, "init", "-b", "main")
            (repo / "README.md").write_text("base")
            base = self.commit(repo)
            source = repo / "apps/loupist/src/file with\nnewline.ts"
            source.parent.mkdir(parents=True)
            source.write_text("export const changed = true;")
            self.commit(repo)
            (repo / "README.md").write_text("docs after product edit")
            self.commit(repo)
            paths = git_changed_files(base, "HEAD", root=repo, merge_base=False)
            self.assertIn("apps/loupist/src/file with\nnewline.ts", paths)
            self.assertEqual(selected(paths), {"web", "native"})

    def test_pr_ignores_base_branch_changes_but_direct_diff_does_not(self) -> None:
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            self._git(repo, "init", "-b", "main")
            (repo / "README.md").write_text("base")
            self.commit(repo)
            self._git(repo, "checkout", "-b", "feature")
            (repo / "README.md").write_text("branch docs")
            head = self.commit(repo)
            self._git(repo, "checkout", "main")
            source = repo / "apps/loupist/src-tauri/src/lib.rs"
            source.parent.mkdir(parents=True)
            source.write_text("fn main() {}")
            base = self.commit(repo)
            self.assertEqual(selected(git_changed_files(base, head, root=repo)), set())
            self.assertEqual(
                selected(git_changed_files(base, head, root=repo, merge_base=False)),
                {"web", "rust", "native", "packaging"},
            )

    def test_missing_or_unavailable_history_fails_to_full(self) -> None:
        for base in ("", "0" * 40, "unavailable-commit"):
            with self.subTest(base=base), tempfile.TemporaryDirectory() as directory:
                output = Path(directory) / "outputs"
                result = subprocess.run(
                    [sys.executable, str(SCRIPTS / "ci_change_scope.py")],
                    env={
                        **os.environ,
                        "CI_FORCE_FULL": "0",
                        "CI_BASE_SHA": base,
                        "CI_HEAD_SHA": "HEAD",
                        "GITHUB_OUTPUT": str(output),
                    },
                    capture_output=True,
                    text=True,
                    check=True,
                )
                self.assertIn("running the full CI set", result.stderr)
                self.assertEqual(
                    dict(line.split("=") for line in output.read_text().splitlines()),
                    {scope: "true" for scope in ALL},
                )

    def test_release_cannot_sign_after_only_scoped_ci(self) -> None:
        # Security boundary: every signed build depends on full, same-commit CI,
        # which receives no signing or model-provider secrets from the caller.
        root = SCRIPTS.parents[2]
        release = (root / ".github/workflows/release.yml").read_text()
        job = self.job_block(release, "full-ci")
        self.assertIn("uses: ./.github/workflows/ci.yml", job)
        self.assertIn("full: true", job)
        self.assertIn("if: needs.validate.outputs.repeat_full == 'true'", job)
        self.assertNotIn("secrets:", job)
        build = self.job_block(release, "build-macos")
        self.assertIn("needs: [validate, full-ci]", build)
        gate = textwrap.dedent(
            build.split("    if: >-\n", 1)[1].split("    runs-on:", 1)[0]
        )
        windows = self.job_block(release, "build-windows")
        self.assertIn("needs: [validate, full-ci]", windows)
        self.assertEqual(
            gate,
            textwrap.dedent(
                windows.split("    if: >-\n", 1)[1].split("    uses:", 1)[0]
            ),
        )
        self.assertEqual(
            set(re.findall(r"secrets\.(\w+)", windows)),
            {
                "LOUPIST_UPDATER_PUBLIC_KEY",
                "LOUPIST_TAURI_SIGNING_PRIVATE_KEY",
                "LOUPIST_TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
            },
        )
        for cancelled, validate, repeat, full, dry, main, allowed in (
            (False, "success", "true", "success", "false", "false", True),
            (False, "success", "false", "skipped", "false", "true", True),
            (False, "success", "false", "skipped", "true", "false", True),
            (False, "success", "true", "success", "true", "false", True),
            (False, "success", "false", "skipped", "false", "false", False),
            (False, "success", "true", "skipped", "false", "true", False),
            (False, "success", "true", "failure", "false", "true", False),
            (False, "success", "true", "cancelled", "true", "false", False),
            (False, "success", "false", "success", "false", "true", False),
            (False, "success", "", "skipped", "false", "true", False),
            (False, "success", "true", "success", "", "true", False),
            (False, "success", "false", "skipped", "true", "", False),
            (False, "failure", "true", "success", "false", "false", False),
            (True, "success", "false", "skipped", "false", "true", False),
        ):
            values = {
                "needs.validate.result": validate,
                "needs.validate.outputs.repeat_full": repeat,
                "needs.full-ci.result": full,
                "needs.validate.outputs.dry_run": dry,
                "needs.validate.outputs.full_main_verified": main,
            }
            expression = gate.replace(
                "!cancelled()", "'true' == " + repr(str(not cancelled).lower())
            )
            self.assertEqual(condition_matches(expression, values), allowed, values)
        ci = (root / ".github/workflows/ci.yml").read_text()
        self.assertIn("  workflow_call:", ci)
        force = re.search(
            r"CI_FORCE_FULL: \$\{\{ \((.*?)\) && '1' \|\| '0' \}\}", ci
        ).group(1)
        for event, full, expected in (
            ("pull_request", "", False),
            ("push", "", False),
            ("workflow_dispatch", "", True),
            ("push", "true", True),  # reusable CI called by a release tag
            ("workflow_dispatch", "true", True),  # release rehearsal
            ("pull_request", "false", False),  # explicitly scoped reusable call
        ):
            self.assertEqual(
                condition_matches(
                    force, {"inputs.full": full, "github.event_name": event}
                ),
                expected,
            )
        self.assertNotIn("secrets.", ci)

    def test_scheduling_and_aggregate_use_the_same_scope_and_job_results(self):
        ci = (SCRIPTS.parents[2] / ".github/workflows/ci.yml").read_text()
        changes = self.job_block(ci, "changes")
        verify = self.job_block(ci, "verify")
        self.assertIn("    runs-on: ubuntu", changes)
        self.assertIn("    runs-on: ubuntu", verify)
        self.assertIn("    if: always()\n", verify.split("    steps:", 1)[0])
        self.assertIn("if: cancelled()\n        run: exit 1", verify)
        self.assertIn(
            "name: Require every selected check\n        if: always()", verify
        )

        # The scheduler, aggregate inputs and release marker refer to real job IDs.
        jobs = {
            "web": ("verify-web", "ubuntu"),
            "python": ("verify-python", "ubuntu"),
            "rust": ("verify-rust-macos", "macos"),
            "native": ("native-e2e", "macos"),
            "packaging": ("package-smoke", "macos"),
            "linux_rust": ("verify-rust", "ubuntu"),
            "linux_native": ("native-e2e-linux", "ubuntu"),
        }
        self.assertEqual(
            set(re.findall(r"^      - ([\w-]+)$", verify, re.M)),
            {"changes", "fast-fail"} | {job for job, _ in jobs.values()},
        )
        self.assertEqual(
            set(re.findall(r"^  ([\w-]+):$", ci.split("\njobs:\n")[1], re.M)),
            {"changes", "verify", "fast-fail"} | {job for job, _ in jobs.values()},
        )
        fast = self.job_block(ci, "fast-fail")
        self.assertIn("    needs: changes\n", fast)
        self.assertIn("    runs-on: ubuntu-latest\n", fast)
        self.assertIn("persist-credentials: false", fast)
        self.assertIn('save-cache: "false"', fast)
        self.assertIn("check.sh rust --only format", fast)
        self.assertIn("check.sh fast --only", fast)
        for scope in ALL:
            self.assertIn(f"needs.changes.outputs.{scope} == 'true'", fast)
        gate, marker = verify.split("      - name: Certify full release coverage v2\n")
        script = textwrap.dedent(
            gate.split("        run: |\n", 1)[1].split("      - name:", 1)[0]
        )
        env_prefix = {}
        for scope, (job, os_name) in jobs.items():
            block = self.job_block(ci, job)
            self.assertIn(f"    runs-on: {os_name}", block)
            if os_name == "macos":
                self.assertIn("    needs: [changes, fast-fail]\n", block)
                self.assertIn(
                    f"needs.changes.outputs.{scope} == 'true' &&\n"
                    "      needs.fast-fail.result == 'success'",
                    block,
                )
            else:
                self.assertIn("    needs: changes\n", block)
                self.assertIn(
                    f"    if: needs.changes.outputs.{scope} == 'true'\n", block
                )
            prefix = re.search(
                rf"(\w+)_REQUIRED: \$\{{\{{ needs.changes.outputs\.{scope} \}}\}}", gate
            ).group(1)
            self.assertIn(f"{prefix}_RESULT: ${{{{ needs.{job}.result }}}}", gate)
            env_prefix[scope] = prefix
            if scope in ALL:
                self.assertIn(
                    f"{scope}: ${{{{ steps.scope.outputs.{scope} }}}}", changes
                )
                self.assertIn(f"needs.changes.outputs.{scope} == 'true'", marker)
                self.assertIn(f"needs.{job}.result == 'success'", marker)
            else:
                self.assertNotIn(f"needs.{job}.", marker)
        self.assertIn(
            "github.event_name == 'push' && github.ref == 'refs/heads/main'", marker
        )
        guard = marker.split("if: >-\n", 1)[1].split("        run:", 1)[0]
        full = {"github.event_name": "push", "github.ref": "refs/heads/main"}
        for scope in ALL:
            full[f"needs.changes.outputs.{scope}"] = "true"
            full[f"needs.{jobs[scope][0]}.result"] = "success"
        self.assertTrue(condition_matches(guard, full))
        alternatives = {
            "push": ("pull_request", "workflow_dispatch"),
            "refs/heads/main": ("refs/tags/v0.1.12",),
            "true": ("false", ""),
            "success": ("cancelled", "skipped", "failure"),
        }
        for key, value in full.items():
            for other in alternatives[value]:
                self.assertFalse(
                    condition_matches(guard, {**full, key: other}), (key, other)
                )

        def run_gate(selected, *, results=None, classified="success", missing=None):
            env = {}
            for scope, prefix in env_prefix.items():
                required = scope in selected
                env[f"{prefix}_REQUIRED"] = (
                    "" if scope == missing else str(required).lower()
                )
                env[f"{prefix}_RESULT"] = (results or {}).get(
                    scope, "success" if required else "skipped"
                )
            env["FAST_RESULT"] = "success" if selected & ALL else "skipped"
            return subprocess.run(
                [
                    "bash",
                    "-c",
                    script.replace("${{ needs.changes.result }}", classified),
                ],
                env={**os.environ, **env},
                capture_output=True,
            ).returncode

        for paths in (
            ["docs/ci-cd.md"],
            [
                "apps/loupist/src/test/setup.ts",
                "apps/loupist/openbb/tests/test_server.py",
            ],
            ["apps/loupist/src-tauri/src/store/tests.rs"],
            ["apps/loupist/src/styles.css"],
            ["NOTICE", "apps/loupist/src/App.tsx"],
            ["apps/loupist/scripts/check_agent_resources.py"],
            [".github/workflows/ci.yml"],
        ):
            scopes = selected(paths)
            with self.subTest(paths=paths):
                self.assertEqual(run_gate(scopes), 0)
        for scope in jobs:
            with self.subTest(scope=scope):
                self.assertEqual(run_gate({scope}), 0)
                for result in ("skipped", "failure", "cancelled", "abandoned", ""):
                    self.assertNotEqual(run_gate({scope}, results={scope: result}), 0)
                for result in ("success", "failure", "cancelled"):
                    self.assertNotEqual(run_gate(set(), results={scope: result}), 0)
                self.assertNotEqual(run_gate(set(), missing=scope), 0)
        for result in ("skipped", "failure", "cancelled"):
            self.assertNotEqual(run_gate(set(), classified=result), 0)

    def test_aggregate_requires_fast_fail_when_any_release_scope_runs(self):
        ci = (SCRIPTS.parents[2] / ".github/workflows/ci.yml").read_text()
        verify = self.job_block(ci, "verify")
        self.assertIn("\n      - fast-fail\n", verify)
        self.assertIn("FAST_RESULT: ${{ needs.fast-fail.result }}", verify)
        gate = verify.split("      - name: Certify full release coverage v2\n")[0]
        script = textwrap.dedent(
            gate.split("        run: |\n", 1)[1].split("      - name:", 1)[0]
        )
        self.assertNotIn("github.event_name", script)
        scopes = {
            "web": "WEB",
            "python": "PYTHON",
            "rust": "RUST_MACOS",
            "native": "NATIVE",
            "packaging": "PACKAGE",
            "linux_rust": "RUST_LINUX",
            "linux_native": "NATIVE_LINUX",
        }
        product = {"web", "python", "rust", "native", "packaging"}

        def run(chosen, fast):
            env = {"FAST_RESULT": fast}
            for scope, prefix in scopes.items():
                required = scope in chosen
                env[f"{prefix}_REQUIRED"] = str(required).lower()
                env[f"{prefix}_RESULT"] = "success" if required else "skipped"
            return subprocess.run(
                [
                    "bash",
                    "-c",
                    script.replace("${{ needs.changes.result }}", "success"),
                ],
                env={**os.environ, **env},
                capture_output=True,
                text=True,
            )

        cases = {
            "web-only": {"web"},
            "python-only": {"python"},
            "web+python": {"web", "python"},
            "rust-only": {"rust"},
            "all-scopes": set(product),
            "docs-only": set(),
            "linux-only": {"linux_rust", "linux_native"},
        }
        expectations = {
            "success": lambda name: name not in {"docs-only", "linux-only"},
            "failure": lambda _name: False,
            "skipped": lambda name: name in {"docs-only", "linux-only"},
        }
        for event in ("pull_request", "push"):
            for name, chosen in cases.items():
                for fast, allowed in expectations.items():
                    with self.subTest(event=event, scope=name, fast=fast):
                        result = run(chosen, fast)
                        self.assertEqual(
                            result.returncode == 0,
                            allowed(name),
                            result.stderr,
                        )

    def test_linux_inputs_schedule_only_requested_dispatch_jobs(self):
        ci = (SCRIPTS.parents[2] / ".github/workflows/ci.yml").read_text()
        dispatch, call = ci.split("  workflow_dispatch:\n")[1].split(
            "  workflow_call:\n"
        )
        call = call.split("permissions:", 1)[0]
        self.assertIn("      full:\n", call)
        changes = self.job_block(ci, "changes")
        for scope in ("linux_rust", "linux_native"):
            with self.subTest(scope=scope):
                self.assertRegex(
                    dispatch,
                    rf"      {scope}:\n        description:[^\n]*\n        type: boolean\n        default: false",
                )
                self.assertNotIn(scope, call)
                guard = re.search(
                    rf"      {scope}: \$\{{\{{ toJSON\((.*?)\) \}}\}}", changes
                ).group(1)
                for event in ("pull_request", "push", "workflow_dispatch"):
                    for rust, native in (
                        (False, False),
                        (True, False),
                        (False, True),
                        (True, True),
                    ):
                        flags = {"linux_rust": rust, "linux_native": native}
                        values = {
                            "github.event_name": event,
                            **{
                                f"inputs.{name}": str(flag).lower()
                                for name, flag in flags.items()
                            },
                        }
                        ran = condition_matches(guard, values)
                        self.assertEqual(
                            ran, event == "workflow_dispatch" and flags[scope]
                        )

    def test_a_cancelled_main_run_leaves_its_changes_in_scope(self) -> None:
        # Main pushes cancel older runs, so each must classify from the last green
        # main push rather than from its own previous commit.
        workflow = (SCRIPTS.parents[2] / ".github/workflows/ci.yml").read_text()
        group = workflow.split("concurrency:\n  group: ", 1)[1].split("\n", 1)[0]
        self.assertIn("github.ref == 'refs/heads/main'", group)
        self.assertIn("  cancel-in-progress: true\n", workflow)
        changes = self.job_block(workflow, "changes")
        self.assertIn("event=push&status=success", changes)
        self.assertIn(
            "CI_BASE_SHA: ${{ github.event.pull_request.base.sha || steps.base.outputs.sha }}",
            changes,
        )
        self.assertNotIn("github.event.before", workflow)

        step = changes.split("        id: base\n")[1].split("      - name:", 1)[0]
        lookup = textwrap.dedent(step.split("        run: |\n")[1])
        # Simulate the API reply, including the case where a rerun sees newer main.
        stub = 'gh() { test "$FIXTURE_BASE" != failed || return 1; echo "$FIXTURE_BASE"; }\n'
        with tempfile.TemporaryDirectory() as directory:
            repo = Path(directory)
            self._git(repo, "init", "-b", "main")
            commits = []
            for contents in ("base", "candidate", "later"):
                (repo / "README.md").write_text(contents)
                commits.append(self.commit(repo))
            base, head, later = commits
            output = repo / "outputs"
            for response in (base, head, later, "", "failed"):
                output.write_text("")
                subprocess.run(
                    ["bash", "-ec", stub + lookup],
                    cwd=repo,
                    check=True,
                    env={
                        **os.environ,
                        "GITHUB_SHA": head,
                        "FIXTURE_BASE": response,
                        "GITHUB_REPOSITORY": "fixture/repo",
                        "GITHUB_OUTPUT": str(output),
                    },
                )
                self.assertEqual(
                    output.read_text(), f"sha={base}\n" if response == base else ""
                )

    def test_web_legs_cover_every_step_and_balance_build_work(self) -> None:
        workflow = (SCRIPTS.parents[2] / ".github/workflows/ci.yml").read_text()
        block = self.job_block(workflow, "verify-web")
        legs = re.findall(r"- label: (\S+)\n\s+shard: (\S+)\n\s+only: (\S*)\n", block)
        self.assertEqual(
            [(label, shard) for label, shard, _ in legs],
            [("1/2", "1/2"), ("2/2", "2/2"), ("layout", "off")],
        )
        runner = runpy.run_path(str(SCRIPTS / "check_runner.py"))
        planned = {item["name"] for item in runner["web_plan"](False, True)}
        selected = {label: set(only.split(",")) for label, _, only in legs}
        self.assertEqual(set.union(*selected.values()), planned)
        renderer = selected["1/2"] & selected["2/2"]
        self.assertTrue(
            {
                "node-version",
                "install-app",
                "install-e2e",
                "installed-dependencies",
                "renderer-tests",
            }
            <= renderer
        )
        browser = {"chat-layout", "release-policy", "renderer-build"}
        self.assertTrue(browser <= selected["layout"])
        self.assertNotIn("renderer-tests", selected["layout"])
        for label in ("1/2", "2/2"):
            self.assertTrue(browser.isdisjoint(selected[label]))
        for only in selected.values():
            self.assertLessEqual(only, planned)
        self.assertIn('"${{ matrix.shard }}" != "off"', block)

    def test_rust_jobs_cover_the_plan_with_separate_builds_and_macos_partitions(
        self,
    ) -> None:
        workflow = (SCRIPTS.parents[2] / ".github/workflows/ci.yml").read_text()
        runner = runpy.run_path(str(SCRIPTS / "check_runner.py"))
        planned = [item["name"] for item in runner["rust_plan"]()]
        for job in ("verify-rust", "verify-rust-macos"):
            with self.subTest(job=job):
                block = self.job_block(workflow, job)
                legs = re.findall(r"\n            steps: (\S+)\n", block)
                names = [name for leg in legs for name in leg.split(",")]
                build = re.search(r"--only ([\w,-]+) --timeout (\d+)", block)
                self.assertIsNotNone(build)
                names += build.group(1).split(",")
                if job == "verify-rust-macos":
                    self.assertEqual(build.group(2), "4800")
                    self.assertEqual(names.count("tests"), 4)
                    for _ in range(3):
                        names.remove("tests")
                    names.remove("tests-catalog")
                    self.assertEqual(len(legs), 6)
                    self.assertIn("--rust-test-partition", block)
                    self.assertIn("fail-fast: false", block)
                    self.assertEqual(
                        re.findall(r"\n            partition: ([\w-]+)\n", block),
                        ["oracle-a", "oracle-b", "oracle-c", "complement"],
                    )
                    self.assertIn('cache-workspace-crates: "true"', block)
                    self.assertNotIn("download-artifact", block)
                    self.assertNotIn("partition: heavy", block)
                else:
                    self.assertEqual(build.group(2), "3600")
                    self.assertEqual(len(legs), 3)
                    self.assertNotIn("--rust-test-partition", block)
                self.assertEqual(sorted(names), sorted(planned))
                self.assertIn("if: matrix.runtime == 'true'", block)
                self.assertIn('--only "${{ matrix.steps }}"', block)
                self.assertIn(
                    'elif [ "${{ matrix.leg }}" = "eval" ]; then\n'
                    '            sh apps/loupist/scripts/check.sh rust --only "${{ matrix.steps }}" --timeout 2700',
                    block,
                )

    def test_windows_host_cache_saves_only_on_trusted_main(self) -> None:
        root = SCRIPTS.parents[2]
        workflow = (root / ".github/workflows/windows-compatibility.yml").read_text()
        host = self.job_block(workflow, "host-tests")
        self.assertIn("rust-cache-key: windows-host", host)
        self.assertIn('cache-workspace-crates: "true"', host)
        self.assertIn(
            "save-cache: ${{ github.event_name == 'push' && github.ref == 'refs/heads/main' }}",
            host,
        )
        self.assertIn(
            "branches: [main, codex/windows-x64-qa, codex/joint-v0.2.0]", workflow
        )
        package = self.job_block(workflow, "package-smoke")
        self.assertIn('save-cache: "false"', package)
        self.assertNotIn("rust-cache-key:", package)
        host_run = host.split("      - name: Run Windows host regressions\n", 1)[1]
        self.assertIn("select_cargo_test_executable.py", host_run)
        self.assertIn("--message-format=json-render-diagnostics", host_run)
        self.assertIn("LOUPIST_LIB_TEST", host_run)
        self.assertNotIn("loupist_desktop-*.exe", host_run)
        self.assertNotIn("Get-ChildItem target/debug/deps", host)
        action = (root / ".github/actions/setup-toolchains/action.yml").read_text()
        save_if = (
            "save-if: ${{ github.event_name == 'push' && "
            "github.ref == 'refs/heads/main' && inputs.save-cache == 'true' }}"
        )
        save_uv = save_if.replace("save-if:", "save-cache:", 1)
        self.assertIn(save_if, action)
        self.assertIn(save_uv, action)
        expression = save_if.split("${{ ", 1)[1].split(" }}", 1)[0]
        trusted = {
            "github.event_name": "push",
            "github.ref": "refs/heads/main",
            "inputs.save-cache": "true",
        }
        self.assertTrue(condition_matches(expression, trusted))
        for key, other in (
            ("github.event_name", "workflow_dispatch"),
            ("github.event_name", "pull_request"),
            ("github.ref", "refs/tags/v0.2.2"),
            ("inputs.save-cache", "false"),
        ):
            self.assertFalse(
                condition_matches(expression, {**trusted, key: other}), (key, other)
            )
        self.assertIn(
            "cache-workspace-crates: ${{ inputs.cache-workspace-crates }}", action
        )
        self.assertNotIn("extract-to", (root / ".github/workflows/ci.yml").read_text())

    def test_unsigned_runtime_cache_cannot_feed_signed_staging(self) -> None:
        # Security invariant: only main pushes save. Signed builds stage afresh.
        root = SCRIPTS.parents[2]
        action = (root / ".github/actions/stage-ci-runtimes/action.yml").read_text()
        self.assertNotIn("restore-keys:", action)
        self.assertIn(
            "github.event_name == 'push' && github.ref == 'refs/heads/main'", action
        )
        self.assertLess(
            action.index("ci_runtime_cache.py verify"),
            action.index("check-package-prerequisites.sh"),
        )
        self.assertNotIn("secrets.", action)
        self.assertNotIn(".venv", action)
        signed = self.job_block(
            (root / ".github/workflows/release.yml").read_text(), "build-macos"
        )
        self.assertIn("stage-macos-arm64.sh", signed)
        self.assertNotIn("stage-ci-runtimes", signed)

    def job_block(self, workflow: str, job_id: str) -> str:
        match = re.search(
            rf"\n  {re.escape(job_id)}:\n(.*?)(?=\n  [A-Za-z0-9_-]+:\n|\Z)",
            workflow,
            re.S,
        )
        self.assertIsNotNone(match, job_id)
        return match.group(1)

    def commit(self, repo):
        self._git(repo, "add", "-A")
        self._git(repo, "commit", "-m", "fixture")
        return self._git(repo, "rev-parse", "HEAD").strip()

    def _git(self, repo: Path, *args: str) -> str:
        return subprocess.run(
            [
                "git",
                "-c",
                "user.email=ci-scope@example.com",
                "-c",
                "user.name=CI Scope",
                *args,
            ],
            cwd=repo,
            check=True,
            capture_output=True,
            text=True,
        ).stdout


if __name__ == "__main__":
    unittest.main()

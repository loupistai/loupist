"""Shell pitfalls in the release workflows that only show on the real path."""

import hashlib
import json
import os
import re
import subprocess
import tempfile
import textwrap
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from zipfile import ZipFile

WORKFLOWS = Path(__file__).resolve().parents[3] / ".github/workflows"
NAMES = ("release.yml", "release-qualification.yml")
QUALIFICATION = (WORKFLOWS / "release-qualification.yml").read_text()
SHA = "a" * 40
TAG = "v1.2.3"
REPO = "loupistai/loupist"


def install_qualification_helper(root):
    script = Path("apps/loupist/scripts/qualification-source.sh")
    (root / script).parent.mkdir(parents=True)
    (root / script).write_bytes((WORKFLOWS.parents[1] / script).read_bytes())


def shell_step(workflow, name):
    block = workflow.split(f"        name: {name}\n", 1)
    if len(block) == 1:
        block = workflow.split(f"      - name: {name}\n", 1)
    script = block[1].split("        run: |\n", 1)[1]
    return textwrap.dedent(re.split(r"\n(?:  \S|      - )", script, 1)[0])


def workflow_run_scripts(workflow):
    for match in re.finditer(r"^( +)(?:- )?run: *(.*)$", workflow, re.MULTILINE):
        indent, value = match.groups()
        if value not in ("|", "|-", "|+", ">", ">-", ">+"):
            yield value
            continue
        lines = []
        for line in workflow[match.end() + 1 :].splitlines():
            if line.strip() and not line.startswith(indent + " "):
                break
            lines.append(line)
        yield textwrap.dedent("\n".join(lines))


def backtick_substitutions(script):
    """Flag legacy substitutions while allowing escaped and single-quoted literals."""
    tokens = re.compile(r"""'[^']*'|"(?:\\.|[^"\\])*"|\\.|\x60""")
    return [
        line
        for line in script.splitlines()
        if not line.lstrip().startswith("#")
        and any(
            token == "`" or (token.startswith('"') and "`" in re.sub(r"\\.", "", token))
            for token in tokens.findall(line)
        )
    ]


def unguarded_empty_array_expansions(text: str) -> list[str]:
    """Expansions of an array that may still be empty, without the `+` guard.

    macOS runners use bash 3.2: under `set -u`, "${args[@]}" of an empty array
    is an unbound variable. The first release candidate's build failed on it,
    because only the dry run ever put an element in the array.
    """
    found = []
    maybe_empty: set[str] = set()
    for line in text.splitlines():
        stripped = line.strip()
        if stripped.startswith("#"):
            continue
        assigned = re.match(r"(\w+)=\((.*)$", stripped)
        if assigned:
            name, rest = assigned.groups()
            if rest.strip() == ")":
                maybe_empty.add(name)
            else:
                maybe_empty.discard(name)
            continue
        for name in maybe_empty:
            guarded = r"\$\{" + name + r'\[@\]\+"\$\{' + name + r'\[@\]\}"\}'
            if re.search(r'"\$\{' + name + r'\[@\]\}"', re.sub(guarded, "", stripped)):
                found.append(stripped)
    return found


class ReleaseWorkflowShellTests(unittest.TestCase):
    def test_operations_ref_resolves_the_annotated_product_source(self):
        candidate = "v0.2.1"
        operations = candidate + "-qualification.1"
        product_object = "b" * 40
        source = "c" * 40
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def git(*args):
                return subprocess.check_output(
                    [
                        "git",
                        "-c",
                        "user.name=Fixture",
                        "-c",
                        "user.email=test@example.org",
                        "-c",
                        "commit.gpgsign=false",
                        "-c",
                        "tag.gpgsign=false",
                        *args,
                    ],
                    cwd=root,
                    text=True,
                ).strip()

            git("init", "-q")
            git("remote", "add", "origin", ".")
            git("commit", "-qm", "operations", "--allow-empty")
            head = git("rev-parse", "HEAD")
            git("tag", "-a", operations, "-m", "reviewed")
            git("tag", candidate + "-qualification.2")
            client = root / "gh"
            client.write_text(
                '#!/bin/sh\ncase "$2" in\n'
                f'repos/{REPO}/git/ref/tags/{candidate}) echo "$PRODUCT_REF";;\n'
                f'repos/{REPO}/git/tags/{product_object}) echo "$PRODUCT_TAG";;\n'
                '*) exit 1;;\nesac | jq -r "$4"\n'
            )
            client.chmod(0o755)

            def obj(kind, sha):
                return json.dumps({"object": {"type": kind, "sha": sha}})

            def resolve(ref=operations, **changes):
                return subprocess.run(
                    [
                        "bash",
                        str(
                            Path(__file__)
                            .with_name("qualification-source.sh")
                            .resolve()
                        ),
                    ],
                    cwd=root,
                    text=True,
                    capture_output=True,
                    env={
                        **os.environ,
                        "PATH": directory + os.pathsep + os.environ["PATH"],
                        "GITHUB_REPOSITORY": REPO,
                        "GITHUB_REF_TYPE": "tag",
                        "GITHUB_REF_NAME": ref,
                        "GITHUB_REF": "refs/tags/" + ref,
                        "GITHUB_SHA": head,
                        "CANDIDATE_TAG": candidate,
                        "PRODUCT_REF": obj("tag", product_object),
                        "PRODUCT_TAG": obj("commit", source),
                        **changes,
                    },
                )

            for ref in (operations, candidate + "-qualification.2"):
                result = resolve(ref)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), source)
            for ref, changes in [
                (operations, {"CANDIDATE_TAG": "v0.2.2"}),
                (operations, {"PRODUCT_REF": obj("commit", source)}),
                (operations, {"PRODUCT_TAG": obj("tree", source)}),
                (operations, {"PRODUCT_TAG": obj("commit", "bad-sha")}),
                (candidate + "-qualification.3", {}),
                (candidate + "-qualification.01", {}),
            ]:
                with self.subTest(ref=ref, changes=changes):
                    self.assertNotEqual(resolve(ref, **changes).returncode, 0)
            git("commit", "-qm", "later checkout", "--allow-empty")
            self.assertNotEqual(
                resolve(GITHUB_SHA=git("rev-parse", "HEAD")).returncode, 0
            )

    def test_operations_tags_cannot_start_a_release_build(self):
        workflow = (WORKFLOWS / "release.yml").read_text()
        self.assertIn('      - "v*"\n      - "!v*-qualification.*"', workflow)
        self.assertIn(
            "  validate:\n    if: ${{ !(startsWith(github.ref, 'refs/tags/v') && contains(github.ref_name, '-qualification.')) }}",
            workflow,
        )
        self.assertIn(
            "Verify the signed migration guest\n        if: github.ref == 'refs/tags/v0.2.0-qualification.1'",
            QUALIFICATION,
        )

    def test_rehearsal_wait_is_scoped_to_the_run_and_attempt(self):
        waiter = Path(__file__).with_name("wait-for-rehearsal-artifact.sh")
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            gh = root / "gh"
            gh.write_text(
                "#!/bin/sh\n"
                'test "$2" = "repos/owner/app/actions/runs/123/artifacts?name=rehearsal-installer-4" || exit 9\n'
                'if [ "$FAIL_API" = yes ]; then exit 7; fi\n'
                "if [ -e slept ]; then echo 1; else echo 0; fi\n"
            )
            sleep = root / "sleep"
            sleep.write_text("#!/bin/sh\ntouch slept\n")
            gh.chmod(0o755)
            sleep.chmod(0o755)
            env = dict(
                os.environ,
                PATH=f"{root}:{os.environ['PATH']}",
                GITHUB_REPOSITORY="owner/app",
                GITHUB_RUN_ID="123",
                GITHUB_RUN_ATTEMPT="4",
            )
            for fail_api, expected in [("no", 0), ("yes", 7)]:
                result = subprocess.run(
                    ["bash", str(waiter), "rehearsal-installer"],
                    cwd=root,
                    env=dict(env, FAIL_API=fail_api),
                    timeout=3,
                )
                self.assertEqual(result.returncode, expected)

    def test_release_scripts_do_not_use_backtick_substitution(self):
        for name in NAMES:
            with self.subTest(workflow=name):
                workflow = (WORKFLOWS / name).read_text()
                substitutions = [
                    line
                    for script in workflow_run_scripts(workflow)
                    for line in backtick_substitutions(script)
                ]
                self.assertEqual(substitutions, [])

    def test_backtick_detector_distinguishes_substitutions_from_literals(self):
        failing = 'echo "```json"\necho "\'`label`\'"\necho `label`\n'
        self.assertEqual(backtick_substitutions(failing), failing.splitlines())
        literal = """# Use `code` in the summary.
echo '```json'
echo "\\`code\\`"
"""
        self.assertEqual(backtick_substitutions(literal), [])

    def test_staging_summary_preserves_both_literal_id_labels(self):
        workflow = (WORKFLOWS / "release.yml").read_text()
        script = shell_step(workflow, "Publish RC or stage stable draft")
        block = re.search(r'(?ms)^ *\{\n.*?^ *\} >> "\$GITHUB_STEP_SUMMARY"$', script)
        self.assertIsNotNone(block)
        with tempfile.TemporaryDirectory() as directory:
            summary = Path(directory) / "summary"
            result = subprocess.run(
                ["bash", "-eu", "-c", block.group()],
                env={
                    **os.environ,
                    "GITHUB_REF_NAME": TAG,
                    "GITHUB_RUN_ID": "131",
                    "STAGED_RELEASE_ID": "222",
                    "GITHUB_STEP_SUMMARY": str(summary),
                },
                text=True,
                capture_output=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stderr, "")
            self.assertEqual(
                summary.read_text(),
                f"Staged stable draft {TAG}\n\n"
                "- `release_run_id` · 131\n"
                "- `candidate_release_id` · 222\n",
            )

    def test_stable_approval_requires_fresh_successful_native_evidence(self):
        promotion = QUALIFICATION.split("\n  promote:\n", 1)[1].split(
            "\n    runs-on:", 1
        )[0]
        gate = textwrap.dedent(promotion.split("    if: >-\n", 1)[1])
        for cancelled, identify, native, attempt, receipt, digest, allowed in (
            (False, "success", "success", "2", "441", "known", True),
            (False, "success", "skipped", "2", "441", "known", False),
            (False, "success", "failure", "2", "441", "known", False),
            (False, "failure", "success", "2", "441", "known", False),
            (False, "success", "success", "1", "441", "known", False),
            (False, "success", "success", "2", "", "known", False),
            (False, "success", "success", "2", "441", "", False),
            (True, "success", "success", "2", "441", "known", False),
        ):
            with self.subTest(native=native, attempt=attempt, cancelled=cancelled):
                values = {
                    "needs.identify.result": identify,
                    "needs.platform-preflight.result": native,
                    "needs.platform-preflight.outputs.attempt": attempt,
                    "needs.platform-preflight.outputs.receipt_id": receipt,
                    "needs.platform-preflight.outputs.receipt_digest": digest,
                    "github.run_attempt": "2",
                }
                expression = gate.replace(
                    "!cancelled()", "'false' == " + repr(str(cancelled).lower())
                )
                for context, value in values.items():
                    expression = expression.replace(context, repr(value))
                result = subprocess.run(["bash", "-c", f"[[ {expression} ]]"])
                self.assertEqual(result.returncode, 0 if allowed else 1)

    def test_producer_resolves_the_exact_artifact_or_confirmed_expiry(self):
        script = shell_step(QUALIFICATION, "Resolve verified release run and artifact")
        stub = """
        git() { printf '%s\\n' "$GITHUB_SHA"; }
        export -f git
        gh() {
          case "$*" in
            *'/actions/runs/131/artifacts?per_page=100') cat "$RUNNER_TEMP/artifacts.fixture" ;;
            *'/actions/runs/131') cat "$RUNNER_TEMP/run.fixture" ;;
            *) return 1 ;;
          esac
        }
        """
        now = datetime.now(timezone.utc)
        repo = {"full_name": REPO, "id": 11}
        run = {
            "id": 131,
            "path": ".github/workflows/release.yml",
            "head_sha": SHA,
            "head_branch": TAG,
            "event": "push",
            "status": "completed",
            "conclusion": "success",
            "repository": repo,
            "head_repository": repo,
            "updated_at": now.isoformat(),
        }
        artifact = {
            "id": 441,
            "name": "loupist-assembled-release",
            "digest": "sha256:" + "b" * 64,
            "expired": False,
            "expires_at": (now + timedelta(days=14)).isoformat(),
            "workflow_run": {
                "id": 131,
                "head_sha": SHA,
                "head_branch": TAG,
                "repository_id": 11,
                "head_repository_id": 11,
            },
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            install_qualification_helper(root)
            output = root / "outputs"
            environment = {
                **os.environ,
                "RUNNER_TEMP": directory,
                "GITHUB_OUTPUT": str(output),
                "GITHUB_REPOSITORY": REPO,
                "CANDIDATE_TAG": TAG,
                "GITHUB_REF_TYPE": "tag",
                "GITHUB_REF_NAME": TAG,
                "GITHUB_REF": f"refs/tags/{TAG}",
                "GITHUB_SHA": SHA,
                "RELEASE_RUN_ID": "131",
                "RELEASE_ID": "222",
                "UPDATE_METHOD": "candidate-in-virtual-machine",
            }

            def resolve(run_fields, pages, expected, **env):
                output.write_text("")
                (root / "run.fixture").write_text(json.dumps({**run, **run_fields}))
                (root / "artifacts.fixture").write_text(json.dumps(pages))
                result = subprocess.run(
                    ["bash", "-c", textwrap.dedent(stub) + script],
                    cwd=root,
                    env={**environment, **env},
                    text=True,
                    capture_output=True,
                )
                if expected is None:
                    self.assertNotEqual(result.returncode, 0)
                else:
                    self.assertEqual(result.returncode, 0, result.stderr)
                    self.assertIn(f"recovery={expected}\n", output.read_text())

            pages = [
                {
                    "total_count": 2,
                    "artifacts": [{**artifact, "id": 440, "name": "other"}],
                },
                {"total_count": 2, "artifacts": [artifact]},
            ]
            resolve({}, pages, "false")
            self.assertIn("artifact_id=441", output.read_text())
            resolve({"event": "workflow_dispatch"}, pages, "false")
            for change in (
                {"event": "pull_request"},
                {"head_sha": "b" * 40},
                {"head_branch": "main"},
                {"head_repository": {"full_name": "fork/loupist"}},
                {"path": ".github/workflows/ci.yml"},
                {"conclusion": "failure"},
            ):
                with self.subTest(change=change):
                    resolve(change, pages, None)
            resolve({}, pages, None, GITHUB_REF_TYPE="branch")
            resolve({}, pages, None, RELEASE_ID="invalid")
            resolve({}, pages[1:], None)
            resolve(
                {},
                [{"total_count": 2, "artifacts": [artifact, {**artifact, "id": 442}]}],
                None,
            )
            resolve({}, [{"total_count": 0, "artifacts": []}], None)
            resolve(
                {"updated_at": (now - timedelta(days=15)).isoformat()},
                [{"total_count": 0, "artifacts": []}],
                "true",
            )
            for change, expected in (
                (
                    {
                        "expired": True,
                        "expires_at": (now - timedelta(days=1)).isoformat(),
                    },
                    "true",
                ),
                ({"expired": True}, None),
                ({"workflow_run": {**artifact["workflow_run"], "id": 132}}, None),
            ):
                resolve(
                    {},
                    [{"total_count": 1, "artifacts": [{**artifact, **change}]}],
                    expected,
                )

    def test_promotion_requires_same_attempt_receipt_by_id(self):
        script = shell_step(
            QUALIFICATION, "Verify the tag and same-attempt qualification receipt"
        )
        stub = """
        git() {
          case "$1" in
            rev-parse) printf '%s\\n' "$GITHUB_SHA" ;;
            ls-remote) printf '%s\\t%s\\n' "$GITHUB_SHA" "$GITHUB_REF" ;;
            *) return 1 ;;
          esac
        }
        gh() {
          case "$*" in
            *'/actions/artifacts/441/zip') cat "$RUNNER_TEMP/archive.fixture" ;;
            *'/actions/artifacts/441') cat "$RUNNER_TEMP/metadata.fixture" ;;
            *) return 1 ;;
          esac
        }
        export -f git gh
        """
        binding = {
            "id": 131,
            "head_sha": SHA,
            "head_branch": TAG,
            "repository_id": 11,
            "head_repository_id": 11,
        }
        for fields, member, env, expected in (
            ({}, "qualification.json", {}, True),
            ({"expired": True}, "qualification.json", {}, False),
            (
                {"name": f"loupist-stable-qualification-{TAG}-1"},
                "qualification.json",
                {},
                False,
            ),
            ({"id": 442}, "qualification.json", {}, False),
            ({"workflow_run": {**binding, "id": 130}}, "qualification.json", {}, False),
            (
                {"workflow_run": {**binding, "head_repository_id": 12}},
                "qualification.json",
                {},
                False,
            ),
            ({"digest": "sha256:" + "b" * 64}, "qualification.json", {}, False),
            ({}, "../qualification.json", {}, False),
            ({}, "qualification.json", {"EVIDENCE_ATTEMPT": "1"}, False),
            ({}, "qualification.json", {"SOURCE_COMMIT": "b" * 40}, False),
        ):
            with (
                self.subTest(fields=fields, member=member, env=env),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = Path(directory)
                install_qualification_helper(root)
                archive = root / "archive.fixture"
                with ZipFile(archive, "w") as file:
                    file.writestr(member, "{}")
                digest = hashlib.sha256(archive.read_bytes()).hexdigest()
                (root / "metadata.fixture").write_text(
                    json.dumps(
                        {
                            "id": 441,
                            "name": f"loupist-stable-qualification-{TAG}-2",
                            "digest": f"sha256:{digest}",
                            "expired": False,
                            "workflow_run": binding,
                            **fields,
                        }
                    )
                )
                result = subprocess.run(
                    ["bash", "-c", textwrap.dedent(stub) + script],
                    cwd=root,
                    env={
                        **os.environ,
                        "RUNNER_TEMP": directory,
                        "GITHUB_REPOSITORY": REPO,
                        "GITHUB_REPOSITORY_ID": "11",
                        "GITHUB_RUN_ID": "131",
                        "GITHUB_RUN_ATTEMPT": "2",
                        "EVIDENCE_ATTEMPT": "2",
                        "CANDIDATE_TAG": TAG,
                        "GITHUB_REF_TYPE": "tag",
                        "GITHUB_REF_NAME": TAG,
                        "GITHUB_REF": f"refs/tags/{TAG}",
                        "GITHUB_SHA": SHA,
                        "SOURCE_COMMIT": SHA,
                        "RECEIPT_ID": "441",
                        "RECEIPT_DIGEST": digest,
                        "UPDATE_METHOD": "candidate-in-virtual-machine",
                        **env,
                    },
                    text=True,
                    capture_output=True,
                )
                self.assertEqual(result.returncode == 0, expected, result.stderr)
                self.assertEqual(
                    (root / "qualification/qualification.json").exists(), expected
                )

    def test_published_tag_sequence_check_only_applies_to_rcs(self):
        workflow = (WORKFLOWS / "release.yml").read_text()
        validation = workflow.split("\n  validate:\n", 1)[1]
        validation = validation.split("\n  full-ci:\n", 1)[0]
        published_tag_checks = [
            step
            for step in validation.split("\n      - ")
            if "/releases?per_page=" in step
        ]
        self.assertEqual(len(published_tag_checks), 1)
        (rc_check,) = published_tag_checks
        self.assertIn("steps.identity.outputs.prerelease == 'true'", rc_check)
        self.assertIn("release-qualification.py rc-sequence", rc_check)

    def test_no_possibly_empty_array_is_expanded_without_a_guard(self):
        for name in NAMES:
            with self.subTest(workflow=name):
                text = (WORKFLOWS / name).read_text()
                self.assertEqual(unguarded_empty_array_expansions(text), [])

    def test_failed_keychain_deletion_warns_after_other_cleanup(self):
        workflow = (WORKFLOWS / "release.yml").read_text()
        step = workflow.split("      - name: Remove temporary signing keychain\n")[
            1
        ].split("\n\n")[0]
        cleanup = textwrap.dedent(step.split("        run: |\n")[1])
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            (root / "loupist-ephemeral").mkdir()
            (root / "loupist-ephemeral/credentials.json").touch()
            for name in ("loupist-signing.p12", "loupist-tauri-release.json"):
                (root / name).touch()
            # Fail the test if the deletion is attempted while any handoff exists.
            fake_security = (
                'security() { [[ "$1" == delete-keychain && "$2" == fixture ]] || exit 2; '
                '[[ -z "$(ls -A "$RUNNER_TEMP")" ]] || exit 3; return 1; }\n'
            )
            result = subprocess.run(
                ["/bin/bash", "-eu", "-c", fake_security + cleanup],
                text=True,
                capture_output=True,
                env={
                    **os.environ,
                    "RUNNER_TEMP": directory,
                    "LOUPIST_SIGNING_KEYCHAIN": "fixture",
                },
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertIn("::warning::", result.stdout)
            self.assertEqual(list(root.iterdir()), [])

    def test_publication_does_not_depend_on_the_implicit_success_check(self):
        # Without a status function GitHub adds success(), which also counts
        # ancestor jobs; every tag run has a skipped job inside the full CI, so
        # the publish job would be skipped after a green build and assembly.
        text = (WORKFLOWS / "release.yml").read_text()
        publish = text.split("\n  publish:\n", 1)[1].split("\n    runs-on:", 1)[0]
        condition = next(
            line.strip()
            for line in publish.splitlines()
            if line.strip().startswith("if:")
        )
        self.assertIn("!cancelled()", condition)
        self.assertIn("needs.validate.result == 'success'", condition)
        self.assertIn("needs.assemble.result == 'success'", condition)
        self.assertIn("needs.validate.outputs.dry_run != 'true'", condition)
        qualification = (WORKFLOWS / "release-qualification.yml").read_text()
        block = qualification.split("      unperformed_checks:\n", 1)[1].split(
            "type:", 1
        )[0]
        self.assertIn("required: true", block)

    def test_the_detector_sees_the_failing_form_and_accepts_the_guarded_one(self):
        failing = 'args=()\nif x; then args+=(--dry-run); fi\ntool build "${args[@]}"\n'
        self.assertEqual(
            unguarded_empty_array_expansions(failing), ['tool build "${args[@]}"']
        )
        guarded = 'args=()\ntool build ${args[@]+"${args[@]}"} --assets x\n'
        self.assertEqual(unguarded_empty_array_expansions(guarded), [])
        filled = 'args=(--profile p)\ntool verify "${args[@]}"\n'
        self.assertEqual(unguarded_empty_array_expansions(filled), [])


if __name__ == "__main__":
    unittest.main()

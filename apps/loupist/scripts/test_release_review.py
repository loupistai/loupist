#!/usr/bin/env python3
"""Regression cases for release review boundaries and failed-job reruns."""

import contextlib
import io
import json
import os
from pathlib import Path
import re
import runpy
import subprocess
import tempfile
import unittest
from unittest.mock import patch

import release_credentials as credentials

SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parents[2]


class ReviewTests(unittest.TestCase):
    def test_private_material_cannot_enter_github_env_or_masks(self):
        with tempfile.TemporaryDirectory() as directory:
            env_file = Path(directory) / "github-env"
            with (
                patch.dict(os.environ, {"GITHUB_ENV": str(env_file)}),
                contextlib.redirect_stdout(io.StringIO()) as printed,
            ):
                for name in (
                    "TAURI_SIGNING_PRIVATE_KEY",
                    "TAURI_SIGNING_PRIVATE_KEY_PASSWORD",
                    "LOUPIST_CERTIFICATE",
                    "LOUPIST_CERTIFICATE_PASSWORD",
                ):
                    with self.assertRaises(ValueError):
                        credentials.export({name: "private-fixture"})
                credentials.export({"APPLE_SIGNING_IDENTITY": "-"})
            self.assertNotIn("private-fixture", env_file.read_text())
            self.assertNotIn("::add-mask::-", printed.getvalue())

    def test_disposable_material_is_private_and_scoped_to_build(self):
        values = {
            "LOUPIST_CERTIFICATE": "p12-fixture",
            "LOUPIST_CERTIFICATE_PASSWORD": "p12-password",
            "TAURI_SIGNING_PRIVATE_KEY": "updater-private-fixture",
            "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "updater-password",
            "LOUPIST_UPDATER_PUBLIC_KEY": "public-fixture",
        }
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)

            def generate(path):
                path.mkdir(mode=0o700)
                for name in ("certificate.key", "certificate.p12", "updater.key"):
                    (path / name).write_text("private")
                return values

            with (
                patch.dict(
                    os.environ,
                    {
                        "GITHUB_ENV": str(root / "github-env"),
                        "LOUPIST_TAURI_RELEASE_CONFIG": "public-config",
                    },
                    clear=True,
                ),
                patch.object(credentials, "ephemeral", side_effect=generate),
            ):
                credentials.persist_ephemeral(root)
                handoff = credentials.ephemeral_file(root)
                self.assertEqual(handoff.stat().st_mode & 0o777, 0o600)
                self.assertNotIn("private-fixture", (root / "github-env").read_text())
                self.assertFalse((handoff.parent / "certificate.p12").exists())
                handoff.chmod(0o644)
                with self.assertRaises(ValueError):
                    credentials.load_ephemeral(root)
                handoff.chmod(0o600)
                with patch.object(credentials, "run") as build:
                    credentials.build(
                        credentials.updater_environment(root, dry_run=True)
                    )
                self.assertFalse(handoff.exists())
                environment = build.call_args.kwargs["env"]
                self.assertEqual(
                    environment["TAURI_SIGNING_PRIVATE_KEY"],
                    values["TAURI_SIGNING_PRIVATE_KEY"],
                )
                self.assertNotIn("LOUPIST_CERTIFICATE", environment)
                self.assertNotIn("LOUPIST_CERTIFICATE_PASSWORD", environment)
                self.assertNotIn("TAURI_SIGNING_PRIVATE_KEY", os.environ)

    def test_import_removes_certificate_fields_before_staging(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            path = credentials.ephemeral_file(root)
            path.parent.mkdir(mode=0o700)
            values = {
                "LOUPIST_CERTIFICATE": "certificate-fixture",
                "LOUPIST_CERTIFICATE_PASSWORD": "certificate-password",
                "TAURI_SIGNING_PRIVATE_KEY": "updater-fixture",
                "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "updater-password",
            }
            path.write_text(json.dumps(values))
            path.chmod(0o600)

            def importing(*args, **kwargs):
                self.assertEqual(
                    os.environ["LOUPIST_CERTIFICATE"], values["LOUPIST_CERTIFICATE"]
                )
                self.assertEqual(
                    os.environ["LOUPIST_CERTIFICATE_PASSWORD"],
                    values["LOUPIST_CERTIFICATE_PASSWORD"],
                )
                retained = credentials.load_ephemeral(root)
                self.assertNotIn("LOUPIST_CERTIFICATE", retained)
                self.assertNotIn("LOUPIST_CERTIFICATE_PASSWORD", retained)
                self.assertEqual(
                    retained["TAURI_SIGNING_PRIVATE_KEY"],
                    values["TAURI_SIGNING_PRIVATE_KEY"],
                )
                return {"APPLE_SIGNING_IDENTITY": "A" * 40}

            with (
                patch.dict(
                    os.environ,
                    {"RUNNER_TEMP": str(root), "GITHUB_ENV": str(root / "github-env")},
                    clear=True,
                ),
                patch("sys.argv", ["release_credentials.py", "import", "--dry-run"]),
                patch.object(
                    credentials, "import_certificate", side_effect=importing
                ) as imported,
            ):
                credentials.main()
            imported.assert_called_once()
            self.assertEqual(
                set(json.loads(path.read_text())),
                {"TAURI_SIGNING_PRIVATE_KEY", "TAURI_SIGNING_PRIVATE_KEY_PASSWORD"},
            )

    def test_build_consumes_handoff_before_launch_even_on_failure(self):
        for failing in (False, True):
            with (
                self.subTest(failing=failing),
                tempfile.TemporaryDirectory() as directory,
            ):
                root = Path(directory)
                handoff = credentials.ephemeral_file(root)
                handoff.parent.mkdir(mode=0o700)
                handoff.write_text(
                    json.dumps(
                        {
                            "TAURI_SIGNING_PRIVATE_KEY": "private-fixture",
                            "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "password",
                        }
                    )
                )
                handoff.chmod(0o600)

                def launch(*args, **kwargs):
                    self.assertFalse(handoff.exists())
                    self.assertEqual(
                        kwargs["env"]["TAURI_SIGNING_PRIVATE_KEY"], "private-fixture"
                    )
                    if failing:
                        raise RuntimeError("simulated build failure")

                with (
                    patch.dict(
                        os.environ,
                        {"LOUPIST_TAURI_RELEASE_CONFIG": "config"},
                        clear=True,
                    ),
                    patch.object(credentials, "run", side_effect=launch),
                ):
                    if failing:
                        with self.assertRaises(RuntimeError):
                            credentials.build(
                                credentials.updater_environment(root, dry_run=True)
                            )
                    else:
                        credentials.build(
                            credentials.updater_environment(root, dry_run=True)
                        )
                self.assertFalse(handoff.exists())

    def test_notary_password_only_reaches_standard_input(self):
        with (
            patch.dict(
                os.environ,
                dict(
                    RUNNER_TEMP="/tmp",
                    LOUPIST_SIGNING_KEYCHAIN="keychain",
                    APPLE_PASSWORD="private-password-fixture",
                    APPLE_ID="account",
                ),
                clear=True,
            ),
            patch("sys.argv", ["credentials", "store-notary"]),
            patch.object(
                credentials,
                "load_profile",
                return_value={"macos_signing": {"team_id": "ABCDE12345"}},
            ),
            patch.object(credentials, "run") as run,
        ):
            credentials.main()
            self.assertEqual(
                run.call_args.kwargs["input"], "private-password-fixture\n"
            )
            self.assertNotIn("private-password-fixture", run.call_args.args)
            self.assertNotIn("APPLE_PASSWORD", os.environ)
            self.assertIn("store-credentials", run.call_args.args)
            self.assertTrue(run.call_args.kwargs["start_new_session"])
            self.assertNotIn("--no-validate", run.call_args.args)

    def test_notary_rehearsal_stores_and_finds_its_own_profile(self):
        with (
            patch.dict(
                os.environ,
                {"RUNNER_TEMP": "/tmp", "LOUPIST_SIGNING_KEYCHAIN": "fixture-keychain"},
                clear=True,
            ),
            patch("sys.argv", ["credentials", "store-notary", "--dry-run"]),
            patch.object(credentials, "run") as run,
        ):
            credentials.main()
            store, lookup = run.call_args_list
            self.assertIn("--no-validate", store.args)
            self.assertTrue(store.kwargs["start_new_session"])
            self.assertEqual(store.kwargs["input"], "dummy-notary-password\n")
            self.assertNotIn("dummy-notary-password", store.args)
            profile = store.args[3]
            self.assertEqual(
                lookup.args,
                (
                    "security",
                    "find-generic-password",
                    "-a",
                    f"com.apple.gke.notary.tool.saved-creds.{profile}",
                    "-s",
                    "appSpecificPassword",
                    "fixture-keychain",
                ),
            )

    def test_package_staples_app_before_both_copies_and_dmg_last(self):
        package = runpy.run_path(str(SCRIPTS / "package-macos-release.py"))["package"]
        for rehearsal in (False, True):
            with tempfile.TemporaryDirectory() as directory:
                root = Path(directory)
                app = root / "macos/Loupist.app"
                app.mkdir(parents=True)
                events = []

                def command(name, *args):
                    events.append(name)
                    if name == "ditto" and "-k" in args:
                        Path(args[-1]).touch()

                def submit(upload, target):
                    events.append("staple " + target.suffix)

                with (
                    patch.dict(
                        os.environ,
                        {
                            "APPLE_SIGNING_IDENTITY": "identity",
                            "LOUPIST_EPHEMERAL_CERTIFICATE_SHA1": "identity"
                            if rehearsal
                            else "",
                        },
                        clear=True,
                    ),
                    patch.dict(
                        package.__globals__,
                        {
                            "run": command,
                            "notarize": submit,
                            "verify_binary": lambda *args: None,
                            "sign_code": lambda args: events.append(
                                "sign " + Path(args[-1]).suffix
                            ),
                            "verify_updater": lambda *args: events.append(
                                "verify updater"
                            ),
                            "load_profile": lambda **kw: {
                                "macos_signing": {
                                    "mode": "developer-id",
                                    "team_id": "ABCDE12345",
                                }
                            },
                        },
                    ),
                ):
                    package(root, dry_run=rehearsal)
                expected = ["sign .app", "codesign"]
                if not rehearsal:
                    expected += ["ditto", "staple .app"]
                expected += [
                    "/usr/bin/tar",
                    "verify updater",
                    "ditto",
                    "hdiutil",
                    "sign .dmg",
                ]
                if not rehearsal:
                    expected.append("staple .dmg")
                self.assertEqual(events, expected)

    def test_rc_failed_job_rerun_rechecks_sequence_before_publication(self):
        workflow = (ROOT / ".github/workflows/release.yml").read_text()
        publication = workflow.split(
            "      - name: Publish RC or stage stable draft\n", 1
        )[1]
        body = publication.split("        run: |\n", 1)[1]
        body = "\n".join(line[10:] for line in body.splitlines())
        body = re.sub(r"\$\{\{.*?\}\}", "v1.2.3-rc.2", body)
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            binary = root / "bin"
            binary.mkdir()
            gh = binary / "gh"
            git = binary / "git"
            gh.write_text(
                '#!/bin/sh\ncase "$1 $2" in\n"release view") exit 1;;\n"api --paginate") printf "v1.2.3-rc.1\\nv1.2.3-rc.3\\n";;\n"release create") touch "$RUNNER_TEMP/published";;\n*) exit 99;;\nesac\n'
            )
            git.write_text(
                '#!/bin/sh\nprintf "v1.2.3-rc.1\\nv1.2.3-rc.2\\nv1.2.3-rc.3\\n"\n'
            )
            gh.chmod(0o755)
            git.chmod(0o755)
            environment = dict(
                os.environ,
                PATH=str(binary) + os.pathsep + os.environ["PATH"],
                RUNNER_TEMP=str(root),
                GITHUB_REPOSITORY="loupistai/loupist",
                GITHUB_REF_NAME="v1.2.3-rc.2",
                RELEASE_VERSION="1.2.3-rc.2",
                PRERELEASE="true",
                RELEASE_CHANNEL="beta",
            )
            result = subprocess.run(
                ["bash", "-c", body],
                cwd=ROOT,
                env=environment,
                capture_output=True,
                text=True,
            )
            self.assertNotEqual(result.returncode, 0)
            self.assertIn("above every published RC", result.stderr)
            self.assertFalse((root / "published").exists())

    def test_stable_clean_vm_requires_signed_upgrade_and_both_checks(self):
        module = runpy.run_path(str(SCRIPTS / "release-qualification.py"))
        approved = module["stable_vm_approved"]
        validate = module["validate_methods"]
        update = "candidate-in-virtual-machine"
        product = "clean-virtual-machine"
        for candidate, predecessor in [
            ("v0.2.0", "v0.1.13"),
            ("v0.2.1", "v0.2.0"),
            ("v1.0.0", "v1.0.0-rc.2"),
        ]:
            self.assertTrue(approved(candidate, predecessor, "developer-id"))
        for args in [
            ("v0.2.1", "v0.2.2", "developer-id"),
            ("v0.2.1", "v0.2.1", "developer-id"),
            ("v0.2.1", "v0.2.0-rc.1", "developer-id"),
            ("v0.2.01", "v0.2.0", "developer-id"),
            ("v0.2.1", "main", "developer-id"),
            ("v0.2.0", "v0.1.13", "self-signed"),
        ]:
            with self.subTest(args=args):
                self.assertFalse(approved(*args))
                with self.assertRaises(RuntimeError):
                    validate("stable", update, product, "None.", allow_stable_vm=False)
        validate("stable", update, product, "None.", allow_stable_vm=True)
        with self.assertRaises(RuntimeError):
            validate("stable", update, product, "", allow_stable_vm=True)
        for pair in [
            (update, "separate-user-account"),
            ("not-performed-on-candidate", product),
        ]:
            with self.assertRaises(RuntimeError):
                validate("stable", *pair, "Absent coverage.", allow_stable_vm=True)

    def test_staged_migration_records_the_outstanding_public_upgrade(self):
        module = runpy.run_path(str(SCRIPTS / "release-qualification.py"))
        method = "staged-signed-migration"
        validate = module["validate_methods"]
        validate(
            "stable",
            method,
            "clean-virtual-machine",
            "Public update pending.",
            allow_stable_vm=True,
        )
        for channel, product, disclosure, approved in [
            ("stable", "clean-virtual-machine", "", True),
            ("stable", "clean-virtual-machine", "Pending.", False),
            ("stable", "not-performed", "Pending.", True),
            ("beta", "clean-virtual-machine", "Pending.", True),
        ]:
            with self.assertRaises(RuntimeError):
                validate(channel, method, product, disclosure, allow_stable_vm=approved)
        result = module["check_result"](
            method, "https://example.org/migration", "a" * 64
        )
        self.assertEqual(result["result"], "staged_migration_passed")
        self.assertEqual(result["public_native_update"], "pending")

    def test_qualification_ref_resolves_only_one_sealed_product(self):
        head = subprocess.check_output(
            ["git", "rev-parse", "HEAD"], cwd=ROOT, text=True
        ).strip()
        control = "v0.2.0-qualification.1"
        source = "8494aabd7d5b4364ab2d4521a934de12823a7478"
        tag_object = "10707f905b4b43196c9414639632029a1819ccb4"
        with tempfile.TemporaryDirectory() as directory:
            client = Path(directory) / "gh"
            client.write_text(
                '#!/bin/sh\ncase "$2" in\n'
                f"repos/loupistai/loupist/git/ref/tags/v0.2.0) echo 'tag {tag_object}';;\n"
                f'repos/loupistai/loupist/git/tags/{tag_object}) echo "$TEST_PRODUCT_SHA";;\n'
                "*) exit 1;;\nesac\n"
            )
            client.chmod(0o755)
            env = dict(
                os.environ,
                PATH=directory + os.pathsep + os.environ["PATH"],
                GITHUB_REPOSITORY="loupistai/loupist",
                GITHUB_REF_TYPE="tag",
                GITHUB_REF_NAME=control,
                GITHUB_REF="refs/tags/" + control,
                GITHUB_SHA=head,
                CANDIDATE_TAG="v0.2.0",
                PREDECESSOR_TAG="v0.1.13",
                RELEASE_RUN_ID="47577152752",
                RELEASE_ID="470734010",
                UPDATE_METHOD="staged-signed-migration",
                PRODUCT_METHOD="clean-virtual-machine",
                CANDIDATE_SEAL="5864fa275e9d2ef1a38a04bbdfad98787da4abf10abcf07276bdb15bbf3ced03",
                TEST_PRODUCT_SHA=source,
            )

            def resolve(**changes):
                return subprocess.run(
                    ["bash", str(SCRIPTS / "qualification-source.sh")],
                    cwd=ROOT,
                    env={**env, **changes},
                    text=True,
                    capture_output=True,
                )

            self.assertEqual(resolve().stdout.strip(), source)
            for key in (
                "CANDIDATE_TAG",
                "PREDECESSOR_TAG",
                "RELEASE_RUN_ID",
                "RELEASE_ID",
                "CANDIDATE_SEAL",
                "PRODUCT_METHOD",
                "UPDATE_METHOD",
                "TEST_PRODUCT_SHA",
                "GITHUB_REF",
                "GITHUB_REF_TYPE",
                "GITHUB_REPOSITORY",
            ):
                with self.subTest(key=key):
                    self.assertNotEqual(resolve(**{key: "wrong"}).returncode, 0)
            regular = {
                "GITHUB_REF_NAME": "v0.2.2",
                "GITHUB_REF": "refs/tags/v0.2.2",
                "CANDIDATE_TAG": "v0.2.2",
            }
            for method in ("candidate-in-virtual-machine", "staged-signed-migration"):
                result = resolve(**regular, UPDATE_METHOD=method)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(result.stdout.strip(), head)

    def test_beta_omissions_require_whole_disclosure_line_and_cannot_be_empty(self):
        module = runpy.run_path(str(SCRIPTS / "release-qualification.py"))
        validate = module["validate_methods"]
        normalize = module["normalized_disclosure"]
        with self.assertRaises(RuntimeError):
            validate(
                "beta", "candidate-on-isolated-machine", "clean-isolated-machine", ""
            )
        with self.assertRaises(RuntimeError):
            validate(
                "beta",
                "candidate-on-isolated-machine",
                "clean-isolated-machine",
                "- Not checked:",
            )
        self.assertEqual(
            normalize("- Not checked:  Candidate update  was omitted. "),
            normalize("Candidate update was omitted."),
        )
        self.assertNotEqual(normalize("a"), normalize("Beta candidate accepted"))
        self.assertNotEqual(
            normalize("Candidate update was omitted."),
            normalize("Only part: Candidate update was omitted."),
        )

    def test_release_guards_use_mounted_app_and_real_host_entrypoint(self):
        # Security invariants: release preflight must reach the app's release-only gate.
        workflow = (ROOT / ".github/workflows/release.yml").read_text()
        self.assertIn('--app "$MOUNTED_APP" --dmg "$DMG"', workflow)
        self.assertIn("--require-distribution-trust", workflow)
        self.assertIn("'true' && 1 || 14", workflow)
        for step in workflow.split("\n      - "):
            retention = re.search(r"retention-days: (.+)", step)
            if retention:
                if "if: needs.validate.outputs.dry_run == 'true'" in step:
                    self.assertEqual(retention[1], "1")
                else:
                    self.assertIn("'true' && 1 || 14", retention[1])
        self.assertIn("macos_release_signing.py compare-reports", workflow)
        self.assertIn(
            "--expected signing-report.json --actual mounted-signing-report.json",
            workflow,
        )
        checker = (SCRIPTS / "check-macos-app-bundle.sh").read_text()
        self.assertIn('"$MACOS_DIR/loupist" --check-bundled-helpers', checker)
        qualification = (
            ROOT / ".github/workflows/release-qualification.yml"
        ).read_text()
        native = qualification.split("\n  platform-preflight:\n", 1)[1].split(
            "\n  promote:\n", 1
        )[0]
        promotion = qualification.split("\n  promote:\n", 1)[1]
        self.assertIn("contents: read", native)
        self.assertNotIn("contents: write", native)
        self.assertNotIn("id-token: write", qualification)
        self.assertNotIn("secrets.", qualification)
        self.assertIn("environment: stable-release", promotion)
        self.assertIn("contents: write", promotion)
        self.assertIn("group: loupist-stable-promotion", promotion)
        self.assertIn("cancel-in-progress: false", promotion)
        self.assertNotIn("gh release upload", promotion)
        self.assertFalse((ROOT / ".github/workflows/promote-release.yml").exists())
        self.assertIn('"$APP/Contents/MacOS/loupist" --check-bundled-helpers', native)
        source = (
            (ROOT / "apps/loupist/src-tauri/src/lib.rs")
            .read_text()
            .split("pub fn run() {", 1)[1]
        )
        self.assertLess(
            source.index("bundle_self_test::requested"),
            source.index(" = app_context();"),
        )
        self.assertLess(
            source.index("bundle_self_test::requested"),
            source.index("tauri::Builder::default()"),
        )
        module = (ROOT / "apps/loupist/src-tauri/src/lib.rs").read_text()
        guard = '#[cfg(any(target_os = "macos", all(windows, feature = "windows-distribution")))]'
        self.assertIn(f"{guard}\nmod bundle_self_test;", module)
        self.assertIn(
            f"{guard}\n    if let Some(result) = bundle_self_test::requested", source
        )
        trust = (ROOT / "apps/loupist/src-tauri/src/fs/artifact_trust.rs").read_text()
        preflight = (
            ROOT / "apps/loupist/src-tauri/src/bundle_self_test.rs"
        ).read_text()
        self.assertIn(".permissions(std::fs::Permissions::from_mode(0o700))", trust)
        self.assertIn('private_temporary_directory("loupist-signature-")', trust)
        self.assertIn(
            'private_temporary_directory("loupist-helper-preflight-")', preflight
        )
        for name in (
            "Build and sign unnotarized Loupist",
            "Sign the packaged Developer ID updater",
        ):
            step = workflow.split("      - name: " + name + "\n", 1)[1].split(
                "\n      - ", 1
            )[0]
            self.assertIn(
                "TAURI_SIGNING_PRIVATE_KEY: ${{ secrets.LOUPIST_TAURI_SIGNING_PRIVATE_KEY }}",
                step,
            )
        for name in (
            "Stage and sign sidecars and OpenBB runtime",
            "Configure embedded updater",
            "Build the Developer ID app bundle",
            "Sign and package the app and disk image",
            "Verify signatures, notarization, and updater artifacts",
        ):
            step = workflow.split("      - name: " + name + "\n", 1)[1].split(
                "\n      - ", 1
            )[0]
            self.assertNotIn("TAURI_SIGNING_PRIVATE_KEY:", step)
            self.assertNotIn("LOUPIST_CERTIFICATE:", step)
            self.assertNotIn("APPLE_PASSWORD:", step)


if __name__ == "__main__":
    unittest.main()

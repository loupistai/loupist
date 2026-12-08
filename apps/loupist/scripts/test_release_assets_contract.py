#!/usr/bin/env python3
"""Exercise the release asset assembly contract with disposable fixtures."""

from __future__ import annotations

import hashlib
import json
import os
import runpy
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from release_asset_contract import (  # noqa: E402
    canonical_asset_names,
    download_aliases,
    updater_artifact_names,
)
from test_release_workflow_shell import QUALIFICATION, shell_step  # noqa: E402

SCRIPTS = Path(__file__).resolve().parent
VERSION = "0.0.1"
TAG = f"v{VERSION}"
REPOSITORY = "loupistai/loupist"
COMMIT = "0123456789abcdef0123456789abcdef01234567"
RELEASE = ["--version", VERSION, "--tag", TAG, "--repository", REPOSITORY]
DMG = f"Loupist-{VERSION}-aarch64-apple-darwin.dmg"
WINDOWS = f"Loupist-{VERSION}-x86_64-pc-windows-msvc-setup.exe"
UPDATER = f"Loupist-{VERSION}-darwin-aarch64.app.tar.gz"
QUALIFY = ["--candidate-tag", TAG, "--repository", REPOSITORY]
QUALIFY += ["--source-commit", COMMIT, "--release-id", "99", "--workflow-run-id", "100"]


def sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def write_json(path: Path, value: object) -> None:
    path.write_text(
        json.dumps(value, ensure_ascii=False, indent=2, sort_keys=True) + "\n"
    )


class ReleaseAssetsContractTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.assets = self.root / "release-assets"
        self.profile = self.root / "profile.json"
        profile = json.loads((SCRIPTS.parent / "release-profile.json").read_text())
        profile["channel"] = "stable"
        profile["macos_signing"].update(
            mode="self-signed",
            team_id=None,
            certificate_common_name="Fixture",
            certificate_sha1="A" * 40,
            certificate_sha256="B" * 64,
        )
        write_json(self.profile, profile)
        signing = {
            "mode": "self-signed",
            "notarized": False,
            "team_id": None,
            "certificate_sha256": profile["macos_signing"]["certificate_sha256"],
            "designated_requirement": 'identifier "com.monarchjuno.loupist" and certificate root = H"'
            + profile["macos_signing"]["certificate_sha1"]
            + '"',
        }
        self.report = self.root / "signing-report.json"
        write_json(
            self.report,
            {"macos_signing": signing, "updater_public_key": "fixture updater key"},
        )

    def script(self, name: str, *arguments: str, ok: bool = True):
        if name == "finalize-release-assets.py":
            arguments = (*arguments, "--signing-report", self.report)
        if name == "release-qualification.py" and arguments[0] in {"write", "verify"}:
            arguments = (*arguments, "--profile", self.profile)
            if arguments[0] == "write":
                arguments = (
                    *arguments,
                    "--windows-installer-sha256",
                    sha256(self.assets / WINDOWS),
                    "--windows-product-acceptance-evidence-url",
                    "https://example.com/windows",
                )
            if arguments[0] == "write" and "--update-check" not in arguments:
                arguments = (
                    *arguments,
                    "--update-check",
                    "candidate-on-isolated-machine",
                    "--product-acceptance",
                    "clean-isolated-machine",
                )
        completed = subprocess.run(
            [
                sys.executable,
                *(["-I"] if name == "verify-release-assets.py" else []),
                str(SCRIPTS / name),
                *map(str, arguments),
            ],
            check=False,
            text=True,
            capture_output=True,
        )
        if ok:
            self.assertEqual(completed.returncode, 0, completed.stderr)
        return completed

    def refused(self, message: str, name: str, *arguments: str) -> None:
        completed = self.script(name, *arguments, ok=False)
        self.assertNotEqual(completed.returncode, 0)
        self.assertIn(message, completed.stderr)

    def assemble(self) -> Path:
        self.assets.mkdir()
        for name, contents in {
            DMG: b"fixture dmg\n",
            WINDOWS: b"fixture Windows NSIS installer\n",
            f"{WINDOWS}.sig": b"fixture Windows signature\n",
            UPDATER: b"fixture mac updater\n",
            f"{UPDATER}.sig": b"fixture mac signature\n",
            f"Loupist-{VERSION}.spdx.json": b'{"spdxVersion": "SPDX-2.3"}',
        }.items():
            (self.assets / name).write_bytes(contents)
        manifest = ["--output", self.assets / "latest.json"]
        self.script(
            "generate-update-manifest.py",
            *RELEASE,
            *["--pub-date", "2026-08-25T00:00:00Z", "--assets", self.assets],
            *manifest,
        )
        self.script(
            "finalize-release-assets.py",
            *RELEASE,
            *["--source-commit", COMMIT, "--workflow-run-id", "42"],
            *["--macos-bundle-version", "17", "--assets", self.assets],
        )
        return self.assets

    def rewrite_checksums(self) -> None:
        names = sorted(p.name for p in self.assets.iterdir() if p.name != "SHA256SUMS")
        sums = "".join(f"{sha256(self.assets / name)}  {name}\n" for name in names)
        (self.assets / "SHA256SUMS").write_text(sums)

    def test_shared_vocabulary_matches_the_published_asset_contract(self) -> None:
        spdx = f"Loupist-{VERSION}.spdx.json"
        expected = [
            DMG,
            UPDATER,
            f"{UPDATER}.sig",
            spdx,
            "latest.json",
            WINDOWS,
            f"{WINDOWS}.sig",
        ]
        self.assertEqual(canonical_asset_names(VERSION), expected)
        self.assertEqual(
            updater_artifact_names(VERSION),
            {"darwin-aarch64": UPDATER, "windows-x86_64": WINDOWS},
        )
        aliases = {
            "Loupist-macOS-arm64.dmg": DMG,
            "Loupist-Windows-x64-setup.exe": WINDOWS,
        }
        self.assertEqual(download_aliases(VERSION), aliases)

    def test_attestation_gate_accepts_the_assembled_set_only(self) -> None:
        assets = self.assemble()
        stub = self.root / "bin"
        stub.mkdir()
        gh = stub / "gh"
        gh.write_text("#!/bin/sh\nexit 0\n")
        gh.chmod(0o755)
        env = os.environ.copy()
        env["PATH"] = f"{stub}{os.pathsep}{env.get('PATH', '')}"

        def gate() -> subprocess.CompletedProcess[str]:
            return subprocess.run(
                [
                    "bash",
                    str(SCRIPTS / "verify-release-attestations.sh"),
                    str(assets),
                    REPOSITORY,
                    COMMIT,
                    f"refs/tags/{TAG}",
                ],
                check=False,
                capture_output=True,
                text=True,
                env=env,
            )

        accepted = gate()
        self.assertEqual(accepted.returncode, 0, accepted.stderr)
        extra = assets / "Loupist-extra.bin"
        extra.write_bytes(b"extra\n")
        rejected = gate()
        self.assertNotEqual(rejected.returncode, 0)
        self.assertIn("Closed release set", rejected.stderr)
        extra.unlink()
        self.assertEqual(gate().returncode, 0)
        latest = assets / "latest.json"
        displaced = assets / "latest-wrong.json"
        latest.rename(displaced)
        renamed = gate()
        self.assertNotEqual(renamed.returncode, 0)
        self.assertIn("Closed release set", renamed.stderr)
        displaced.rename(latest)
        self.assertEqual(gate().returncode, 0)

    def test_prepare_normalizes_macos_and_windows_bundle_outputs(self) -> None:
        bundles = {
            "macos": {
                "dmg/fixture.dmg": b"dmg",
                "macos/fixture.app.tar.gz": b"updater",
                "macos/fixture.app.tar.gz.sig": b"signature",
            },
            "windows": {
                "nsis/fixture-setup.exe": b"installer",
                "nsis/fixture-setup.exe.sig": b"windows signature",
            },
        }
        windows = f"Loupist-{VERSION}-x86_64-pc-windows-msvc-setup.exe"
        expected = {
            "macos": set(canonical_asset_names(VERSION)[:3]),
            "windows": {windows, f"{windows}.sig"},
        }
        for platform, files in bundles.items():
            bundle, output = self.root / f"{platform}-bundle", self.root / platform
            for name, contents in files.items():
                (bundle / name).parent.mkdir(parents=True, exist_ok=True)
                (bundle / name).write_bytes(contents)
            self.script(
                "prepare-release-assets.py",
                *["--platform", platform, "--version", VERSION],
                *["--bundle-root", bundle, "--output", output],
            )
            names = {path.name for path in output.iterdir()}
            self.assertEqual(names, expected[platform])

    def test_complete_candidate_verifies_and_serves_only_updater_assets(self) -> None:
        assets = self.assemble()
        self.script(
            "verify-release-assets.py",
            *RELEASE,
            "--source-commit",
            COMMIT,
            "--assets",
            assets,
        )
        manifest = json.loads((assets / "latest.json").read_text())
        self.assertEqual(manifest["version"], VERSION)
        self.assertEqual(
            set(manifest["platforms"]), {"darwin-aarch64", "windows-x86_64"}
        )
        signature = manifest["platforms"]["darwin-aarch64"]["signature"]
        self.assertEqual(signature, "fixture mac signature")
        self.assertEqual(
            manifest["platforms"]["windows-x86_64"],
            {
                "url": f"https://github.com/{REPOSITORY}/releases/download/{TAG}/{WINDOWS}",
                "signature": "fixture Windows signature",
            },
        )
        metadata = json.loads((assets / "RELEASE-METADATA.json").read_text())
        self.assertEqual(metadata["source_commit"], COMMIT)
        self.assertEqual(metadata["macos_bundle_version"], "17")
        alias = (assets / "Loupist-macOS-arm64.dmg").read_bytes()
        self.assertEqual(alias, (assets / DMG).read_bytes())
        self.assertEqual(
            (assets / "Loupist-Windows-x64-setup.exe").read_bytes(),
            (assets / WINDOWS).read_bytes(),
        )
        server = runpy.run_path(str(SCRIPTS / "serve-update-candidate.py"))
        prefix, resolved = f"/{REPOSITORY}/releases", assets.resolve()
        self.assertEqual(
            server["routes"](assets, REPOSITORY),
            {
                f"{prefix}/latest/download/latest.json": resolved / "latest.json",
                f"{prefix}/download/{TAG}/{UPDATER}": resolved / UPDATER,
                f"{prefix}/download/{TAG}/{WINDOWS}": resolved / WINDOWS,
            },
        )

    def test_verifier_rejects_changed_asset_sets_and_tampered_updater_urls(
        self,
    ) -> None:
        verify = ["verify-release-assets.py", *RELEASE, "--assets", self.assets]
        for mutation in (
            "missing macos signature",
            "missing windows installer",
            "missing windows signature",
            "extra windows installer",
        ):
            with self.subTest(mutation):
                self.assemble()
                if mutation == "missing macos signature":
                    (self.assets / f"{UPDATER}.sig").unlink()
                elif mutation == "missing windows signature":
                    (self.assets / f"{WINDOWS}.sig").unlink()
                elif mutation == "missing windows installer":
                    (self.assets / WINDOWS).unlink()
                else:
                    (self.assets / "Loupist-Windows-x64.exe").write_bytes(b"x")
                self.rewrite_checksums()
                self.refused("release asset set differs", *verify)
                for path in self.assets.iterdir():
                    path.unlink()
                self.assets.rmdir()
        self.assemble()
        manifest_path = self.assets / "latest.json"
        manifest = json.loads(manifest_path.read_text())
        url = "https://example.invalid/incorrect-updater.tar.gz"
        manifest["platforms"]["windows-x86_64"]["url"] = url
        write_json(manifest_path, manifest)
        metadata_path = self.assets / "RELEASE-METADATA.json"
        metadata = json.loads(metadata_path.read_text())
        metadata["artifacts"]["latest.json"]["sha256"] = sha256(manifest_path)
        write_json(metadata_path, metadata)
        self.rewrite_checksums()
        message = "updater manifest URLs or signatures do not match the assets"
        self.refused(message, *verify, "--source-commit", COMMIT)

    def test_qualification_receipt_seals_the_verified_candidate_set(self) -> None:
        metadata = ["--release-metadata", self.assemble() / "RELEASE-METADATA.json"]
        receipt = self.root / "qualification.json"
        qualification = "release-qualification.py"
        digest = self.script(qualification, "digest", *metadata).stdout.strip()
        acceptance = "https://evidence.example.test/macos-product-acceptance"
        self.script(
            qualification,
            *["write", *QUALIFY, *metadata, "--previous-tag", "v0.0.0"],
            *["--macos-evidence-url", "https://evidence.example.test/macos"],
            *["--macos-candidate-set-sha256", digest],
            *["--macos-product-acceptance-evidence-url", acceptance],
            *["--output", receipt],
        )
        sealed = json.loads(receipt.read_text())
        self.assertEqual(sealed["qualified_predecessor_tag"], "v0.0.0")
        self.assertEqual(set(sealed["platforms"]), {"macos-aarch64"})
        self.assertEqual(
            sealed["product_acceptance"]["macos-aarch64"],
            {
                "method": "clean-isolated-machine",
                "result": "passed",
                "evidence_url": acceptance,
                "candidate_set_sha256": digest,
            },
        )
        verify = [qualification, "verify", *QUALIFY, *metadata, "--receipt", receipt]
        self.script(*verify)
        windows = sealed["product_acceptance"]["windows-x64"]
        self.assertEqual(windows["sha256"], sha256(self.assets / WINDOWS))
        windows["sha256"] = "0" * 64
        write_json(receipt, sealed)
        self.refused("Windows installer digest", *verify)
        windows["sha256"] = sha256(self.assets / WINDOWS)
        sealed["product_acceptance"]["macos-aarch64"]["candidate_set_sha256"] = "0" * 64
        write_json(receipt, sealed)
        self.refused("product acceptance candidate-set digest", *verify)

    def test_stable_vm_receipt_binds_disclosure_evidence_and_candidate(self):
        profile = json.loads(self.profile.read_text())
        team = "ABCDE12345"
        profile["macos_signing"].update(mode="developer-id", team_id=team)
        write_json(self.profile, profile)
        report = json.loads(self.report.read_text())
        report["macos_signing"].update(
            mode="developer-id",
            team_id=team,
            notarized=True,
            designated_requirement=(
                'identifier "com.monarchjuno.loupist" and anchor apple generic and '
                "certificate 1[field.1.2.840.113635.100.6.2.6] and "
                "certificate leaf[field.1.2.840.113635.100.6.1.13] and "
                f"certificate leaf[subject.OU] = {team}"
            ),
        )
        write_json(self.report, report)
        assets = self.assemble()
        metadata = ["--release-metadata", assets / "RELEASE-METADATA.json"]
        receipt = self.root / "qualification.json"
        digest = sha256(assets / "SHA256SUMS")
        verify = [
            "release-qualification.py",
            "verify",
            *QUALIFY,
            *metadata,
            "--receipt",
            receipt,
        ]
        for method, disclosure in [
            ("candidate-in-virtual-machine", "None."),
            ("staged-signed-migration", "Public native update pending."),
        ]:
            with self.subTest(method=method):
                self.script(
                    "release-qualification.py",
                    "write",
                    *QUALIFY,
                    *metadata,
                    "--previous-tag",
                    "v0.0.0",
                    "--update-check",
                    method,
                    "--product-acceptance",
                    "clean-virtual-machine",
                    "--unperformed-checks",
                    disclosure,
                    "--macos-evidence-url",
                    "https://example.org/update",
                    "--macos-product-acceptance-evidence-url",
                    "https://example.org/install",
                    "--macos-candidate-set-sha256",
                    digest,
                    "--output",
                    receipt,
                )
                self.script(*verify)
                sealed = json.loads(receipt.read_text())
                update = sealed["platforms"]["macos-aarch64"]
                for key, value, message in [
                    ("candidate_set_sha256", "0" * 64, "candidate-set digest"),
                    (
                        "evidence_url",
                        "https://user@example.org/update",
                        "credential-free",
                    ),
                ]:
                    write_json(
                        receipt,
                        {
                            **sealed,
                            "platforms": {"macos-aarch64": {**update, key: value}},
                        },
                    )
                    self.refused(message, *verify)
                write_json(receipt, {**sealed, "unperformed_checks": ""})
                self.refused(
                    "disclosure"
                    if method == "staged-signed-migration"
                    else "unperformed checks",
                    *verify,
                )

    def test_promotion_verifies_qualification_and_live_product_refs(self) -> None:
        text = QUALIFICATION.split("\n  promote:\n", 1)[1]
        self.assertIn(
            'test "$(bash apps/loupist/scripts/qualification-source.sh)" = "$SOURCE_COMMIT"',
            text,
        )
        self.assertIn('PRODUCT_REF="refs/tags/$CANDIDATE_TAG"', text)
        self.assertIn('test "$PINNED_SHA" = "$SOURCE_COMMIT"', text)

    @unittest.skipUnless(shutil.which("jq"), "jq is installed on Actions runners")
    def test_promotion_publishes_only_the_verified_live_draft(self) -> None:
        assets = self.assemble()
        profile = json.loads(self.profile.read_text())
        profile["channel"] = "beta"
        write_json(self.profile, profile)
        local_app = self.root / "apps/loupist"
        local_app.mkdir(parents=True)
        (local_app / "scripts").symlink_to(SCRIPTS)
        shutil.copyfile(self.profile, local_app / "release-profile.json")
        receipts = self.root / "qualification"
        meta = assets / "RELEASE-METADATA.json"
        self.script(
            "release-qualification.py",
            "write",
            *QUALIFY,
            "--previous-tag",
            f"{TAG}-rc.1",
            "--release-metadata",
            meta,
            "--macos-candidate-set-sha256",
            sha256(assets / "SHA256SUMS"),
            "--macos-evidence-url",
            "https://example.com/update",
            "--macos-product-acceptance-evidence-url",
            "https://example.com/acceptance",
            "--unperformed-checks",
            "None.",
            "--output",
            receipts / "qualification.json",
        )
        draft = {
            "id": 99,
            "tag_name": TAG,
            "draft": True,
            "prerelease": False,
            "published_at": None,
            "name": "Loupist 0.0.1 (Beta)",
            "body": "- Not checked: None.",
            "assets": [
                {
                    "name": path.name,
                    "state": "uploaded",
                    "size": path.stat().st_size,
                    "digest": f"sha256:{sha256(path)}",
                }
                for path in assets.iterdir()
            ],
        }
        predecessor = {
            "tag_name": f"{TAG}-rc.1",
            "draft": False,
            "published_at": "2026-08-24T00:00:00Z",
        }
        fake_bin = self.root / "bin"
        fake_bin.mkdir()
        (fake_bin / "gh").write_text(
            """#!/bin/bash
set -eu
case "$*" in
  *'/releases?per_page=100') cat "$RUNNER_TEMP/releases.fixture" ;;
  'release download '*) cp -R "$RUNNER_TEMP/release-assets" candidate-assets
    case "$SCENARIO" in
      modified) echo changed >> candidate-assets/latest.json ;;
      missing) rm candidate-assets/latest.json ;;
      extra) touch candidate-assets/extra ;;
    esac ;;
  'attestation verify '*) test "$SCENARIO" != denied-provenance ;;
  'api --include '*'/releases/latest')
    if [[ "$SCENARIO" == unauthorized ]]; then
      printf 'HTTP/2 403 Forbidden\\n'; exit 1
    fi
    printf 'HTTP/2 404 Not Found\\n'; exit 1 ;;
  'api '*'/releases/99') cat "$RUNNER_TEMP/draft.fixture" ;;
  'api --method PATCH /repos/loupistai/loupist/releases/99 -f tag_name=v0.0.1 -F draft=false -f make_latest=true')
    touch "$RUNNER_TEMP/mutated"
    cat "$RUNNER_TEMP/published.fixture" ;;
  'release verify '*|'release verify-asset '*) test -e "$RUNNER_TEMP/mutated" ;;
  'api '*'/releases/latest --jq '*) printf '99\\tv0.0.1\\ttrue\\n' ;;
  *) echo "Unexpected gh command: $*" >&2; exit 2 ;;
esac
"""
        )
        (fake_bin / "curl").write_text(
            '#!/bin/bash\ncp "$RUNNER_TEMP/release-assets/latest.json" "${@: -1}"\n'
        )
        for command in fake_bin.iterdir():
            command.chmod(0o755)
        script = shell_step(
            QUALIFICATION, "Verify the live draft and publish the qualified bytes"
        )
        write_json(
            self.root / "published.fixture",
            {**draft, "draft": False, "published_at": "2026-08-25T00:00:00Z"},
        )
        expected_failures = (
            "modified",
            "missing",
            "extra",
            "denied-provenance",
            "retired-predecessor",
            "unauthorized",
            "changed-omissions",
            "wrong-release",
            "already-published",
            "live-digest-changed",
        )
        summary = self.root / "summary"
        for scenario in (*expected_failures, "qualified"):
            with self.subTest(scenario=scenario):
                current = dict(draft)
                prior = dict(predecessor)
                if scenario == "wrong-release":
                    current["id"] = 100
                if scenario == "changed-omissions":
                    current["body"] = "- Not checked: Update omitted."
                if scenario == "already-published":
                    current["draft"] = False
                if scenario == "retired-predecessor":
                    prior["draft"] = True
                if scenario == "live-digest-changed":
                    current["assets"] = [
                        {**asset, "digest": "sha256:" + "0" * 64}
                        for asset in draft["assets"]
                    ]
                write_json(self.root / "releases.fixture", [[prior], [current]])
                write_json(self.root / "draft.fixture", current)
                result = subprocess.run(
                    ["bash", "-c", script],
                    cwd=self.root,
                    capture_output=True,
                    text=True,
                    env={
                        **os.environ,
                        "PATH": f"{fake_bin}{os.pathsep}{os.environ['PATH']}",
                        "RUNNER_TEMP": str(self.root),
                        "GITHUB_STEP_SUMMARY": str(summary),
                        "GITHUB_REPOSITORY": REPOSITORY,
                        "GITHUB_RUN_ID": "100",
                        "GITHUB_RUN_ATTEMPT": "2",
                        "CANDIDATE_TAG": TAG,
                        "SOURCE_COMMIT": COMMIT,
                        "RELEASE_ID": "99",
                        "RELEASE_VERSION": VERSION,
                        "RELEASE_RUN_ID": "42",
                        "SCENARIO": scenario,
                        "PREDECESSOR_TAG": f"{TAG}-rc.1",
                    },
                )
                accepted = scenario == "qualified"
                self.assertEqual(result.returncode == 0, accepted, result.stderr)
                self.assertEqual(
                    (self.root / "mutated").exists(), accepted, result.stderr
                )
                if accepted:
                    self.assertEqual(result.stderr, "")
                    receipt = (receipts / "qualification.json").read_text()
                    self.assertIn(f"```json\n{receipt}```\n", summary.read_text())
                    self.assertEqual(
                        json.loads(receipt)["qualification_workflow_run_id"], "100"
                    )
                candidate = self.root / "candidate-assets"
                if candidate.exists():
                    shutil.rmtree(candidate)

    def test_stable_qualification_sequence_requires_latest_after_first_release(
        self,
    ) -> None:
        def sequence(previous: str, latest: str) -> list[str]:
            return [
                "release-qualification.py",
                "sequence",
                "--candidate-tag",
                "v0.0.1",
            ] + [
                "--previous-tag",
                previous,
                "--latest-stable-tag",
                latest,
            ]

        self.script(*sequence("v0.0.1-rc.1", ""))
        self.script(*sequence("v0.0.0", "v0.0.0"))
        self.refused(
            "must qualify from its matching published RC", *sequence("v0.0.0", "")
        )
        message = "must start from the current Latest release"
        self.refused(message, *sequence("v0.0.1-rc.1", "v0.0.0"))
        self.refused("must be strictly newer", *sequence("v0.0.0", "v0.0.1"))

    def test_release_candidates_must_form_a_contiguous_update_line(self) -> None:
        published = self.root / "published-tags.txt"

        def rc_sequence(candidate: str, tags: list[str]) -> list[str]:
            published.write_text("\n".join(tags) + "\n")
            return ["release-qualification.py", "rc-sequence"] + [
                "--candidate-tag",
                candidate,
                "--published-tags",
                str(published),
            ]

        self.script(*rc_sequence("v1.2.3-rc.1", []))
        self.script(*rc_sequence("v1.2.3-rc.2", ["v1.2.3-rc.1", "v9.9.9-rc.7"]))
        for message, candidate, tags in (
            ("expected rc.2", "v1.2.3-rc.3", ["v1.2.3-rc.1"]),
            ("must be contiguous", "v1.2.3-rc.4", ["v1.2.3-rc.1", "v1.2.3-rc.3"]),
            ("after its matching stable", "v1.2.3-rc.1", ["v1.2.3"]),
            ("canonical", "v1.2.3-rc.0", []),
        ):
            with self.subTest(message):
                self.refused(message, *rc_sequence(candidate, tags))

    def test_signing_metadata_is_closed_and_dry_run_is_opt_in(self):
        assets = self.assemble()
        path = assets / "RELEASE-METADATA.json"
        original = json.loads(path.read_text())
        verify = ["verify-release-assets.py", *RELEASE, "--assets", assets]
        self.script(
            *verify,
            "--expected-certificate-sha256",
            original["macos_signing"]["certificate_sha256"],
        )
        self.refused("differs from", *verify, "--expected-certificate-sha256", "0" * 64)
        for mutation, message in [
            (lambda v: v.pop("macos_signing"), "schema"),
            (lambda v: v["macos_signing"].update(notarized=True), "no notarization"),
            (
                lambda v: v["macos_signing"].update(team_id="ABCDE12345"),
                "no notarization",
            ),
            (lambda v: v["macos_signing"].update(extra=True), "unexpected fields"),
            (lambda v: v["macos_signing"].update(mode="dry-run-ephemeral"), "dry-run"),
        ]:
            value = json.loads(json.dumps(original))
            mutation(value)
            write_json(path, value)
            self.rewrite_checksums()
            self.refused(message, *verify)
        self.script(*verify, "--allow-dry-run")
        write_json(path, original)
        self.rewrite_checksums()
        self.script(*verify, "--profile", self.profile)

    def test_burned_rc_tags_may_be_skipped_but_missing_or_published_tags_may_not(self):
        published = self.root / "published.txt"
        existing = self.root / "existing.txt"
        published.write_text("v1.2.3-rc.1\n")
        existing.write_text("v1.2.3-rc.1\nv1.2.3-rc.2\n")
        args = [
            "release-qualification.py",
            "rc-sequence",
            "--candidate-tag",
            "v1.2.3-rc.3",
            "--published-tags",
            published,
            "--existing-tags",
            existing,
        ]
        self.script(*args)
        existing.write_text("v9.9.9-rc.2\n")
        self.refused("expected rc.2", *args)
        published.write_text("v1.2.3-rc.3\n")
        self.refused("above every published", *args)

    def test_beta_qualification_records_omissions_and_requires_public_disclosure(self):
        assets = self.assemble()
        profile = json.loads(self.profile.read_text())
        profile["channel"] = "beta"
        write_json(self.profile, profile)
        metadata = ["--release-metadata", assets / "RELEASE-METADATA.json"]
        digest = self.script(
            "release-qualification.py", "digest", *metadata
        ).stdout.strip()
        receipt = self.root / "qualification.json"
        notes = self.root / "draft.json"
        omitted = "Candidate update not performed; substitute RC update in a separate account."
        args = [
            "release-qualification.py",
            "write",
            *QUALIFY,
            *metadata,
            "--previous-tag",
            "v0.0.1-rc.1",
            "--macos-candidate-set-sha256",
            digest,
            "--macos-product-acceptance-evidence-url",
            "https://example.test/acceptance",
            "--update-check",
            "not-performed-on-candidate",
            "--product-acceptance",
            "separate-user-account",
            "--output",
            receipt,
        ]
        self.refused("unperformed checks", *args)
        self.script(*args, "--unperformed-checks", omitted)
        value = json.loads(receipt.read_text())
        self.assertEqual(value["schema_version"], 3)
        self.assertEqual(value["platforms"]["macos-aarch64"]["result"], "not_performed")
        self.assertEqual(
            value["product_acceptance"]["macos-aarch64"]["result"], "passed"
        )
        verify = [
            "release-qualification.py",
            "verify",
            *QUALIFY,
            *metadata,
            "--receipt",
            receipt,
            "--release-json",
            notes,
        ]
        write_json(notes, {"name": "Loupist 0.0.1 (Beta)", "body": omitted})
        self.script(*verify)
        write_json(
            notes, {"name": "Loupist 0.0.1 (Beta)", "body": "Only part: " + omitted}
        )
        self.refused("whole unperformed_checks line", *verify)
        write_json(
            notes,
            {
                "name": "Loupist 0.0.1 (Beta)",
                "body": "- Not checked:  " + omitted.replace(" ", "  "),
            },
        )
        self.script(*verify)
        value["unperformed_checks"] = "a"
        write_json(receipt, value)
        write_json(
            notes,
            {"name": "Loupist 0.0.1 (Beta)", "body": "Beta candidate was accepted"},
        )
        self.refused("whole unperformed_checks line", *verify)
        value["unperformed_checks"] = omitted
        write_json(receipt, value)
        write_json(notes, {"name": "Loupist 0.0.1 (Beta)", "body": omitted})
        value["platforms"]["macos-aarch64"]["result"] = "passed"
        write_json(receipt, value)
        self.refused("differs from the recorded method", *verify)
        value["platforms"]["macos-aarch64"]["result"] = "not_performed"
        write_json(receipt, value)
        write_json(notes, {"name": "Loupist 0.0.1", "body": omitted})
        self.refused("end in (Beta)", *verify)
        write_json(
            notes, {"name": "Loupist 0.0.1 (Beta)", "body": "Checked everything"}
        )
        self.refused("verbatim", *verify)
        profile["channel"] = "stable"
        write_json(self.profile, profile)
        self.refused("stable channel", *args, "--unperformed-checks", omitted)


if __name__ == "__main__":
    unittest.main()

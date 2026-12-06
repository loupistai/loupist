#!/usr/bin/env python3
"""Release-note extraction for the static updater manifest."""

from __future__ import annotations

import json
import runpy
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path


SCRIPTS = Path(__file__).resolve().parent
ROOT = SCRIPTS.parents[2]
GENERATOR = SCRIPTS / "generate-update-manifest.py"
VERSION = "0.1.9"
REPOSITORY = "loupistai/loupist"
COMMIT = "0123456789abcdef0123456789abcdef01234567"
DATED = """# Changelog

## 0.1.9 - 2026-11-29

**Memory upgrade.** This prose is not a highlight.

- See [prices](https://example.invalid/prices) and **1-year** charts with `as of`.
- Second highlight that wraps
  onto the next line.
- Third highlight from ![chart](https://example.invalid/chart.png).
- Fourth highlight.
- Fifth highlight.
- Sixth highlight should not be included.

How this release was measured. Not a bullet.

### Known limits

- A corrected figure can appear as a disagreement.

## 0.1.8 - 2026-11-28

- Older release highlight.
"""


def load():
    return runpy.run_path(str(GENERATOR))


class UpdateManifestNotesTest(unittest.TestCase):
    def setUp(self) -> None:
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        self.module = load()

    def notes_from(self, changelog: str, version: str = VERSION) -> str:
        return self.module["changelog_notes_from_text"](version, changelog)

    def test_dated_section_keeps_plain_highlights_within_the_cap(self) -> None:
        notes = self.notes_from(DATED)
        lines = notes.splitlines()
        limit = self.module["NOTES_CHAR_LIMIT"]
        self.assertLessEqual(len(notes), limit)
        self.assertEqual(len(lines), self.module["MAX_HIGHLIGHTS"])
        self.assertTrue(all(line.startswith("- ") for line in lines))
        self.assertEqual(
            lines[0],
            "- See prices and 1-year charts with as of.",
        )
        self.assertEqual(lines[1], "- Second highlight that wraps onto the next line.")
        self.assertEqual(lines[2], "- Third highlight from chart.")
        self.assertNotIn("**", notes)
        self.assertNotIn("`", notes)
        self.assertNotIn("](", notes)
        self.assertNotIn("Sixth", notes)
        self.assertNotIn("Known limits", notes)
        self.assertNotIn("disagreement", notes)
        self.assertNotIn("Memory upgrade", notes)
        self.assertNotIn("Older release", notes)

    def test_inline_code_balanced_links_and_controls_stay_plain(self) -> None:
        changelog = (
            "## 0.1.9 - 2026-11-29\n\n"
            "- Call `__init__` and store `Vec<T>`.\n"
            "- See [the note](https://example.com/a_(b)/more) for details.\n"
            "- Hide \x00\x1b\u0085\u202e controls but keep\tnormal whitespace.\n"
        )
        notes = self.notes_from(changelog)
        self.assertEqual(
            notes,
            "\n".join(
                [
                    "- Call __init__ and store Vec<T>.",
                    "- See the note for details.",
                    "- Hide controls but keep normal whitespace.",
                ]
            ),
        )
        self.assertNotIn("/more)", notes)
        self.assertNotIn("\x00", notes)
        self.assertNotIn("\x1b", notes)
        self.assertNotIn("\u0085", notes)
        self.assertNotIn("\u202e", notes)

    def test_code_inside_links_and_emphasis_is_cleaned_across_the_span(self) -> None:
        marker = "\ue0000\ue001"
        changelog = (
            "## 0.1.9 - 2026-11-29\n\n"
            "- Read [`foo`](https://example.com/a_(b)/more).\n"
            "- *see `__init__` now*\n"
            f"- Literal {marker} and `{marker}` stay.\n"
            "- Store ``Vec<T>``.\n"
            "- Hide \x00\x1b\u0085\u202e controls.\n"
        )
        notes = self.notes_from(changelog)
        self.assertEqual(
            notes,
            "\n".join(
                [
                    "- Read foo.",
                    "- see __init__ now",
                    f"- Literal {marker} and {marker} stay.",
                    "- Store Vec<T>.",
                    "- Hide controls.",
                ]
            ),
        )
        self.assertNotIn("https://", notes)
        self.assertNotIn("/more)", notes)
        self.assertNotIn("*", notes)
        for banned in ("\x00", "\x1b", "\u0085", "\u202e"):
            self.assertNotIn(banned, notes)

    def test_private_use_text_and_double_backtick_spans_stay_literal(self) -> None:
        marker = "\ue0000\ue001"
        prose = f"Literal {marker} stays."
        coded = f"Code `{marker}` stays."
        typed = "Store ``Vec<T>`` and `` `foo` ``."
        changelog = f"## 0.1.9 - 2026-11-29\n\n- {prose}\n- {coded}\n- {typed}\n"
        notes = self.notes_from(changelog)
        self.assertEqual(
            notes,
            "\n".join(
                [
                    f"- Literal {marker} stays.",
                    f"- Code {marker} stays.",
                    "- Store Vec<T> and `foo`.",
                ]
            ),
        )

    def test_repository_changelog_extracts_the_019_section(self) -> None:
        changelog = ROOT / "CHANGELOG.md"
        text = changelog.read_text(encoding="utf-8")
        self.assertIn("## 0.1.9 - 2026-11-29\n", text)
        notes = self.module["changelog_notes"](VERSION, None)
        self.assertEqual(notes, self.module["changelog_notes"](VERSION, changelog))
        lines = notes.splitlines()
        self.assertGreaterEqual(len(lines), 1)
        self.assertLessEqual(len(lines), self.module["MAX_HIGHLIGHTS"])
        self.assertLessEqual(len(notes), self.module["NOTES_CHAR_LIMIT"])
        self.assertTrue(all(line.startswith("- ") for line in lines))
        self.assertIn("1-year charts", notes)
        self.assertNotIn("**", notes)
        self.assertNotIn("`", notes)
        self.assertNotIn("](", notes)
        self.assertNotIn("Known limits", notes)
        self.assertNotIn("Memory upgrade", notes)
        self.assertNotEqual(notes, f"Loupist {VERSION}")

    def test_missing_section_falls_back_to_the_version_label(self) -> None:
        self.assertEqual(self.notes_from(DATED, "0.2.0"), "Loupist 0.2.0")
        self.assertEqual(self.notes_from(DATED, "0.1.90"), "Loupist 0.1.90")
        self.assertEqual(
            self.notes_from("## 0.1.9\n\n- Missing the date suffix.\n"),
            "Loupist 0.1.9",
        )

    def test_empty_section_falls_back_to_the_version_label(self) -> None:
        empty = "## 0.1.9 - 2026-11-29\n\n**Memory upgrade.** No bullets.\n"
        self.assertEqual(self.notes_from(empty), "Loupist 0.1.9")
        unmarked = "## 0.1.9 - 2026-11-29\n\n- ****\n"
        self.assertEqual(self.notes_from(unmarked), "Loupist 0.1.9")
        unreleased = "## 0.1.10 - Unreleased\n"
        self.assertEqual(self.notes_from(unreleased, "0.1.10"), "Loupist 0.1.10")

    def test_unreleased_heading_still_supplies_its_bullets(self) -> None:
        changelog = "## 0.1.10 - Unreleased\n\n- One preview highlight.\n"
        self.assertEqual(
            self.notes_from(changelog, "0.1.10"),
            "- One preview highlight.",
        )

    def test_length_cap_drops_later_bullets(self) -> None:
        limit = self.module["NOTES_CHAR_LIMIT"]
        bullet = "word " * 80
        lines = ["## 0.1.9 - 2026-11-29", ""]
        lines.extend(f"- {bullet.strip()} {index}." for index in range(5))
        notes = self.notes_from("\n".join(lines))
        self.assertLessEqual(len(notes), limit)
        self.assertGreaterEqual(notes.count("\n") + 1, 1)
        self.assertLess(notes.count("\n") + 1, 5)
        self.assertNotIn("...", notes)
        self.assertTrue(notes.splitlines()[-1].endswith("."))

    def test_one_oversized_bullet_is_clipped_on_a_word_boundary(self) -> None:
        limit = self.module["NOTES_CHAR_LIMIT"]
        changelog = "## 0.1.9 - 2026-11-29\n\n- " + ("word " * 300)
        notes = self.notes_from(changelog)
        self.assertLessEqual(len(notes), limit)
        self.assertEqual(len(notes.splitlines()), 1)
        self.assertTrue(notes.startswith("- word"))
        self.assertTrue(notes.endswith("..."))
        self.assertNotIn("  ", notes)

    def test_missing_default_changelog_keeps_the_version_label(self) -> None:
        self.module["changelog_notes"].__globals__["ROOT"] = self.root
        self.assertEqual(self.module["changelog_notes"](VERSION, None), "Loupist 0.1.9")

    def test_explicit_missing_changelog_is_an_error(self) -> None:
        missing = self.root / "missing.md"
        with self.assertRaisesRegex(RuntimeError, "changelog not found"):
            self.module["changelog_notes"](VERSION, missing)

    def write_updater_artifacts(self, assets: Path, version: str) -> None:
        updater = assets / f"Loupist-{version}-darwin-aarch64.app.tar.gz"
        installer = assets / f"Loupist-{version}-x86_64-pc-windows-msvc-setup.exe"
        installer.write_bytes(b"fixture Windows installer\n")
        Path(f"{installer}.sig").write_text("fixture Windows signature\n")
        updater.write_bytes(b"fixture mac updater\n")
        Path(f"{updater}.sig").write_text("fixture mac signature\n", encoding="utf-8")

    def generate(self, assets: Path, version: str, changelog: Path | None = None):
        output = assets / "latest.json"
        command = [
            sys.executable,
            str(GENERATOR),
            "--version",
            version,
            "--tag",
            f"v{version}",
            "--repository",
            REPOSITORY,
            "--pub-date",
            "2026-11-29T00:00:00Z",
            "--assets",
            str(assets),
            "--output",
            str(output),
        ]
        if changelog is not None:
            command.extend(["--changelog", str(changelog)])
        completed = subprocess.run(command, check=False, capture_output=True, text=True)
        return completed, output

    def test_existing_cli_flags_read_the_repository_changelog(self) -> None:
        workflow = (ROOT / ".github/workflows/release.yml").read_text(encoding="utf-8")
        step = workflow.split(
            "python3 apps/loupist/scripts/generate-update-manifest.py", 1
        )[1].split("\n      - ", 1)[0]
        for flag in (
            "--version",
            "--tag",
            "--repository",
            "--pub-date",
            "--assets",
            "--output",
        ):
            self.assertIn(flag, step)
        self.assertNotIn("--changelog", step)

        absent = self.root / "absent"
        absent.mkdir()
        self.write_updater_artifacts(absent, "0.0.1")
        completed, output = self.generate(absent, "0.0.1")
        self.assertEqual(completed.returncode, 0, completed.stderr)
        manifest = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(set(manifest), {"version", "notes", "pub_date", "platforms"})
        self.assertEqual(manifest["notes"], "Loupist 0.0.1")
        self.assertEqual(
            manifest["platforms"]["darwin-aarch64"]["signature"],
            "fixture mac signature",
        )

        present = self.root / "present"
        present.mkdir()
        self.write_updater_artifacts(present, VERSION)
        completed, output = self.generate(present, VERSION)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        manifest = json.loads(output.read_text(encoding="utf-8"))
        self.assertIn("1-year charts", manifest["notes"])
        self.assertLessEqual(len(manifest["notes"]), self.module["NOTES_CHAR_LIMIT"])

        custom = self.root / "CHANGELOG.md"
        custom.write_text(
            "## 0.1.9 - 2026-11-29\n\n- Custom highlight only.\n",
            encoding="utf-8",
        )
        overridden = self.root / "overridden"
        overridden.mkdir()
        self.write_updater_artifacts(overridden, VERSION)
        completed, output = self.generate(overridden, VERSION, custom)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        manifest = json.loads(output.read_text(encoding="utf-8"))
        self.assertEqual(manifest["notes"], "- Custom highlight only.")

        failed, _output = self.generate(overridden, VERSION, self.root / "missing.md")
        self.assertNotEqual(failed.returncode, 0)
        self.assertIn("changelog not found", failed.stderr)

    def test_highlight_notes_pass_verify_release_assets(self) -> None:
        assets = self.root / "release-assets"
        assets.mkdir()
        version = VERSION
        names = {
            f"Loupist-{version}-aarch64-apple-darwin.dmg": b"fixture dmg\n",
            f"Loupist-{version}-x86_64-pc-windows-msvc-setup.exe": b"fixture Windows installer\n",
            f"Loupist-{version}-x86_64-pc-windows-msvc-setup.exe.sig": b"fixture Windows signature\n",
            f"Loupist-{version}-darwin-aarch64.app.tar.gz": b"fixture mac updater\n",
            f"Loupist-{version}-darwin-aarch64.app.tar.gz.sig": b"fixture mac signature\n",
            f"Loupist-{version}.spdx.json": b'{"spdxVersion": "SPDX-2.3"}',
        }
        for name, contents in names.items():
            (assets / name).write_bytes(contents)
        completed, output = self.generate(assets, version)
        self.assertEqual(completed.returncode, 0, completed.stderr)
        report = self.root / "signing-report.json"
        report.write_text(
            json.dumps(
                {
                    "macos_signing": {
                        "mode": "self-signed",
                        "notarized": False,
                        "team_id": None,
                        "certificate_sha256": "B" * 64,
                        "designated_requirement": (
                            'identifier "com.monarchjuno.loupist" and '
                            f'certificate root = H"{"A" * 40}"'
                        ),
                    },
                    "updater_public_key": "fixture updater key",
                }
            ),
            encoding="utf-8",
        )
        finalize = subprocess.run(
            [
                sys.executable,
                str(SCRIPTS / "finalize-release-assets.py"),
                "--version",
                version,
                "--tag",
                f"v{version}",
                "--repository",
                REPOSITORY,
                "--source-commit",
                COMMIT,
                "--workflow-run-id",
                "42",
                "--macos-bundle-version",
                "17",
                "--signing-report",
                str(report),
                "--assets",
                str(assets),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(finalize.returncode, 0, finalize.stderr)
        verified = subprocess.run(
            [
                sys.executable,
                "-I",
                str(SCRIPTS / "verify-release-assets.py"),
                "--version",
                version,
                "--tag",
                f"v{version}",
                "--repository",
                REPOSITORY,
                "--source-commit",
                COMMIT,
                "--assets",
                str(assets),
            ],
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(verified.returncode, 0, verified.stderr)
        manifest = json.loads(output.read_text(encoding="utf-8"))
        self.assertIn("1-year charts", manifest["notes"])
        self.assertLessEqual(len(manifest["notes"]), self.module["NOTES_CHAR_LIMIT"])
        self.assertNotIn("**", manifest["notes"])


if __name__ == "__main__":
    unittest.main()

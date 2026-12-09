#!/usr/bin/env python3
"""The Windows host job must run the executable cargo just compiled."""

from __future__ import annotations

import json
import subprocess
import tempfile
import unittest
from pathlib import Path

import select_cargo_test_executable as selector

SCRIPTS = Path(__file__).resolve().parent


def artifact(name, executable, *, test=True, reason="compiler-artifact"):
    return json.dumps(
        {
            "reason": reason,
            "executable": executable,
            "profile": {"test": test},
            "target": {"name": name},
        }
    )


class SelectCargoTestExecutableTests(unittest.TestCase):
    def test_stale_hashed_sibling_is_not_selected(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            current = root / "loupist_desktop-bbbb.exe"
            stale = root / "loupist_desktop-aaaa.exe"
            current.write_bytes(b"current")
            stale.write_bytes(b"stale")
            self.assertEqual(len(list(root.glob("loupist_desktop-*.exe"))), 2)
            text = "\n".join(
                (
                    "   Compiling loupist_desktop",
                    artifact(
                        "build-script-build",
                        str(root / "build-script-build.exe"),
                        test=False,
                    ),
                    artifact("loupist_desktop", str(current)),
                    artifact("other_crate", str(root / "other_crate-cccc.exe")),
                )
            )
            self.assertEqual(
                selector.select_test_executable(text),
                str(current),
            )
            repeated = text + "\n" + artifact("loupist_desktop", str(current))
            self.assertEqual(selector.select_test_executable(repeated), str(current))

    def test_two_distinct_reported_executables_are_rejected(self):
        text = "\n".join(
            (
                artifact("loupist_desktop", "target/deps/loupist_desktop-one.exe"),
                artifact("loupist_desktop", "target/deps/loupist_desktop-two.exe"),
            )
        )
        with self.assertRaisesRegex(ValueError, "expected 1"):
            selector.select_test_executable(text)

    def test_missing_or_non_test_artifact_is_rejected(self):
        for text in (
            "",
            artifact("loupist_desktop", None),
            artifact(
                "loupist_desktop",
                "target/debug/loupist_desktop.exe",
                test=False,
            ),
            artifact("loupist_desktop", "target/deps/loupist_desktop-one.exe")
            + "\n{not json",
        ):
            with self.subTest(text=text):
                with self.assertRaises((ValueError, json.JSONDecodeError)):
                    selector.select_test_executable(text)

    def test_cli_prints_the_selected_path(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            chosen = root / "loupist_desktop-current.exe"
            chosen.write_bytes(b"current")
            log = root / "cargo.jsonl"
            log.write_text(
                "\ufeff" + artifact("loupist_desktop", str(chosen)) + "\n",
                encoding="utf-8",
            )
            result = subprocess.run(
                ["python3", str(SCRIPTS / "select_cargo_test_executable.py"), str(log)],
                check=False,
                capture_output=True,
                text=True,
            )
            self.assertEqual(result.returncode, 0, result.stderr)
            self.assertEqual(result.stdout.strip(), str(chosen))


if __name__ == "__main__":
    unittest.main()

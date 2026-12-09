#!/usr/bin/env python3
"""Print the test executable cargo just reported for one package.

`cargo test --no-run --message-format=json-render-diagnostics` names the
current binary. A warm workspace cache can leave older hashed copies beside
it, so callers must not glob `deps/<package>-*`.
"""

from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path


def select_test_executable(text: str, package: str = "loupist_desktop") -> str:
    """Return the one test executable cargo reported for `package`."""
    found: list[str] = []
    for line in text.splitlines():
        line = line.strip()
        if not line.startswith("{"):
            continue
        message = json.loads(line)
        if message.get("reason") != "compiler-artifact":
            continue
        target = message.get("target") or {}
        if target.get("name") != package:
            continue
        if (message.get("profile") or {}).get("test") is not True:
            continue
        executable = message.get("executable")
        if not isinstance(executable, str) or not executable:
            continue
        if executable not in found:
            found.append(executable)
    if len(found) != 1:
        raise ValueError(
            f"cargo reported {len(found)} {package} test executables, expected 1"
        )
    return found[0]


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("log", type=Path)
    parser.add_argument("--package", default="loupist_desktop")
    args = parser.parse_args(argv)
    try:
        print(
            select_test_executable(
                args.log.read_text(encoding="utf-8-sig"), args.package
            )
        )
    except (OSError, ValueError, json.JSONDecodeError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

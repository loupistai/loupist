#!/usr/bin/env python3
"""Build Tauri's static updater manifest from signed release artifacts."""

from __future__ import annotations

import argparse
import json
import re
import unicodedata
from datetime import datetime
from pathlib import Path
from urllib.parse import quote

from release_asset_contract import updater_artifact_names, updater_signature_name


RELEASE_VERSION = re.compile(
    r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)"
    r"(?:-rc\.([1-9]\d*))?$"
)
ROOT = Path(__file__).resolve().parents[3]
MAX_HIGHLIGHTS = 5
NOTES_CHAR_LIMIT = 800
BOLD = re.compile(r"\*\*(.+?)\*\*|__(.+?)__")
ITALIC = re.compile(r"(?<!\w)\*([^*]+)\*(?!\w)|(?<!\w)_([^_]+)_(?!\w)")
TAG = re.compile(r"</?[^>\s][^>]*>")
WHITESPACE = re.compile(r"\s+")
NORMAL_WHITESPACE = frozenset(" \t\n\r")


def signature_for(artifact: Path) -> str:
    signature = artifact.with_name(updater_signature_name(artifact.name))
    if not artifact.is_file() or not signature.is_file():
        raise RuntimeError(f"missing updater artifact or signature: {artifact}")
    value = signature.read_text(encoding="utf-8").strip()
    if not value:
        raise RuntimeError(f"updater signature is empty: {signature}")
    return value


def fallback_notes(version: str) -> str:
    return f"Loupist {version}"


def unmarked(match: re.Match[str]) -> str:
    return match.group(1) or match.group(2) or ""


def balanced_close(text: str, open_paren: int) -> int | None:
    """Index of the ')' that closes the '(' at open_paren, or None."""
    depth = 0
    index = open_paren
    while index < len(text):
        char = text[index]
        if char == "\\":
            index += 2
            continue
        if char == "(":
            depth += 1
        elif char == ")":
            depth -= 1
            if depth == 0:
                return index
        index += 1
    return None


def replace_images_and_links(text: str) -> str:
    """Keep link and image labels. Destinations may contain balanced parentheses."""
    parts: list[str] = []
    index = 0
    length = len(text)
    while index < length:
        image = text.startswith("![", index)
        if image or text.startswith("[", index):
            label_start = index + (2 if image else 1)
            label_end = text.find("]", label_start)
            if (
                label_end != -1
                and label_end + 1 < length
                and text[label_end + 1] == "("
                and (close := balanced_close(text, label_end + 1)) is not None
            ):
                parts.append(text[label_start:label_end])
                index = close + 1
                continue
        parts.append(text[index])
        index += 1
    return "".join(parts)


def strip_controls(text: str) -> str:
    """Drop Cc/Cf characters. Ordinary whitespace stays for later collapsing."""
    return "".join(
        char
        for char in text
        if char in NORMAL_WHITESPACE or unicodedata.category(char) not in {"Cc", "Cf"}
    )


def backtick_run(text: str, index: int) -> int:
    """End index of the maximal backtick run that starts at index."""
    end = index
    while end < len(text) and text[end] == "`":
        end += 1
    return end


CODE_TOKEN = re.compile("\x00CODE(\\d+)\x00")


def protect_code_spans(text: str) -> tuple[str, list[str]]:
    """Replace each code span with a NUL token. text must already contain no NUL."""
    codes: list[str] = []
    parts: list[str] = []
    index = 0
    length = len(text)
    while index < length:
        if text[index] != "`":
            parts.append(text[index])
            index += 1
            continue
        opener_end = backtick_run(text, index)
        opener = opener_end - index
        close = opener_end
        found: tuple[int, int] | None = None
        while close < length:
            if text[close] != "`":
                close += 1
                continue
            run_end = backtick_run(text, close)
            if run_end - close == opener:
                found = (close, run_end)
                break
            close = run_end
        if found is None:
            parts.append(text[index:opener_end])
            index = opener_end
            continue
        content = text[opener_end : found[0]]
        if (
            len(content) >= 2
            and content.startswith(" ")
            and content.endswith(" ")
            and content.strip(" ")
        ):
            content = content[1:-1]
        parts.append(f"\x00CODE{len(codes)}\x00")
        codes.append(strip_controls(content))
        index = found[1]
    return "".join(parts), codes


def strip_markdown(text: str) -> str:
    text = replace_images_and_links(text)
    text = BOLD.sub(unmarked, text)
    text = ITALIC.sub(unmarked, text)
    text = text.replace("**", "").replace("__", "").replace("`", "")
    return TAG.sub("", text)


def plain_highlight(value: str) -> str:
    protected, codes = protect_code_spans(strip_controls(value))
    text = strip_markdown(protected)

    def restore(match: re.Match[str]) -> str:
        return codes[int(match.group(1))]

    text = CODE_TOKEN.sub(restore, text)
    return WHITESPACE.sub(" ", text).strip()


def section_lines(changelog: str, version: str) -> list[str] | None:
    heading = re.compile(rf"## {re.escape(version)} - \S.*")
    lines = changelog.splitlines()
    start = next(
        (index for index, line in enumerate(lines) if heading.fullmatch(line.rstrip())),
        None,
    )
    if start is None:
        return None
    end = next(
        (
            index
            for index in range(start + 1, len(lines))
            if lines[index].startswith("## ")
        ),
        len(lines),
    )
    return lines[start + 1 : end]


def opening_bullets(lines: list[str]) -> list[str]:
    bullets: list[str] = []
    current: list[str] = []
    started = False

    def flush() -> None:
        text = " ".join(part for part in current if part).strip()
        current.clear()
        if text:
            bullets.append(text)

    for line in lines:
        stripped = line.rstrip()
        if stripped.startswith("###"):
            break
        match = re.fullmatch(r"- (.+)", stripped)
        if match:
            started = True
            flush()
            current.append(match.group(1).strip())
            continue
        if (
            current
            and line.startswith("  ")
            and line.strip()
            and not line.lstrip().startswith("-")
        ):
            current.append(line.strip())
            continue
        if started and stripped:
            break
        if not stripped:
            flush()
    flush()
    return bullets[:MAX_HIGHLIGHTS]


def clip_bullet(text: str, limit: int) -> str:
    line = f"- {text}"
    if len(line) <= limit:
        return line
    room = limit - len("- ...")
    if room < 1:
        return line[:limit]
    trimmed = text[:room].rsplit(" ", 1)[0].rstrip(".,;:")
    if not trimmed:
        trimmed = text[:room]
    return f"- {trimmed}..."


def bounded_notes(bullets: list[str]) -> str:
    chosen: list[str] = []
    for bullet in bullets:
        text = plain_highlight(bullet)
        if not text:
            continue
        line = f"- {text}"
        candidate = "\n".join([*chosen, line])
        if len(candidate) <= NOTES_CHAR_LIMIT:
            chosen.append(line)
            continue
        if not chosen:
            chosen.append(clip_bullet(text, NOTES_CHAR_LIMIT))
        break
    return "\n".join(chosen)


def changelog_notes_from_text(version: str, changelog: str) -> str:
    lines = section_lines(strip_controls(changelog), version)
    if lines is None:
        return fallback_notes(version)
    return bounded_notes(opening_bullets(lines)) or fallback_notes(version)


def changelog_notes(version: str, changelog: Path | None = None) -> str:
    """Opening changelog bullets, or the version label when that section has none."""
    if changelog is None:
        changelog = ROOT / "CHANGELOG.md"
        if not changelog.is_file():
            return fallback_notes(version)
    elif not changelog.is_file():
        raise RuntimeError(f"changelog not found: {changelog}")
    return changelog_notes_from_text(version, changelog.read_text(encoding="utf-8"))


def main() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--version", required=True)
    parser.add_argument("--tag", required=True)
    parser.add_argument("--repository", required=True)
    parser.add_argument("--pub-date", required=True)
    parser.add_argument("--assets", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument(
        "--changelog",
        type=Path,
        help="Changelog to read (default: the repository CHANGELOG.md)",
    )
    arguments = parser.parse_args()

    if not RELEASE_VERSION.fullmatch(arguments.version):
        raise RuntimeError("release version must be canonical X.Y.Z or X.Y.Z-rc.N")
    if arguments.tag != f"v{arguments.version}":
        raise RuntimeError("release tag must be v followed by the application version")
    datetime.fromisoformat(arguments.pub_date.replace("Z", "+00:00"))

    artifacts = {
        platform: arguments.assets / name
        for platform, name in updater_artifact_names(arguments.version).items()
    }
    base_url = (
        f"https://github.com/{arguments.repository}/releases/download/"
        f"{quote(arguments.tag, safe='')}"
    )
    platforms = {
        platform: {
            "url": f"{base_url}/{quote(artifact.name, safe='')}",
            "signature": signature_for(artifact),
        }
        for platform, artifact in artifacts.items()
    }
    manifest = {
        "version": arguments.version,
        "notes": changelog_notes(arguments.version, arguments.changelog),
        "pub_date": arguments.pub_date,
        "platforms": platforms,
    }
    arguments.output.write_text(
        json.dumps(manifest, ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

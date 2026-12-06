#!/usr/bin/env python3
"""Stage exact signed release bytes inside a disposable macOS acceptance guest."""
import argparse
import json
import os
from pathlib import Path
import re
import subprocess
import sys

from signed_qa import (
    OLD_SOURCE, PREDECESSOR, PREDECESSOR_SET, REPO, TAG,
    clean_json, cmd, digest, ensure, guest_root,
)

PREDECESSOR_ID = 469733644
CANONICAL_FEED = f"https://github.com/{REPO}/releases/latest/download/latest.json"
POSITIVE = r"[1-9][0-9]*"
MODES = ("clean", "fixture-update", "public-update")


def load_pins(path):
    pins = json.loads(path.read_text())
    ensure(
        set(pins) == {"tag", "source", "build", "producer_run_id", "draft_id", "seal", "assets"}
        and pins["tag"] == TAG, "Unexpected candidate pin fields or tag.",
    )
    for field, pattern in (
        ("source", r"[0-9a-f]{40}"),
        ("seal", r"[0-9a-f]{64}"),
        ("build", POSITIVE),
        ("producer_run_id", POSITIVE),
        ("draft_id", POSITIVE),
    ):
        value = pins[field]
        ensure(isinstance(value, str) and re.fullmatch(pattern, value),
               f"Missing or invalid candidate pin {field}.")
    assets = pins["assets"]
    ensure(isinstance(assets, dict) and assets, "Missing pinned asset inventory.")
    for name, asset in assets.items():
        ensure(re.fullmatch(r"[A-Za-z0-9._-]+", name) and name not in {".", ".."},
               "Invalid candidate asset filename.")
        ensure(
            set(asset) == {"size", "digest"}
            and type(asset["size"]) is int and asset["size"] > 0
            and re.fullmatch(r"sha256:[0-9a-f]{64}", asset["digest"]),
            f"Invalid pinned inventory entry {name}.",
        )
    for name in ("SHA256SUMS", "RELEASE-METADATA.json", "latest.json", "Loupist-macOS-arm64.dmg"):
        ensure(name in assets, f"Missing required pinned asset {name}.")
    ensure(assets["SHA256SUMS"]["digest"] == "sha256:" + pins["seal"],
           "Draft inventory and candidate-set seal disagree.")
    return pins


def api(path):
    return json.loads(cmd("gh", "api", f"repos/{REPO}/{path}", capture=True).stdout)


def verify_immutable_release(release, *, tag, release_id, seal):
    ensure(
        release["tag_name"] == tag
        and str(release["id"]) == str(release_id)
        and release["draft"] is False
        and release["prerelease"] is False
        and release["immutable"] is True
        and bool(release.get("published_at")),
        "GitHub returned a different or non-immutable release.",
    )
    assets = {asset["name"]: {"size": asset["size"], "digest": asset["digest"]}
              for asset in release["assets"] if asset["state"] == "uploaded"}
    ensure(len(assets) == len(release["assets"]) and
           assets.get("SHA256SUMS", {}).get("digest") == "sha256:" + seal,
           "The release inventory or its SHA256SUMS differs from the expected release.")
    return assets


def verify_producer(pins, *, require_artifact):
    run = api(f"actions/runs/{pins['producer_run_id']}")
    ensure(
        str(run["id"]) == pins["producer_run_id"]
        and run["path"] == ".github/workflows/release.yml" and run["status"] == "completed"
        and run["conclusion"] == "success" and run["head_branch"] == pins["tag"]
        and run["head_sha"] == pins["source"]
        and run["repository"]["full_name"] == run["head_repository"]["full_name"] == REPO,
        "The pinned producer is not a successful exact-source release run.",
    )
    jobs = api(f"actions/runs/{run['id']}/attempts/{run['run_attempt']}/jobs?per_page=100")["jobs"]
    ensure(sum(job["name"] == "Publish verified candidate" and job["conclusion"] == "success"
               for job in jobs) == 1, "The producer did not finish staging its release.")
    if require_artifact:
        assets = api(f"actions/runs/{run['id']}/artifacts?per_page=100")["artifacts"]
        assembled = [artifact for artifact in assets
                     if artifact["name"] == "loupist-assembled-release" and not artifact["expired"]]
        ensure(len(assembled) == 1 and assembled[0]["workflow_run"]["id"] == run["id"]
               and assembled[0]["workflow_run"]["head_sha"] == pins["source"],
               "Missing exact-source assembled draft artifact.")
    return run


def verify_download_dir(path, expected):
    actual = {asset.name for asset in path.iterdir()}
    ensure(actual == expected.keys(), "Downloaded asset names differ from the pinned inventory.")
    for name, pin in expected.items():
        asset = path / name
        ensure(asset.is_file() and not asset.is_symlink()
               and asset.stat().st_size == pin["size"]
               and "sha256:" + digest(asset) == pin["digest"],
               f"Downloaded candidate asset differs: {name}.")


def check_source(path, tag, source):
    cmd("git", "init", "--quiet", path)
    # The workflow token is available as GH_TOKEN, but checkout deliberately
    # did not persist credentials and this is a separate repository.
    cmd("git", "-C", path, "-c", "credential.helper=",
        "-c", "credential.helper=!gh auth git-credential",
        "fetch", "--quiet", "--depth=1",
        f"https://github.com/{REPO}.git", f"refs/tags/{tag}",
        env={**os.environ, "GIT_TERMINAL_PROMPT": "0"})
    commit = cmd("git", "-C", path, "rev-parse", "FETCH_HEAD^{commit}", capture=True).stdout.strip()
    ensure(commit == source, "The remote annotated tag does not peel to the pinned source.")
    cmd("git", "-C", path, "checkout", "--detach", "--quiet", commit)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--mode", choices=MODES, required=True)
    parser.add_argument("--pins", required=True, type=Path)
    parser.add_argument("--root", required=True, type=Path)
    args = parser.parse_args()
    ensure(os.environ.get("GITHUB_REPOSITORY") == REPO, "This workflow is scoped to the public repository.")
    root, _home = guest_root(args.root)
    pins = load_pins(args.pins)
    public = args.mode == "public-update"
    run = verify_producer(pins, require_artifact=not public)
    latest = api("releases/latest")
    if public:
        live = verify_immutable_release(latest, tag=TAG, release_id=pins["draft_id"], seal=pins["seal"])
        ensure(live == pins["assets"], "Immutable public assets differ from pinned draft assets.")
        feed = root / "public-latest.json"
        cmd("/usr/bin/curl", "--fail", "--silent", "--show-error", "--location", "--max-time", 60,
            "--proto", "=https", "--proto-redir", "=https", "--noproxy", "*",
            CANONICAL_FEED, "--output", feed)
        ensure("sha256:" + digest(feed) == live["latest.json"]["digest"],
               "Ordinary canonical HTTPS feed has not switched to the sealed published release.")
    else:
        verify_immutable_release(latest, tag=PREDECESSOR, release_id=PREDECESSOR_ID, seal=PREDECESSOR_SET)

    source = root / "candidate-source"
    check_source(source, TAG, pins["source"])
    candidate = root / "candidate-assets"
    if public:
        cmd("gh", "release", "download", TAG, "--repo", REPO, "--pattern", "*", "--dir", candidate)
    else:
        cmd("gh", "run", "download", pins["producer_run_id"], "--repo", REPO,
            "--name", "loupist-assembled-release", "--dir", candidate)
    verify_download_dir(candidate, pins["assets"])
    clean_json(root / "release-pins.json", {
        **pins,
        "producer_attempt": run["run_attempt"],
        "asset_origin": "immutable-public-release" if public else "attested-producer-artifact",
        "draft_binding": "public-release-id" if public else "Astra-pinned staged inventory",
    })
    driver_args = []
    if args.mode != "clean":
        predecessor = root / "predecessor-assets"
        predecessor_source = root / "predecessor-source"
        if public:
            verify_immutable_release(api(f"releases/{PREDECESSOR_ID}"), tag=PREDECESSOR,
                           release_id=PREDECESSOR_ID, seal=PREDECESSOR_SET)
        check_source(predecessor_source, PREDECESSOR, OLD_SOURCE)
        cmd("gh", "release", "download", PREDECESSOR, "--repo", REPO, "--pattern", "*", "--dir", predecessor)
        driver_args = ["--predecessor-assets", predecessor, "--predecessor-source", predecessor_source]

    cmd(sys.executable, Path(__file__).with_name("run_acceptance.py"),
        "--mode", args.mode, "--root", root, "--source", source, "--assets", candidate,
        "--source-commit", pins["source"], "--candidate-build", pins["build"],
        "--producer-run", pins["producer_run_id"], "--candidate-set", pins["seal"], *driver_args)


if __name__ == "__main__":
    main()

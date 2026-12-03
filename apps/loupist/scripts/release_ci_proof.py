#!/usr/bin/env python3
"""Require protected-main provenance and look for reusable full CI coverage."""

import argparse
import json
import os
from pathlib import Path
import re
import subprocess

REPOSITORY = "loupistai/loupist"
WORKFLOW = ".github/workflows/ci.yml"
AGGREGATE = "Source and product contracts"
# v1 required all v2 checks plus Linux Rust. Both prove the macOS release.
CERTIFICATES = {"Certify full release coverage v1", "Certify full release coverage v2"}
REPO_API = f"/repos/{REPOSITORY}"


class EvidenceError(ValueError):
    pass


def api(endpoint, *, paginate=False):
    command = [
        "gh",
        "api",
        "--hostname",
        "github.com",
        "--header",
        "Accept: application/vnd.github+json",
        "--header",
        "X-GitHub-Api-Version: 2022-11-28",
    ]
    if paginate:
        command.extend(("--paginate", "--slurp"))
    try:
        response = subprocess.run(
            [*command, f"{REPO_API}{endpoint}"],
            capture_output=True,
            check=True,
            text=True,
            timeout=120,
        )
        return json.loads(response.stdout)
    except (OSError, subprocess.SubprocessError, ValueError) as exc:
        raise EvidenceError("invalid or unavailable Actions API evidence") from exc


def positive_id(value):
    return type(value) is int and value > 0


def complete_collection(pages, key):
    if not isinstance(pages, list) or not pages:
        raise EvidenceError("missing Actions API pages")
    entries = []
    for page in pages:
        if (
            not isinstance(page, dict)
            or type(page.get("total_count")) is not int
            or not isinstance(page.get(key), list)
        ):
            raise EvidenceError("malformed Actions API page")
        entries.extend(page[key])
    if any(page["total_count"] != len(entries) for page in pages):
        raise EvidenceError("incomplete or inconsistent Actions API pagination")
    if any(
        not isinstance(entry, dict) or not positive_id(entry.get("id"))
        for entry in entries
    ) or len({entry["id"] for entry in entries}) != len(entries):
        raise EvidenceError("malformed or duplicate Actions API records")
    return entries


def successful_main_run(run, sha):
    return (
        isinstance(run, dict)
        and all(
            run.get(key) == value
            for key, value in {
                "path": WORKFLOW,
                "head_sha": sha,
                "status": "completed",
                "conclusion": "success",
                "event": "push",
                "head_branch": "main",
            }.items()
        )
        and all(
            isinstance(run.get(key), dict) and run[key].get("full_name") == REPOSITORY
            for key in ("head_repository", "repository")
        )
    )


def find_main_run(sha):
    if not re.fullmatch(r"[0-9a-f]{40}", sha):
        raise EvidenceError("invalid release source commit SHA")
    pages = api(
        f"/actions/workflows/ci.yml/runs?head_sha={sha}&status=completed&per_page=100",
        paginate=True,
    )
    for run in complete_collection(pages, "workflow_runs"):
        if successful_main_run(run, sha):
            return run
    raise EvidenceError("release source commit has no successful exact-SHA ci.yml run")


def full_coverage(run, sha):
    run_id, attempt = run["id"], run.get("run_attempt")
    if not positive_id(attempt):
        raise EvidenceError("missing valid main CI attempt")
    endpoint = f"/actions/runs/{run_id}"
    jobs = complete_collection(
        api(f"{endpoint}/attempts/{attempt}/jobs?per_page=100", paginate=True), "jobs"
    )
    if any(
        not isinstance(job.get("name"), str)
        or type(job.get("run_id")) is not int
        or job["run_id"] != run_id
        or type(job.get("run_attempt")) is not int
        or job["run_attempt"] != attempt
        or job.get("head_sha") != sha
        for job in jobs
    ):
        raise EvidenceError("job evidence does not match the accepted main CI attempt")
    aggregate = [job for job in jobs if job["name"] == AGGREGATE]
    if len(aggregate) != 1:
        raise EvidenceError("main CI attempt lacks a unique aggregate job")
    job = aggregate[0]
    steps = job.get("steps")
    if (
        job.get("status") != "completed"
        or job.get("conclusion") != "success"
        or not isinstance(steps, list)
        or any(
            not isinstance(step, dict) or not isinstance(step.get("name"), str)
            for step in steps
        )
    ):
        raise EvidenceError("main CI aggregate job did not prove success")
    markers = [step for step in steps if step["name"] in CERTIFICATES]
    if len(markers) != 1 or (
        markers[0].get("status"),
        markers[0].get("conclusion"),
    ) != ("completed", "success"):
        raise EvidenceError(
            "main CI aggregate lacks a unique successful full-coverage step"
        )
    current = api(endpoint)
    if (
        not successful_main_run(current, sha)
        or type(current.get("id")) is not int
        or current["id"] != run_id
        or type(current.get("run_attempt")) is not int
        or current["run_attempt"] != attempt
    ):
        raise EvidenceError("main CI attempt changed during proof verification")


def decide(sha, *, dry_run, force):
    if dry_run:
        return (
            force,
            False,
            "Dry run · full CI " + ("requested" if force else "skipped"),
        )
    run = find_main_run(sha)
    attempt = run.get("run_attempt")
    evidence_url = f"https://github.com/{REPOSITORY}/actions/runs/{run['id']}"
    if positive_id(attempt):
        evidence_url += f"/attempts/{attempt}"
    try:
        full_coverage(run, sha)
    except EvidenceError as exc:
        return True, False, f"Repeat full CI · {exc} · {evidence_url}"
    decision = "Repeat full CI requested" if force else "Reuse full main CI"
    return force, True, f"{decision} · {evidence_url}"


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sha", required=True)
    parser.add_argument("--dry-run", required=True, choices=("true", "false"))
    parser.add_argument("--force", required=True, choices=("true", "false"))
    args = parser.parse_args()
    try:
        repeat, verified, message = decide(
            args.sha, dry_run=args.dry_run == "true", force=args.force == "true"
        )
    except EvidenceError as exc:
        parser.exit(1, f"{exc}\n")
    print(f"repeat_full={str(repeat).lower()}")
    print(f"full_main_verified={str(verified).lower()}")
    with Path(os.environ["GITHUB_STEP_SUMMARY"]).open("a") as summary:
        print(f"CI decision for `{args.sha}` · {message}", file=summary)


if __name__ == "__main__":
    main()

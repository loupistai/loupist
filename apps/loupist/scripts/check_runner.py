#!/usr/bin/env python3
"""Run the repository checks for one scope or all of them.

Each step runs once (no retries) in its own process group with a private temporary
directory and a timeout. Every run writes a receipt and one log per step under
`output/checks/<run>/`. A pass also requires the source tree to be unchanged
between the start and the end of the run.
"""

from __future__ import annotations

import argparse
import calendar
from contextlib import contextmanager
import fcntl
import glob
import json
import os
from pathlib import Path
import platform
import re
import runpy
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import traceback
import unicodedata
import uuid

APP = Path(__file__).resolve().parent.parent
SCOPES = ("web", "python", "rust")
# Dependency-free checks that CI runs for every change, whatever its scope.
REPOSITORY = "repository"
RETENTION_SECONDS = 7 * 24 * 3600
NODE_VERSION = 'const pin=require("node:fs").readFileSync("../../.nvmrc","utf8").trim(); const min=pin.split(".").map(Number), v=process.versions.node.split(".").map(Number); if(v[0]!==min[0]||v[1]<min[1]||(v[1]===min[1]&&v[2]<min[2]))throw Error(`Node ${pin}+ LTS (${min[0]}.x) required`); console.log(process.version)'
PROCESS_TOOLS = 'import shutil, sys; missing = [name for name in ("ps", "pgrep", "lsof") if shutil.which(name) is None]; sys.exit("Missing host process tools: " + ", ".join(missing) + "; on Debian/Ubuntu install procps and lsof" if missing else 0)'
SHELL_SYNTAX = 'for script; do IFS= read -r interpreter < "$script"; case "$interpreter" in *bash) bash -n "$script" ;; *) sh -n "$script" ;; esac || exit; done'
MODULE_SYNTAX = 'for module; do node --check "$module" || exit; done'
TAURI_E2E_CONFIG = 'JSON.parse(require("node:fs").readFileSync("src-tauri/tauri.e2e.conf.json", "utf8"))'
PYTHON_VERSION = "import sys; assert sys.version_info[:2] == (3, 12), sys.version"


def step(name, command, cwd=None):
    return {
        "name": name,
        "command": [str(part) for part in command],
        "cwd": str(cwd or APP),
    }


def matches(pattern):
    paths = sorted(glob.glob(str(APP / pattern)))
    if not paths:
        raise ValueError(f"no files matched required check group: {pattern}")
    return paths


def existing(*patterns):
    return sorted(
        path for pattern in patterns for path in glob.glob(str(APP / pattern))
    )


def contract_tests(harness_only=False):
    patterns = ["agent/*.test.mjs", "evals/*.test.mjs", "evals/agent/*.test.mjs"]
    patterns += [
        "evals/meta/*.test.mjs",
        "evals/world/*.test.mjs",
        "evals/loop/*.test.mjs",
    ]
    if not harness_only:
        patterns += ["e2e/*.test.mjs", "scripts/*.test.mjs", "../../scripts/*.test.mjs"]
    return [path for pattern in patterns for path in matches(pattern)]


def node(name, arguments):
    return step(name, ["node", *arguments.split()])


def i18n_steps():
    return [
        node("i18n-literals", "scripts/check-i18n.mjs --enforce"),
        node("i18n-parity", "scripts/check-i18n-parity.mjs"),
        node("ui-copy", "scripts/check-ui-copy.mjs"),
    ]


def web_plan(harness, install, *, repository_checks=True):
    install_roots = ["."]
    commands = [step("node-version", ["node", "-e", NODE_VERSION])]
    if install:
        commands.append(step("install-app", ["npm", "ci"]))
        target = (
            "aarch64-apple-darwin"
            if platform.system() == "Darwin"
            else "x86_64-unknown-linux-musl"
        )
        commands.append(
            step(
                "install-workspace-search",
                [
                    sys.executable,
                    APP / "scripts/stage_workspace_tools.py",
                    "--ensure",
                    "--runtime",
                    APP / "src-tauri/resources/pi-runtime",
                    "--target",
                    target,
                ],
            )
        )
    if not harness:
        install_roots.append("e2e")
        if install:
            commands.append(step("install-e2e", ["npm", "ci"], APP / "e2e"))
    commands.append(
        step(
            "installed-dependencies",
            ["node", "scripts/check-installed-dependencies.mjs", *install_roots],
        )
    )
    if harness:
        tests = contract_tests(harness_only=True)
        return [*commands, step("agent-eval-contracts", ["node", "--test", *tests])]
    shells = existing("e2e/*.sh", "scripts/*.sh", "../../scripts/*.sh")
    modules = existing("agent/*.mjs", "agent/*/*.mjs", "e2e/*.mjs", "scripts/*.mjs")
    modules += existing("evals/*.mjs", "evals/*/*.mjs")
    modules = [path for path in modules if not path.endswith(".test.mjs")]
    tests = contract_tests()
    if not repository_checks:
        # The repository scope already checks these two files directly.
        shells.remove(str(APP / "../../scripts/cloud-setup.sh"))
        tests.remove(str(APP / "scripts/node-toolchain.test.mjs"))
    steps = [
        *commands,
        step("process-tools", [sys.executable, "-c", PROCESS_TOOLS]),
        step(
            "repository-guidance", [sys.executable, "../../scripts/guide.py", "--check"]
        ),
        step("shell-syntax", ["sh", "-c", SHELL_SYNTAX, "sh", *shells]),
        step("tauri-e2e-config", ["node", "-e", TAURI_E2E_CONFIG]),
        step("module-syntax", ["sh", "-c", MODULE_SYNTAX, "sh", *modules]),
        step("node-contracts", ["node", "--test", *tests]),
        step("e2e-security", ["npm", "run", "verify-security"], APP / "e2e"),
        *i18n_steps(),
        node("design-tokens", "scripts/check-design-tokens.mjs --enforce"),
        node("boundaries", "scripts/check-boundaries.mjs --enforce"),
        step("hooks-lint", ["npm", "run", "lint:hooks"]),
        node("market-calendar", "scripts/check-market-calendar.mjs"),
        step("unused-files", ["npm", "run", "check:unused"]),
        step("renderer-tests", ["npm", "test"]),
        step("chat-layout", ["npm", "run", "preview:layout"]),
        # The built renderer under the shipped Content-Security-Policy; any violation fails it.
        step("release-policy", ["npm", "run", "preview:policy"]),
        step("renderer-build", ["npm", "run", "build"]),
    ]
    if repository_checks:
        return steps
    return [
        item
        for item in steps
        if item["name"] not in ("repository-guidance", "e2e-security")
    ]


def cargo(arguments):
    command, *rest = arguments.split()
    return ["cargo", command, "--manifest-path", APP / "src-tauri/Cargo.toml", *rest]


def python_runtime_step(name, flag):
    return step(name, [sys.executable, APP / "scripts/stage_python_runtime.py", flag])


def embed_assets_step(name, flag):
    """The pinned embedding model the Rust tests and the recall floors load."""
    return step(name, [sys.executable, APP / "scripts/stage-embed-assets.py", flag])


# The Python worker admits one run at a time, so these tests form one serial
# chain that outlasts every other test. They run beside the headless eval
# contracts, in the same build, instead of extending the all-target test step.
# This filter keeps the longer sandbox tests in the eval leg. Tests in other
# modules share the same test-side lock when running in the same process.
PYTHON_SANDBOX_TESTS = ("python_run::tests::",)
MACOS_HEAVY_TESTS = (
    "commands::knowledge::as_of_oracle::",
    "commands::knowledge::save_order_oracle::",
)
# The 200-seed property tests dominate the macOS heavy leg. Split them by name
# across three runners. `p1_every_reader…` is a prefix of the ignored 200-seed
# test, so that pair is separated with --skip. Every other heavy test stays on
# oracle-c, and the catalog check requires the three shards to be nonempty,
# disjoint and exhaustive.
HEAVY_SHARDS = ("oracle-a", "oracle-b", "oracle-c")
ORACLE_A_FILTERS = (
    "p1_every_reader_under_a_cutoff_equals_the_prefix_world",
    "p6_an_as_of_report_counts_what_the_prefix_world_lacks",
    "p2_no_later_or_removed_source_reaches_a_result_or_its_receipt",
)
ORACLE_A_SKIPS = ("p1_every_reader_under_a_cutoff_equals_the_prefix_world_200_seeds",)
ORACLE_B_FILTERS = (
    "p1_every_reader_under_a_cutoff_equals_the_prefix_world_200_seeds",
    "p3_every_ingestion_order_gives_one_world",
    "l1_known_input_matches_the_visible_filter_and_preserves_source_targets",
    "p8_a_correction_reads_in_every_agent_read_from_its_date",
)
ALL_TARGET_TESTS = "test --locked --all-targets"
# Matches apps/loupist/openbb/uv.lock. The fast gate uses uvx so it does not
# sync the OpenBB environment.
RUFF_VERSION = "0.15.22"


def test_filters(partition=None):
    if partition not in (None, "heavy", "complement", *HEAVY_SHARDS):
        raise ValueError(f"unknown Rust test partition: {partition}")
    filters = []
    excluded = list(PYTHON_SANDBOX_TESTS)
    if partition == "heavy":
        filters.extend(MACOS_HEAVY_TESTS)
    elif partition == "oracle-a":
        filters.extend(ORACLE_A_FILTERS)
        excluded.extend(ORACLE_A_SKIPS)
    elif partition == "oracle-b":
        filters.extend(ORACLE_B_FILTERS)
    elif partition == "oracle-c":
        filters.extend(MACOS_HEAVY_TESTS)
        excluded.extend(ORACLE_A_FILTERS)
        excluded.extend(ORACLE_B_FILTERS)
    elif partition == "complement":
        excluded.extend(MACOS_HEAVY_TESTS)
    for prefix in excluded:
        filters.extend(("--skip", prefix))
    return filters


def cargo_filters_select(name, filters):
    """Cargo's test harness: a filter is a substring; --skip wins."""
    positive = []
    skipped = []
    skip = False
    for part in filters:
        if part == "--skip":
            skip = True
            continue
        if skip:
            skipped.append(part)
            skip = False
            continue
        positive.append(part)
    if any(part in name for part in skipped):
        return False
    return not positive or any(part in name for part in positive)


def libtest_catalog(output):
    target = None
    catalog = set()
    for line in output.splitlines():
        if re.fullmatch(
            r"\s*Running (?:unittests |tests/|benches/|examples/).+ \(.+\)", line
        ):
            target = line.strip()
        if line.endswith((": test", ": benchmark")):
            entry = (target, line.rsplit(": ", 1)[0])
            if target is None or entry in catalog:
                raise ValueError(f"unbound or duplicate test registration: {entry}")
            catalog.add(entry)
    return catalog


def verify_macos_test_catalog():
    catalogs = []
    for filters in (
        [],
        test_filters(),
        test_filters("heavy"),
        test_filters("complement"),
        *(test_filters(shard) for shard in HEAVY_SHARDS),
    ):
        result = subprocess.run(
            [
                *cargo(f"{ALL_TARGET_TESTS} --color never --"),
                "--list",
                "--format=terse",
                *filters,
            ],
            check=True,
            cwd=APP,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
        )
        catalogs.append(libtest_catalog(result.stdout))
    verify_test_partition(*catalogs)
    print(
        "Rust test catalog counts (all, default, heavy, complement, "
        + ", ".join(HEAVY_SHARDS)
        + "):",
        ", ".join(str(len(catalog)) for catalog in catalogs),
    )


def verify_test_partition(all_tests, default, heavy, complement, *shards):
    sandbox = {
        entry for entry in all_tests if entry[1].startswith(PYTHON_SANDBOX_TESTS)
    }
    if not sandbox or default != all_tests - sandbox:
        raise ValueError("Rust default catalog does not match the sandbox exclusion")
    if (
        not heavy
        or not complement
        or heavy & complement
        or heavy | complement != default
    ):
        raise ValueError(
            "macOS Rust test shards must be nonempty, disjoint and exhaustive"
        )
    if not shards:
        return
    seen = set()
    for shard in shards:
        if not shard or shard & seen:
            raise ValueError("macOS Rust oracle shards must be nonempty and disjoint")
        seen |= shard
    if seen != heavy:
        raise ValueError("macOS Rust oracle shards must cover the heavy partition")


def rust_plan(install=False, partition=None):
    eval_lib = "test --locked --features eval-harness --lib"
    steps = [
        embed_assets_step("embed-assets-verify", "--verify"),
        step("format", cargo("fmt -- --check")),
        step("clippy", cargo("clippy --locked --all-targets -- -D warnings")),
        # The native E2E build compiles feature-gated fixtures that the default build skips.
        step(
            "e2e-feature-clippy",
            cargo(
                "clippy --locked --all-targets --no-default-features --features e2e -- -D warnings"
            ),
        ),
        step("tests-build", cargo(f"{ALL_TARGET_TESTS} --no-run")),
        step("tests", [*cargo(f"{ALL_TARGET_TESTS} --"), *test_filters(partition)]),
        # A cold build and the macOS eval suite each need their own step timeout.
        step("headless-eval-build", cargo(f"{eval_lib} --no-run")),
        step("headless-eval-contracts", cargo(f"{eval_lib} eval_harness::")),
        step(
            "python-sandbox-tests",
            cargo(f"{eval_lib} -- " + " ".join(PYTHON_SANDBOX_TESTS)),
        ),
        python_runtime_step("python-runtime-verify", "--verify"),
    ]
    if partition:
        test_index = next(
            index for index, item in enumerate(steps) if item["name"] == "tests"
        )
        steps.insert(
            test_index,
            step(
                "tests-catalog",
                [
                    sys.executable,
                    "-c",
                    "from check_runner import verify_macos_test_catalog; verify_macos_test_catalog()",
                ],
                APP / "scripts",
            ),
        )
    if install:
        steps.insert(0, python_runtime_step("install-python-runtime", "--ensure"))
        steps.insert(1, embed_assets_step("install-embed-assets", "--ensure"))
    return steps


def python_plan(install):
    openbb = APP / "openbb"
    scripts, e2e = APP / "scripts", APP / "e2e"
    uv = ["uv", "run", "--locked", "--no-sync"]
    py = ["uv", "run", "--project", openbb, "--locked", "--no-sync", "python"]
    plist = ["--source-plist", APP / "src-tauri/Info.plist"]
    tauri = ["--tauri-config", APP / "src-tauri/tauri.conf.json"]
    sources = [*matches("scripts/*.py"), *matches("e2e/*.py")]
    commands = [
        step(
            f"install-{path.name}",
            ["uv", "sync", "--project", path, "--locked", "--python", "3.12"],
        )
        for path in (openbb,)
        if install
    ]
    return [
        *commands,
        step(
            "bundle-version",
            [*py, scripts / "check-macos-bundle-version.py", *tauri, *plist],
        ),
        step("python-version", [*py, "-c", PYTHON_VERSION]),
        step("python-syntax", [*py, "-m", "py_compile", *sources]),
        step("release-version", [*py, scripts / "set-version.py", "--check"]),
        step(
            "script-tests",
            [*py, "-m", "unittest", "discover", "-s", scripts, "-p", "test_*.py"],
        ),
        step("openbb-lint", [*uv, "ruff", "check", ".", scripts, e2e], openbb),
        step(
            "openbb-format",
            [*uv, "ruff", "format", "--check", ".", scripts, e2e],
            openbb,
        ),
        step("openbb-tests", [*uv, "pytest"], openbb),
        step("openbb-build-contract", [*py, openbb / "build_sidecar.py", "--check"]),
    ]


def repository_plan():
    root = APP.parent.parent
    scripts = APP / "scripts"
    scope_tests = ["-m", "unittest", "discover", "-s", scripts]
    return [
        step(
            "repository-guidance",
            [sys.executable, root / "scripts/guide.py", "--check"],
            root,
        ),
        step(
            "change-scope",
            [sys.executable, *scope_tests, "-p", "test_ci_change_scope.py"],
            root,
        ),
        step("cloud-setup-syntax", ["sh", "-n", root / "scripts/cloud-setup.sh"], root),
        step("credential-boundaries", ["node", APP / "e2e/verify-security.mjs"], root),
        step(
            "node-toolchain",
            ["node", "--test", scripts / "node-toolchain.test.mjs"],
            root,
        ),
    ]


def changed_paths(base):
    root = APP.parent.parent
    merge_base = git("merge-base", "--", base, "HEAD", cwd=root)
    tracked = git(
        "diff", "--name-only", "-z", "--no-renames", merge_base, "--", cwd=root
    )
    untracked = git("ls-files", "-oz", "--exclude-standard", cwd=root)
    paths = sorted(set((tracked + untracked).split("\0")) - {""})
    print(f"{len(paths)} path(s) changed since {base} ({merge_base[:9]})")
    return paths


def affected_scopes(base):
    """Scopes CI's path classifier selects for this checkout's changes since `base`.

    The merge base is compared with the working tree, so committed, staged,
    unstaged and untracked files all count. As in CI, an unclassified path or a
    failed comparison selects every scope.
    """
    try:
        paths = changed_paths(base)
    except (OSError, subprocess.SubprocessError) as error:
        print(
            f"cannot compare with {base} ({str(error) or type(error).__name__}); "
            "selecting every scope",
            file=sys.stderr,
        )
        return report_scopes([], force_full=True)
    return report_scopes(paths)


def report_scopes(paths, *, force_full=False):
    classify = runpy.run_path(str(Path(__file__).with_name("ci_change_scope.py")))[
        "classify"
    ]
    selected = classify(paths, force_full=force_full)
    scopes = [scope for scope in SCOPES if selected[scope]]
    print(f"Affected scopes: {', '.join(scopes) or 'none'}")
    after_merge = [name for name in ("native", "packaging") if selected[name]]
    if after_merge:
        print(
            f"Also in scope, outside this gate: {', '.join(after_merge)} "
            "(native suites: apps/loupist/e2e/README.md#which-tool)"
        )
    return scopes


def fast_plan():
    """Static checks for a pre-push run and the Ubuntu fast-fail gate.

    Assumes the renderer install and toolchains are already present. It does
    not install them and it does not run the Vitest, layout or Rust suites.
    """
    openbb = APP / "openbb"
    scripts, e2e = APP / "scripts", APP / "e2e"
    ruff = ["uvx", f"ruff=={RUFF_VERSION}"]
    return [
        step("format", cargo("fmt -- --check")),
        node("design-tokens", "scripts/check-design-tokens.mjs --enforce"),
        node("i18n-parity", "scripts/check-i18n-parity.mjs"),
        step("hooks-lint", ["npm", "run", "lint:hooks"]),
        step(
            "typecheck",
            ["./node_modules/.bin/tsc", "--noEmit", "-p", "tsconfig.app.json"],
        ),
        step(
            "typecheck-node",
            ["./node_modules/.bin/tsc", "--noEmit", "-p", "tsconfig.node.json"],
        ),
        step("ruff-check", [*ruff, "check", ".", scripts, e2e], openbb),
        step("ruff-format", [*ruff, "format", "--check", ".", scripts, e2e], openbb),
    ]


def changed_contracts(candidates):
    contracts = {Path(os.path.normpath(p)) for p in contract_tests()}
    selected = candidates & contracts
    # Git can precompose a filename that the macOS directory listing decomposes.
    for candidate in candidates - contracts:
        if not candidate.is_file():
            continue
        name = unicodedata.normalize("NFC", str(candidate))
        selected.update(
            contract
            for contract in contracts
            if unicodedata.normalize("NFC", str(contract)) == name
            and candidate.samefile(contract)
        )
    selected.discard(APP / "scripts/node-toolchain.test.mjs")
    return sorted(selected)


def changed_plans(paths):
    """Reuse gate steps, but keep full suites and installs out of the edit loop."""
    root = APP.parent.parent
    app = {
        p.removeprefix("apps/loupist/") for p in paths if p.startswith("apps/loupist/")
    }
    src = sorted(p for p in app if p.startswith("src/"))
    ts = [p for p in src if p.endswith((".ts", ".tsx"))]
    fast = {item["name"]: item for item in fast_plan()}
    plans = {REPOSITORY: repository_plan()}
    web = []
    if ts or {"tsconfig.json", "tsconfig.app.json"} & app:
        web.append(fast["typecheck"])
    # Vite imports renderer code under the Node project's compiler options.
    if ts or {"vite.config.ts", "tsconfig.json", "tsconfig.node.json"} & app:
        web.append(fast["typecheck-node"])
    lint = [p for p in ts if (APP / p).is_file()]
    if "eslint.config.mjs" in app:
        web.append(fast["hooks-lint"])
    elif lint:
        web.append(
            step(
                "hooks-lint", ["./node_modules/.bin/eslint", "--max-warnings=0", *lint]
            )
        )
    if src or any(p.startswith("scripts/check-design-tokens.") for p in app):
        web.append(fast["design-tokens"])
    i18n = (
        "scripts/check-i18n",
        "scripts/i18n-",
        "scripts/check-ui-copy",
        "scripts/ui-copy",
    )
    if src or any(p.startswith(i18n) for p in app):
        web.extend(i18n_steps())
    candidates = {
        root / (path.removesuffix(".mjs").removesuffix(".test") + ".test.mjs")
        for path in paths
        if path.endswith(".mjs")
    }
    tests = changed_contracts(candidates) if candidates else []
    if tests:
        web.append(step("node-contracts", ["node", "--test", *tests]))
    if src:
        related = [
            "./node_modules/.bin/vitest",
            "related",
            "--run",
            "--passWithNoTests",
        ]
        web.append(step("related-tests", [*related, *src]))
    if web:
        plans["web"] = web
    if any(
        p.endswith(".py") and p.startswith(("scripts/", "openbb/", "e2e/")) for p in app
    ):
        plans["python"] = [fast["ruff-check"], fast["ruff-format"]]
    if any(p.startswith("src-tauri/") and p.endswith(".rs") for p in app):
        plans["rust"] = [fast["format"]]
    return plans


def plan(scope, install=False):
    if scope == REPOSITORY:
        return repository_plan()
    if scope == "fast":
        return fast_plan()
    if scope in ("web", "harness"):
        return web_plan(scope == "harness", install)
    return rust_plan(install) if scope == "rust" else python_plan(install)


def setup_steps(scope, steps):
    """Dependency installation only; it never claims verification."""
    if scope == "rust":
        return [
            step("install-cargo", cargo("fetch --locked")),
            python_runtime_step("install-python-runtime", "--ensure"),
            embed_assets_step("install-embed-assets", "--ensure"),
        ]
    return [
        s
        for s in steps
        if s["name"] == "node-version" or s["name"].startswith("install-")
    ]


@contextmanager
def exclusive_lock(path):
    """Hold an flock on `path`; the inode is never unlinked, so waiters stay safe."""
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a+") as handle:
        try:
            fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as error:
            raise RuntimeError(
                f"check resource is busy: {path}; use another checkout or wait for its owner"
            ) from error
        # Close only (no LOCK_UN): a child that inherited the descriptor keeps the
        # lock until it exits, even if this runner is killed first.
        yield handle.fileno()


def group_alive(group):
    rows = subprocess.check_output(["ps", "-axo", "pgid=,stat="], text=True, timeout=5)
    return any(
        parts[0] == str(group) and not parts[1].startswith("Z")
        for parts in (row.split() for row in rows.splitlines())
        if len(parts) >= 2
    )


def stop_process(process):
    """Stop the step's whole process group, including background descendants."""
    for sig in (signal.SIGTERM, signal.SIGKILL):
        try:
            os.killpg(process.pid, sig)
        except ProcessLookupError:
            break
        except PermissionError:
            # Darwin reports EPERM for a group that only holds zombies.
            if (
                sys.platform == "darwin"
                and process.poll() is not None
                and not group_alive(process.pid)
            ):
                break
            raise
        if sig == signal.SIGTERM:
            try:
                process.wait(timeout=2)
            except subprocess.TimeoutExpired:
                pass
    process.wait()


def sample_command(*command):
    try:
        return subprocess.check_output(command, text=True, timeout=1).strip()
    except (OSError, subprocess.SubprocessError) as error:
        return f"unavailable: {error}"


def sample_rust_build(process, target, started):
    rows = sample_command(
        "/bin/ps", "-axo", "pgid=,pid=,ppid=,pcpu=,rss=,state=,etime=,comm="
    )
    # With a new session per step, the group includes Cargo, rustc and their
    # linkers. Record executable names and resource use, without arguments.
    members = []
    for row in rows.splitlines():
        fields = row.split(maxsplit=7)
        if len(fields) == 8 and fields[0] == str(process.pid):
            _, pid, parent, cpu, rss, state, elapsed, executable = fields
            members.append(
                {
                    "pid": int(pid),
                    "parent_pid": int(parent),
                    "cpu_percent": float(cpu),
                    "rss_kib": int(rss),
                    "state": state,
                    "elapsed": elapsed,
                    "executable": Path(executable).name,
                }
            )
    members.sort(key=lambda member: member["rss_kib"], reverse=True)
    disk = shutil.disk_usage(target)
    return {
        "elapsed_seconds": round(time.monotonic() - started, 2),
        "logical_cpus": os.cpu_count(),
        "process_group": process.pid,
        "process_count": len(members),
        "processes": members[:64],
        "disk_free_bytes": disk.free,
        "disk_total_bytes": disk.total,
        "vm_stat": sample_command("/usr/bin/vm_stat"),
        "swap": sample_command("/usr/sbin/sysctl", "-n", "vm.swapusage"),
    }


def execute(item, directory, timeout, cancelled, lock_fds=()):
    started = time.monotonic()
    result = {
        **item,
        "started_at": time.time(),
        "log": f"{item['scope']}-{item['name']}.log",
    }
    process = None
    status = None
    trace_build = (
        sys.platform == "darwin"
        and item["name"] == "tests-build"
        and os.environ.get("LOUPIST_TRACE_RUST_BUILD") == "1"
    )
    next_sample = started
    sample_count = 0
    if trace_build:
        result["resources_log"] = "rust-tests-build-resources.jsonl"
    with (
        (directory / result["log"]).open("wb") as log,
        # A short /tmp path leaves room for UNIX socket names created by tests.
        tempfile.TemporaryDirectory(prefix="loupist-check-", dir="/tmp") as temporary,
    ):
        environment = {
            **os.environ,
            "TMPDIR": temporary,
            "TMP": temporary,
            "TEMP": temporary,
            # The gate rebuilds from a sealed tree; incremental session caches
            # only grow target/ (several GB per run) without speeding it up.
            "CARGO_INCREMENTAL": "0",
        }
        if item["name"] == "python-syntax":
            environment["PYTHONPYCACHEPREFIX"] = str(Path(temporary) / "pycache")
        if item["name"] in ("chat-layout", "release-policy"):
            result["command"] = [
                *item["command"],
                "--",
                "--out",
                str(directory.resolve() / item["name"]),
            ]
        try:
            process = subprocess.Popen(
                result["command"],
                cwd=item["cwd"],
                env=environment,
                stdout=log,
                stderr=subprocess.STDOUT,
                start_new_session=True,
                pass_fds=lock_fds,
            )
            while status is None and process.poll() is None:
                if cancelled.wait(0.1):
                    status = "cancelled"
                elif time.monotonic() - started > timeout:
                    status = "timed_out"
                elif (
                    trace_build
                    and sample_count < 180
                    and time.monotonic() >= next_sample
                ):
                    target = Path(item["cwd"]) / environment.get(
                        "CARGO_TARGET_DIR", str(APP / "src-tauri")
                    )
                    # A custom target directory may not exist in the first sample.
                    while not target.exists():
                        target = target.parent
                    try:
                        sample = sample_rust_build(process, target, started)
                        record = json.dumps(sample, separators=(",", ":"))
                        with (directory / result["resources_log"]).open(
                            "a"
                        ) as resources:
                            resources.write(record + "\n")
                        # A hosted job may lose its runner before artifact upload.
                        print(f"[rust build resources] {record}", flush=True)
                    except (OSError, ValueError) as error:
                        print(
                            f"[rust build resources] {error}",
                            file=sys.stderr,
                            flush=True,
                        )
                    sample_count += 1
                    next_sample = time.monotonic() + 30
            if status:
                stop_process(process)
            result["exit_code"] = process.wait()
            result["status"] = status or (
                "passed" if process.returncode == 0 else "failed"
            )
        except (OSError, subprocess.SubprocessError) as error:
            result.update(status=status or "failed", exit_code=None, error=str(error))
            log.write(str(error).encode())
        finally:
            if process is not None:
                try:
                    stop_process(process)  # Also reaps background descendants.
                except (OSError, subprocess.SubprocessError) as error:
                    # A cleanup failure cannot erase the command's own outcome.
                    result["command_status"] = result.get("status")
                    result.update(status=status or "failed", cleanup_error=str(error))
                    log.write(traceback.format_exc().encode())
    result.update(
        duration_seconds=round(time.monotonic() - started, 3), finished_at=time.time()
    )
    return result


def git(*args, cwd, env=None, timeout=60):
    result = subprocess.check_output(
        ["git", *args], cwd=cwd, env=env, stderr=subprocess.DEVNULL, timeout=timeout
    )
    return os.fsdecode(result).rstrip("\n")


def revision():
    """Identify the source under test: commit, dirtiness and a working-tree id.

    The tree id is `git write-tree` over a private copy of the index after
    `git add -A`, so it covers tracked and unignored files; generated Tauri
    schemas are left out because builds rewrite them. Objects it hashes go to
    a temporary object directory, so untracked files never land in the
    repository's object store.
    """
    result = {"commit": None, "dirty": None, "source_tree": None}
    try:
        root = Path(git("rev-parse", "--show-toplevel", cwd=APP))
        try:
            result["commit"] = git("rev-parse", "--verify", "HEAD", cwd=root)
        except subprocess.CalledProcessError:
            pass  # A repository without commits still has a working tree.
        result["dirty"] = bool(git("status", "--porcelain", cwd=root))
        index = Path(
            git("rev-parse", "--path-format=absolute", "--git-path", "index", cwd=root)
        )
        objects = git(
            "rev-parse", "--path-format=absolute", "--git-path", "objects", cwd=root
        )
        with tempfile.TemporaryDirectory() as temporary:
            copy = Path(temporary) / "index"
            if index.exists():
                shutil.copyfile(index, copy)
            scratch_objects = Path(temporary) / "objects"
            scratch_objects.mkdir()
            env = {
                **os.environ,
                "GIT_INDEX_FILE": str(copy),
                "GIT_OBJECT_DIRECTORY": str(scratch_objects),
                "GIT_ALTERNATE_OBJECT_DIRECTORIES": objects,
            }
            git("add", "-A", "--", ".", cwd=root, env=env, timeout=300)
            git(
                "rm",
                "-r",
                "-q",
                "--cached",
                "--ignore-unmatch",
                "--",
                "apps/loupist/src-tauri/gen",
                cwd=root,
                env=env,
            )
            result["source_tree"] = git("write-tree", cwd=root, env=env)
    except (OSError, subprocess.SubprocessError) as error:
        result["source_error"] = str(error) or type(error).__name__
    return result


def guard_active_app(scope, install):
    """Do not replace dependencies or rebuild Rust under a live native session."""
    if scope != "rust" and not install:
        return
    path = APP / "e2e/artifacts/current-session.json"
    if not path.exists():
        return
    try:
        session = json.loads(path.read_text())
        pid = session.get("launcherPid")
        if not isinstance(pid, int) or pid <= 0:
            raise ValueError("missing launcher identity")
        process = subprocess.run(
            ["ps", "-p", str(pid), "-o", "lstart=", "-o", "stat="],
            capture_output=True,
            text=True,
            timeout=5,
            env={**os.environ, "LC_ALL": "C"},
        )
        identity = process.stdout.strip().rsplit(None, 1)
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        raise RuntimeError(
            "Cannot verify the existing app receipt; preserve it and inspect its owner before installing or running Rust checks."
        ) from error
    live = (
        process.returncode == 0
        and len(identity) == 2
        and not identity[1].startswith("Z")
    )
    if live and identity[0].strip() == session.get("launcherStartedAt"):
        raise RuntimeError(
            "This checkout has a live native app session. Dependency installation and Rust checks can interrupt it; use a separate checkout or wait for its owner to stop it. No app was stopped."
        )


def prune_old_runs(output, now=None):
    """Remove run directories older than the retention window; nothing else."""
    cutoff = (now or time.time()) - RETENTION_SECONDS
    for path in output.glob("????????T??????Z-????????"):
        try:
            created = calendar.timegm(time.strptime(path.name[:16], "%Y%m%dT%H%M%SZ"))
        except ValueError:
            continue
        if created < cutoff and path.is_dir() and not path.is_symlink():
            shutil.rmtree(path, ignore_errors=True)


def run(
    scopes, output, timeout, install=False, setup_only=False, plans=None, lock_root=None
):
    output.mkdir(parents=True, exist_ok=True)
    directory = (
        output
        / f"{time.strftime('%Y%m%dT%H%M%SZ', time.gmtime())}-{uuid.uuid4().hex[:8]}"
    )
    directory.mkdir(mode=0o700)
    lock_root = lock_root or output / ".locks"
    receipt = {
        "schema": 1,
        "kind": "loupist-check-run",
        "status": "running",
        "started_at": time.time(),
        "finished_at": None,
        "revision": revision(),
        "host": {
            "system": platform.system(),
            "machine": platform.machine(),
            "python": platform.python_version(),
        },
        "requested_scopes": list(scopes),
        "step_timeout_seconds": timeout,
        "install": install,
        "setup_only": setup_only,
        "steps": [],
        "errors": [],
    }
    for scope in scopes:
        selected = plans[scope] if plans is not None else plan(scope, install)
        if setup_only:
            selected = setup_steps(scope, selected)
        receipt["steps"] += [
            {**item, "scope": scope, "status": "not_run"} for item in selected
        ]

    def save():
        temporary = directory / "receipt.tmp"
        temporary.write_text(json.dumps(receipt, indent=2) + "\n")
        temporary.replace(directory / "receipt.json")

    def fail(scope, message):
        receipt["errors"].append({"scope": scope, "error": message})
        print(f"[{scope}] {message}", file=sys.stderr, flush=True)

    def run_scope(scope):
        indices = [
            i for i, item in enumerate(receipt["steps"]) if item["scope"] == scope
        ]
        python_installs = [
            s
            for s in receipt["steps"]
            if s["scope"] == "python" and s["name"].startswith("install-")
        ]
        if (
            scope == "rust"
            and not setup_only
            and any(s["status"] != "passed" for s in python_installs)
        ):
            return fail(
                scope, "Rust checks require successful Python dependency installation"
            )
        lock = lock_root / ("web.lock" if scope == "harness" else f"{scope}.lock")
        try:
            with exclusive_lock(lock) as lock_fd:
                guard_active_app(scope, install)
                for index in indices:
                    if cancelled.is_set():
                        return
                    item = receipt["steps"][index]
                    item.update(status="running", log=f"{scope}-{item['name']}.log")
                    save()
                    print(f"[{scope}] {item['name']} started", flush=True)
                    result = execute(item, directory, timeout, cancelled, (lock_fd,))
                    receipt["steps"][index] = result
                    save()
                    print(
                        f"[{scope}] {item['name']}: {result['status']} ({result['duration_seconds']}s)",
                        flush=True,
                    )
                    if result["status"] != "passed":
                        return  # Later scopes still run, so their evidence is kept.
        except Exception as error:
            for index in indices:
                if receipt["steps"][index]["status"] == "running":
                    receipt["steps"][index].update(
                        status="failed", error=str(error), finished_at=time.time()
                    )
                    with (directory / receipt["steps"][index]["log"]).open("a") as log:
                        log.write(traceback.format_exc())
            fail(scope, str(error))

    cancelled = threading.Event()
    previous = {}
    if threading.current_thread() is threading.main_thread():
        for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGHUP):
            previous[sig] = signal.signal(sig, lambda _sig, _frame: cancelled.set())
    try:
        save()
        print(f"Check evidence: {directory / 'receipt.json'}", flush=True)
        ordered = [s for s in scopes if s not in SCOPES] + [
            scope for scope in SCOPES if scope in scopes
        ]
        for scope in ordered:
            if not cancelled.is_set():
                run_scope(scope)
        receipt["revision_after"] = revision()
        before, after = (
            receipt["revision"]["source_tree"],
            receipt["revision_after"]["source_tree"],
        )
        receipt["source_changed_during_run"] = (
            before != after if before and after else None
        )
        if not before or not after:
            fail(
                "source",
                "Source fingerprint unavailable; step outcomes are retained, but source qualification failed.",
            )
        elif before != after:
            fail(
                "source",
                "Source changed during checks; step outcomes are retained, but this run cannot qualify one source state.",
            )
        passed = not receipt["errors"] and all(
            item["status"] == "passed" for item in receipt["steps"]
        )
        receipt["status"] = (
            "cancelled" if cancelled.is_set() else "passed" if passed else "failed"
        )
        receipt["finished_at"] = time.time()
        receipt["duration_seconds"] = round(
            receipt["finished_at"] - receipt["started_at"], 3
        )
        save()
    finally:
        for sig, handler in previous.items():
            signal.signal(sig, handler)
    print(f"Checks {receipt['status']}: {directory / 'receipt.json'}", flush=True)
    for item in receipt["steps"]:
        if item["status"] in ("failed", "timed_out", "cancelled"):
            print(f"Failure log: {directory / item['log']}", file=sys.stderr)
    return receipt, directory


def positive(value):
    number = int(value)
    if number <= 0:
        raise argparse.ArgumentTypeError("must be greater than zero")
    return number


def main(argv=None):
    parser = argparse.ArgumentParser(
        description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter
    )
    parser.add_argument(
        "scope",
        nargs="?",
        choices=(
            "all",
            "web",
            "rust",
            "python",
            "harness",
            "fast",
            "changed",
            REPOSITORY,
        ),
        default="all",
    )
    parser.add_argument(
        "--affected",
        action="store_true",
        help="with all: run the repository checks and only the scopes this "
        "checkout's changes select, using CI's path classifier",
    )
    parser.add_argument(
        "--base",
        help="revision for changed or --affected (default: origin/main)",
    )
    parser.add_argument(
        "--timeout",
        type=positive,
        default=1800,
        help="seconds per command (default: 1800)",
    )
    parser.add_argument(
        "--install", action="store_true", help="install locked dependencies first"
    )
    parser.add_argument(
        "--setup-only", action="store_true", help="install locked dependencies and stop"
    )
    parser.add_argument(
        "--list",
        action="store_true",
        help="print the planned steps without running them",
    )
    parser.add_argument(
        "--only",
        help="comma-separated step names to run from the selected scope (see --list)",
    )
    parser.add_argument(
        "--shard",
        help="run one Vitest shard, such as 1/2, in the renderer-tests step",
    )
    parser.add_argument(
        "--rust-test-partition",
        choices=("heavy", "complement", *HEAVY_SHARDS),
        help="select a macOS CI partition of the all-target Rust tests",
    )
    parser.add_argument("--output", type=Path, default=APP / "output/checks")
    args = parser.parse_args(argv)
    if os.name != "posix":
        parser.error("run the POSIX check gate on macOS or Linux")
    if not shutil.which("git"):
        parser.error("git is required for source evidence")
    if args.affected and args.scope != "all":
        parser.error("--affected narrows the all scope; drop the named scope")
    if args.rust_test_partition and (
        args.scope != "rust"
        or sys.platform != "darwin"
        or os.environ.get("GITHUB_ACTIONS") != "true"
        or args.setup_only
    ):
        parser.error(
            "--rust-test-partition requires the macOS GitHub Actions Rust scope"
        )
    install = args.install or args.setup_only
    if args.scope == "changed":
        if install:
            parser.error("changed uses existing dependencies")
        base = args.base or "origin/main"
        if args.base is None:
            try:
                git("rev-parse", "--verify", base, cwd=APP)
            except subprocess.CalledProcessError:
                base = "main"
        try:
            paths = changed_paths(base)
        except (OSError, subprocess.SubprocessError) as error:
            parser.error(
                f"cannot compare with {base} ({error}). Fetch history or pass --base <revision>"
            )
        report_scopes(paths)
        try:
            plans = changed_plans(paths)
        except (OSError, ValueError) as error:
            parser.error(str(error))
        scopes = list(plans)
        print("Quick checks only. Run the affected gate on the final tree.")
    else:
        if args.affected:
            scopes = [REPOSITORY, *affected_scopes(args.base or "origin/main")]
        else:
            scopes = list(SCOPES) if args.scope == "all" else [args.scope]
        plans = {
            scope: web_plan(False, install, repository_checks=False)
            if scope == "web" and args.affected and args.only is None
            else plan(scope, install)
            for scope in scopes
        }
    if args.rust_test_partition:
        plans["rust"] = rust_plan(install, args.rust_test_partition)
    if args.affected and install and "rust" in scopes:
        # Rust host tests run the locked Node and OpenBB installs, as CI's legs do.
        for needed in ("web", "python"):
            if needed not in scopes:
                plans[needed] = setup_steps(needed, plan(needed, True))
        scopes = [REPOSITORY, *(scope for scope in SCOPES if scope in plans)]
    if args.only is not None:
        wanted = {name for name in args.only.split(",") if name}
        known = {item["name"] for steps in plans.values() for item in steps}
        if not wanted or wanted - known:
            parser.error(
                f"--only names unknown steps {sorted(wanted - known) or '(none)'}; "
                f"choose from {sorted(known)}"
            )
        plans = {
            scope: [item for item in steps if item["name"] in wanted]
            for scope, steps in plans.items()
        }
    if args.shard is not None:
        index, _, total = args.shard.partition("/")
        renderer = [
            i for s in plans.values() for i in s if i["name"] == "renderer-tests"
        ]
        if not (index.isdigit() and total.isdigit() and 0 < int(index) <= int(total)):
            parser.error("--shard must be INDEX/TOTAL, such as 1/2")
        if not renderer:
            parser.error("--shard needs a plan that includes renderer-tests")
        for item in renderer:
            item["command"] = [*item["command"], "--", f"--shard={args.shard}"]
    if args.list:
        for scope in scopes:
            steps = plans[scope]
            for item in setup_steps(scope, steps) if args.setup_only else steps:
                words = [part.replace(f"{APP}/", "") for part in item["command"]]
                shown = " ".join(w if len(w) <= 40 else w[:37] + "..." for w in words)
                print(f"[{scope}] {item['name']}: {shown[:160]}")
        return 0
    output = args.output.resolve()
    if output == APP / "output/checks":
        prune_old_runs(output)
    receipt, _ = run(scopes, output, args.timeout, install, args.setup_only, plans)
    return 0 if receipt["status"] == "passed" else 1


if __name__ == "__main__":
    sys.exit(main())

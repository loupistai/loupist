#!/bin/sh
# One native case (native-cases.mjs) on fresh isolated app data, then on the same
# app data after a relaunch when the case has a restart phase.
#   run-native-case.sh <case> [--repeat <n>]   n runs in a row; stops at the first failure
#   run-native-case.sh --all                   every case once (test:persistence ends with this)
#   run-native-case.sh --list
# Each run prints its time; a case lands after three consecutive passes (README, Writing a case).
set -eu
umask 077

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)

usage() {
    echo "usage: $0 <case> [--repeat <n>] | --all | --list" >&2
    exit 1
}

# Arguments are read before the GUI lease, so --list and a mistyped call need no display.
CASES=
REPEAT=1
case "${1:-}" in
    --list)
        [ "$#" -eq 1 ] || usage
        exec node "$SCRIPT_DIR/native-cases.mjs" --list
        ;;
    --all)
        [ "$#" -eq 1 ] || usage
        CASES=$(node "$SCRIPT_DIR/native-cases.mjs" --list)
        ;;
    ""|-*) usage ;;
    *)
        CASES=$1
        if [ "$#" -gt 1 ]; then
            [ "$#" -eq 3 ] && [ "$2" = "--repeat" ] || usage
            case "$3" in
                ''|*[!0-9]*|0*) usage ;;
            esac
            REPEAT=$3
        fi
        node "$SCRIPT_DIR/native-cases.mjs" --describe "$CASES" >/dev/null || usage
        ;;
esac

# Keep one native GUI owner across checkouts and suite restarts.
if [ "${LOUPIST_GUI_LEASE_ENTRY:-}" != "$$:$0" ]; then
    exec python3 "$SCRIPT_DIR/native_ui_lease.py" "$0" "$@"
fi
E2E_STARTUP_TIMEOUT_MS=${LOUPIST_E2E_STARTUP_TIMEOUT_MS:-300000}
STATE_ROOT=
SESSION_INFO=
RUN_LOG=
APP_PID=

# No secret and no network: the e2e catalog marker opens the shell without a sign-in.
export LOUPIST_E2E_PROVIDER_READY=1

cleanup_app() {
    if [ -n "$APP_PID" ] && kill -0 "$APP_PID" 2>/dev/null; then
        kill "$APP_PID" 2>/dev/null || true
        wait "$APP_PID" 2>/dev/null || true
    fi
    APP_PID=
    if [ -n "$SESSION_INFO" ]; then rm -f -- "$SESSION_INFO"; fi
}

cleanup() {
    status=$?
    trap - EXIT HUP INT TERM
    cleanup_app
    if [ -n "$RUN_LOG" ]; then rm -f -- "$RUN_LOG"; fi
    if [ -n "$STATE_ROOT" ]; then rm -rf -- "$STATE_ROOT"; fi
    exit "$status"
}
trap cleanup EXIT
trap 'exit 129' HUP
trap 'exit 130' INT
trap 'exit 143' TERM

# Each launch binds its own Vite port; the next one waits until that listener has closed.
wait_for_dev_server_exit() {
    DEV_PORT="$1" node --input-type=module -e '
import net from "node:net";
const port = Number(process.env.DEV_PORT);
const deadline = Date.now() + 15_000;
const open = (host) => new Promise((resolve) => {
  const socket = net.createConnection({ host, port });
  socket.setTimeout(200);
  socket.once("connect", () => { socket.destroy(); resolve(true); });
  for (const event of ["error", "timeout"]) socket.once(event, () => { socket.destroy(); resolve(false); });
});
while (Date.now() < deadline) {
  if (!(await open("127.0.0.1")) && !(await open("::1"))) process.exit(0);
  await new Promise((resolve) => setTimeout(resolve, 100));
}
throw new Error(`Loupist dev server on port ${port} did not exit within 15 seconds`);
'
}

# run_phase <case> <phase>: launch on $STATE_ROOT/app (fresh for the first phase) and drive it.
run_phase() {
    : >"$RUN_LOG"
    rm -f -- "$SESSION_INFO"
    LOUPIST_E2E_WORKSPACE_DIR="$STATE_ROOT/app/workspace" \
    LOUPIST_E2E_STATE_DIR="$STATE_ROOT/app" \
    LOUPIST_E2E_SESSION_INFO="$SESSION_INFO" \
        "$SCRIPT_DIR/run-app.sh" >"$RUN_LOG" 2>&1 &
    APP_PID=$!
    if ! node "$SCRIPT_DIR/wait-session.mjs" --pid "$APP_PID" --session "$SESSION_INFO" \
        --timeout-ms "$E2E_STARTUP_TIMEOUT_MS"; then
        cat "$RUN_LOG" >&2
        echo "Loupist exited before case $1 ($2) was ready." >&2
        return 1
    fi
    dev_port=$(node -e 'const s=JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")); console.log(new URL(s.devUrl).port)' "$SESSION_INFO")
    if ! node "$SCRIPT_DIR/native-cases.mjs" "$SESSION_INFO" "$1" "$2" "$STATE_ROOT"; then
        tail -n 100 "$RUN_LOG" >&2
        return 1
    fi
    cleanup_app
    if [ "${LOUPIST_E2E_REUSE_DEV_SERVER:-}" != "1" ]; then
        wait_for_dev_server_exit "$dev_port"
    fi
}

for name in $CASES; do
    description=$(node "$SCRIPT_DIR/native-cases.mjs" --describe "$name")
    skip=$(printf '%s\n' "$description" | sed -n 's/^skip=//p')
    if [ -n "$skip" ]; then
        echo "• case $name ... skipped: $skip"
        continue
    fi
    phases=$(printf '%s\n' "$description" | sed -n 's/^phases=//p')
    # The case's launch variables (fixture seeds and scripted models) for each of its launches;
    # a seed acts only on fresh app data.
    launch=$(printf '%s\n' "$description" | sed -n 's/^env=//p')
    for assignment in $launch; do export "${assignment?}"; done
    times=
    run=1
    while [ "$run" -le "$REPEAT" ]; do
        STATE_ROOT=$(mktemp -d "${TMPDIR:-/tmp}/loupist-case-e2e.XXXXXX")
        SESSION_INFO="$STATE_ROOT/session.json"
        RUN_LOG="$STATE_ROOT/app.log"
        mkdir -p "$STATE_ROOT/app/workspace"
        started=$(date +%s)
        for phase in $phases; do
            if ! run_phase "$name" "$phase"; then
                echo "case $name failed in run $run of $REPEAT ($phase)${times:+; earlier runs:$times}" >&2
                exit 1
            fi
        done
        seconds=$(( $(date +%s) - started ))
        times="$times ${seconds}s"
        echo "case $name run $run/$REPEAT passed in ${seconds}s"
        rm -rf -- "$STATE_ROOT"
        STATE_ROOT=
        run=$((run + 1))
    done
    for assignment in $launch; do unset "${assignment%%=*}"; done
    if [ "$REPEAT" -gt 1 ]; then echo "case $name: $REPEAT consecutive passes (${times# })"; fi
done

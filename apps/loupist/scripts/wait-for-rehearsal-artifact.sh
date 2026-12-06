#!/bin/bash
# Both build runners need the same disposable key. Exchange only the public
# key and installer, within this run attempt, while its signer is still alive.
set -euo pipefail
name="$1-${GITHUB_RUN_ATTEMPT}"
api="repos/$GITHUB_REPOSITORY/actions/runs/$GITHUB_RUN_ID/artifacts?name=$name"
while true; do
    count=$(gh api "$api" --jq '[.artifacts[] | select(.expired == false)] | length')
    case "$count" in
        0) sleep 20 ;;
        1) exit 0 ;;
        *) echo "Expected one current-run artifact named $name, found $count" >&2; exit 1 ;;
    esac
done

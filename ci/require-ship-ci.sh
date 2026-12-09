#!/usr/bin/env bash
# gstack-pregate passes test file arguments. The aggregate quality job covers
# every active component, so there is no per-file native runner here.
set -euo pipefail

if command -v gstack-ci-carry >/dev/null 2>&1; then
    carry=$(command -v gstack-ci-carry)
else
    top=$(git rev-parse --show-toplevel)
    carry=''
    for root in "${GSTACK_ROOT:-}" "$top/.agents/skills/gstack" \
        "${CODEX_HOME:-$HOME/.codex}/skills/gstack" \
        "${CLAUDE_CONFIG_DIR:-$HOME/.claude}/skills/gstack"; do
        if [[ -n "$root" && -x "$root/bin/gstack-ci-carry" ]]; then
            carry="$root/bin/gstack-ci-carry"
            break
        fi
    done
fi
if [[ -z "$carry" ]]; then
    printf '%s\n' 'gstack-ci-carry is required to verify the GitHub quality run.' >&2
    exit 2
fi

# Do not turn a missing, red or stale CI run into a passing local check.
printf '%s\n' 'Checking the required GitHub quality job; no native tests run locally.'
exec "$carry" find --base main --profile quality-required \
    --command './quality gate --stage commit --base origin/main --head HEAD' \
    --allow-repo-commands

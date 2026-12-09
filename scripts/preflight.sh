#!/bin/bash
# Pre-flight Guard stage. Runs after clone, before build.
# Usage: preflight.sh REPO_NAME DEPLOYMENT_ID
# GUARD_MODE: off | warn (default) | block
# Exit codes: 0 continue, 3 blocked by the guard, anything else = guard error (pipeline.sh fails open)
set -euo pipefail
. ./common.sh

REPO_NAME="${1:-}"
DEPLOYMENT_ID="${2:-}"

validate_args "REPO_NAME" "$REPO_NAME" "DEPLOYMENT_ID" "$DEPLOYMENT_ID"

GUARD_MODE="${GUARD_MODE:-warn}"
case "$GUARD_MODE" in
    off)
        log_info "Pre-flight Guard is off (GUARD_MODE=off)"
        exit 0
        ;;
    warn|block) ;;
    *)
        log_warn "Unknown GUARD_MODE '$GUARD_MODE' — using warn"
        GUARD_MODE="warn"
        ;;
esac

# Sentinel deploys itself through PM2 (no Dockerfile), so it is never blocked.
if [ "$(echo "$REPO_NAME" | tr '[:upper:]' '[:lower:]')" = "sentinel" ]; then
    export GUARD_REQUIRE_DOCKERFILE=0   # no Dockerfile to check on a PM2 self-deploy
    if [ "$GUARD_MODE" = "block" ]; then
        log_info "Sentinel self-deploy: Pre-flight Guard runs in warn mode"
        GUARD_MODE="warn"
    fi
fi

NODE_BIN="${NODE_BIN:-$(command -v node || true)}"
if [ -z "$NODE_BIN" ]; then
    log_warn "node not found — skipping Pre-flight Guard"
    exit 0
fi

SOURCE_DIR="$REPOS_DIR/$REPO_NAME/${SOURCE_SUBDIR:-source}"
REPORT_DIR="$REPOS_DIR/$REPO_NAME/preflight"   # NOT deployments/: listAll() parses every .json there
REPORT_FILE="$REPORT_DIR/$DEPLOYMENT_ID.json"
mkdir -p "$REPORT_DIR"

# Add-on 5 (Env Drift Check) compares what the code reads with the variables set for this deployment.
# Only the path is passed; the CLI reads variable NAMES from it and never keeps the values.
export GUARD_ENV_FILE="${GUARD_ENV_FILE:-$REPOS_DIR/$REPO_NAME/.env.deployment}"
# Add-on 7 (AI Review) finds the previously deployed commit from these, and caches its result there.
export GUARD_APP_DIR="$REPOS_DIR/$REPO_NAME"
export GUARD_DEPLOYMENT_ID="$DEPLOYMENT_ID"

log_info "Pre-flight Guard ($GUARD_MODE): scanning $SOURCE_DIR"

OUT_FILE=$(mktemp)
trap 'rm -f "$OUT_FILE"' EXIT

GUARD_RC=0
"$NODE_BIN" ./preflight-cli.js "$SOURCE_DIR" "$REPORT_FILE" "$GUARD_MODE" > "$OUT_FILE" 2>&1 || GUARD_RC=$?

while IFS= read -r line; do
    log_info "$line"
done < "$OUT_FILE"

exit "$GUARD_RC"

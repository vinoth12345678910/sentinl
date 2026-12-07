#!/bin/bash
set -euo pipefail
. ./common.sh

REPO_NAME="$1"
REPO_URL="$2"
COMMIT_HASH="$3"
DEPLOYMENT_ID="$4"
BRANCH="${5:-main}"

validate_args "REPO_NAME" "$REPO_NAME" "REPO_URL" "$REPO_URL" "COMMIT_HASH" "$COMMIT_HASH" "DEPLOYMENT_ID" "$DEPLOYMENT_ID"

# Validate repo_url is from github.com
if ! echo "$REPO_URL" | grep -qE '^https://github\.com/'; then
    log_error "Invalid repository URL: only GitHub.com URLs are allowed"
    update_state "FAILED_AT_CLONE" "Invalid repository URL"
    exit 1
fi

# Validate commit hash is 40-char hex (or 'initial-import' for first deploy)
if echo "$COMMIT_HASH" | grep -qE '^[a-f0-9]{40}$'; then
    HAS_VALID_HASH=true
else
    HAS_VALID_HASH=false
    log_warn "Commit hash '$COMMIT_HASH' is not 40-char hex — skipping commit checkout, using default branch"
fi

log_info "Starting clone/pull for $REPO_NAME"

PATH_DIR="$REPOS_DIR/$REPO_NAME/${SOURCE_SUBDIR:-source}"
LOG_DIR="$REPOS_DIR/$REPO_NAME/logs"
mkdir -p "$LOG_DIR" || { update_state "FAILED_AT_CLONE" "Cannot create log directory"; exit 1; }
LOG_FILE="$LOG_DIR/sentinel.log"

if [ -d "$PATH_DIR" ]; then
    log_info "Repository exists. Pulling latest changes"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [INFO] [$DEPLOYMENT_ID] Repository already exists. Pulling latest changes of repo:$REPO_NAME" >> "$LOG_FILE" || true

    cd "$PATH_DIR" || { update_state "FAILED_AT_CLONE"; exit 1; }
    git fetch origin || { update_state "FAILED_AT_CLONE"; exit 1; }
    git checkout "$BRANCH" || { update_state "FAILED_AT_CLONE"; exit 1; }
    git reset --hard "origin/$BRANCH" || { update_state "FAILED_AT_CLONE"; exit 1; }
    if [ "$HAS_VALID_HASH" = true ]; then
        git checkout "$COMMIT_HASH" || { update_state "FAILED_AT_CLONE"; exit 1; }
    fi

else
    log_info "Repository does not exist. Cloning"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [INFO] [$DEPLOYMENT_ID] Repository does not exist. Cloning of repo:$REPO_NAME" >> "$LOG_FILE" || true

    mkdir -p "$REPOS_DIR/$REPO_NAME" || { update_state "FAILED_AT_CLONE" "Cannot create repo directory"; exit 1; }
    git clone "$REPO_URL" "$PATH_DIR" || { update_state "FAILED_AT_CLONE"; exit 1; }

    cd "$PATH_DIR" || { update_state "FAILED_AT_CLONE"; exit 1; }
    if [ -n "$BRANCH" ]; then
        git checkout "$BRANCH" 2>/dev/null || git checkout -b "$BRANCH" "origin/$BRANCH" || { update_state "FAILED_AT_CLONE"; exit 1; }
    fi
    if [ "$HAS_VALID_HASH" = true ]; then
        git checkout "$COMMIT_HASH" || { update_state "FAILED_AT_CLONE"; exit 1; }
    fi
fi

RESOLVED_SHA=$(git rev-parse HEAD 2>/dev/null || echo "")
update_state "CLONED" "" "$RESOLVED_SHA"
log_info "Clone/pull completed successfully (${RESOLVED_SHA:0:7})"
exit 0

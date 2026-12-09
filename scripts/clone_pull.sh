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

# Turn git's error into something a person can act on, report it as the deployment's failure reason, and stop.
# (The GitHub token, when there is one, reaches git through the environment, so it can never appear in this output.)
clone_fail() {
    local raw="$1" reason detail
    # The line that says what went wrong: the first "fatal:"/"error:" line, else the last non-empty one.
    detail="$(printf '%s\n' "$raw" | grep -m1 -E '^(fatal|error):' || printf '%s\n' "$raw" | grep -v '^$' | tail -1)"
    case "$raw" in
        *"could not read Username"*|*"Authentication failed"*|*"Repository not found"*|*"terminal prompts disabled"*|*"returned error: 403"*|*"returned error: 401"*|*"Could not read from remote repository"*)
            reason="Could not access the repository. It may not exist, or it is private: connect GitHub (Settings) with an account that can read it." ;;
        *"Could not resolve host"*|*"Failed to connect"*|*"Connection timed out"*)
            reason="Could not reach GitHub from this server." ;;
        *"couldn't find remote ref"*|*"did not match any file"*|*"Remote branch"*"not found"*|*"pathspec"*)
            reason="That branch was not found in the repository." ;;
        *)
            reason="Could not get the code: $(printf '%s' "$detail" | cut -c1-160)" ;;
    esac
    log_error "$reason"
    update_state "FAILED_AT_CLONE" "$reason"
    exit 1
}


# A git command that may carry the user's GitHub token (through GIT_CONFIG_*). GitHub rejects an expired or revoked token
# even for a PUBLIC repository, so when the token is refused the command is tried once more without it: public repositories
# keep working, private ones fail with the usual "connect GitHub" message.
git_net() {
    local out
    if out=$("$@" 2>&1); then printf '%s\n' "$out"; return 0; fi
    if [ -n "${GIT_CONFIG_COUNT:-}" ] && printf '%s' "$out" | grep -qiE 'Authentication failed|returned error: 401|Invalid username or password|Bad credentials|could not read Username'; then
        log_warn "GitHub rejected the saved login, so trying without it (a public repository still works). Reconnect GitHub in Settings."
        if out=$(env -u GIT_CONFIG_COUNT -u GIT_CONFIG_KEY_0 -u GIT_CONFIG_VALUE_0 "$@" 2>&1); then printf '%s\n' "$out"; return 0; fi
    fi
    printf '%s\n' "$out"; return 1
}

PATH_DIR="$REPOS_DIR/$REPO_NAME/${SOURCE_SUBDIR:-source}"
LOG_DIR="$REPOS_DIR/$REPO_NAME/logs"
mkdir -p "$LOG_DIR" || { update_state "FAILED_AT_CLONE" "Cannot create log directory"; exit 1; }
LOG_FILE="$LOG_DIR/sentinel.log"

if [ -d "$PATH_DIR" ]; then
    log_info "Repository exists. Pulling latest changes"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [INFO] [$DEPLOYMENT_ID] Repository already exists. Pulling latest changes of repo:$REPO_NAME" >> "$LOG_FILE" || true

    cd "$PATH_DIR" || { update_state "FAILED_AT_CLONE" "The saved code folder is missing"; exit 1; }
    OUT=$(git_net git fetch origin) || clone_fail "$OUT"
    OUT=$(git checkout -- "$BRANCH" 2>&1) || clone_fail "$OUT"
    OUT=$(git reset --hard "origin/$BRANCH" 2>&1) || clone_fail "$OUT"
    if [ "$HAS_VALID_HASH" = true ]; then
        OUT=$(git checkout -- "$COMMIT_HASH" 2>&1) || clone_fail "$OUT"
    fi

else
    log_info "Repository does not exist. Cloning"
    echo "[$(date '+%Y-%m-%d %H:%M:%S')] [INFO] [$DEPLOYMENT_ID] Repository does not exist. Cloning of repo:$REPO_NAME" >> "$LOG_FILE" || true

    mkdir -p "$REPOS_DIR/$REPO_NAME" || { update_state "FAILED_AT_CLONE" "Cannot create repo directory"; exit 1; }
    OUT=$(git_net git clone "$REPO_URL" "$PATH_DIR") || { rm -rf "$PATH_DIR"; clone_fail "$OUT"; }

    cd "$PATH_DIR" || { update_state "FAILED_AT_CLONE" "The saved code folder is missing"; exit 1; }
    if [ -n "$BRANCH" ]; then
        git checkout -- "$BRANCH" >/dev/null 2>&1 || { OUT=$(git checkout -b "$BRANCH" -- "origin/$BRANCH" 2>&1) || clone_fail "$OUT"; }
    fi
    if [ "$HAS_VALID_HASH" = true ]; then
        OUT=$(git checkout -- "$COMMIT_HASH" 2>&1) || clone_fail "$OUT"
    fi
fi

RESOLVED_SHA=$(git rev-parse HEAD 2>/dev/null || echo "")
update_state "CLONED" "" "$RESOLVED_SHA"
log_info "Clone/pull completed successfully (${RESOLVED_SHA:0:7})"
exit 0

#!/bin/bash
set -euo pipefail
umask 077
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
. "$SCRIPT_DIR/common.sh"

REPO_NAME="${1:-}"

validate_args "REPO_NAME" "$REPO_NAME"
if ! echo "$REPO_NAME" | grep -qE '^[a-zA-Z0-9_-]+$'; then
    log_error "Invalid REPO_NAME: $REPO_NAME"
    exit 1
fi

log_info "Starting backup for $REPO_NAME"

REPO_DIR="$REPOS_DIR/$REPO_NAME"
BACKUP_DIR="$REPO_DIR/backups"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"

TIMESTAMP=$(date +"%Y%m%d-%H%M%S")

ARCHIVE_NAME="backup-$TIMESTAMP.tar.gz"

tar -czf "$BACKUP_DIR/$ARCHIVE_NAME" --exclude="backups" "$REPO_DIR" || exit 1

cd "$BACKUP_DIR" || exit 1

shopt -s nullglob
archives=(*.tar.gz)
if [ "${#archives[@]}" -gt 5 ]; then
    ls -tp "${archives[@]}" | tail -n +6 | xargs -r rm --
fi
shopt -u nullglob

exit 0
#!/bin/bash
set -euo pipefail
. ./common.sh

REPO_NAME="${1:-}"
DEPLOYMENT_ID="${2:-}"

validate_args "REPO_NAME" "$REPO_NAME" "DEPLOYMENT_ID" "$DEPLOYMENT_ID"

log_info "Starting build for $REPO_NAME"

IMAGE_NAME=$(echo "$REPO_NAME" | tr '[:upper:]' '[:lower:]')
IMAGE_TAG="$IMAGE_NAME:$DEPLOYMENT_ID"

REPO_DIR="$REPOS_DIR/$REPO_NAME"
SOURCE_DIR="$REPO_DIR/${SOURCE_SUBDIR:-source}"
BUILDS_DIR="$REPO_DIR/builds"

# Limits — override through the environment. Defaults are conservative.
BUILD_MIN_FREE_MB="${BUILD_MIN_FREE_MB:-1024}"      # refuse to build with less free disk than this
BUILD_TIMEOUT="${BUILD_TIMEOUT:-540}"               # seconds; pipeline.sh allows 600 per step
BUILD_KEEP_ARCHIVES="${BUILD_KEEP_ARCHIVES:-5}"     # source snapshots kept per app
BUILD_KEEP_IMAGES="${BUILD_KEEP_IMAGES:-5}"         # image tags kept per app (active + previous are always kept)
# BUILD_MEMORY / BUILD_CPU_QUOTA are optional `docker build` flags. They are honoured by the
# classic builder only (DOCKER_BUILDKIT=0). When unset, no flag is passed (unchanged behaviour).

fail_build() {
    log_error "$1"
    update_state "FAILED_AT_BUILD" "$1"
    exit 1
}

mkdir -p "$BUILDS_DIR" || fail_build "Cannot create builds directory"

# Disk guard: a full disk during a build breaks every app on the box.
FREE_KB=$(df -Pk "$REPOS_DIR" 2>/dev/null | awk 'NR==2 {print $4}' || true)
if [ -n "${FREE_KB:-}" ] && [ "$FREE_KB" -lt $((BUILD_MIN_FREE_MB * 1024)) ]; then
    fail_build "Not enough free disk space to build ($((FREE_KB / 1024)) MB free, need ${BUILD_MIN_FREE_MB} MB)"
fi

cd "$SOURCE_DIR" || fail_build "Cannot cd to source dir"

BUILD_CMD=(docker build)
if [ -n "${BUILD_MEMORY:-}" ]; then BUILD_CMD+=(--memory "$BUILD_MEMORY"); fi
if [ -n "${BUILD_CPU_QUOTA:-}" ]; then BUILD_CMD+=(--cpu-quota "$BUILD_CPU_QUOTA"); fi
BUILD_CMD+=(--label sentinel.managed=true -t "$IMAGE_TAG" .)
if command -v timeout >/dev/null 2>&1; then
    BUILD_CMD=(timeout "$BUILD_TIMEOUT" "${BUILD_CMD[@]}")
fi

BUILD_RC=0
"${BUILD_CMD[@]}" || BUILD_RC=$?
if [ "$BUILD_RC" -eq 124 ]; then
    fail_build "Docker build timed out after ${BUILD_TIMEOUT}s"
elif [ "$BUILD_RC" -ne 0 ]; then
    fail_build "Docker build failed (exit $BUILD_RC)"
fi

BUILD_FILE="$BUILDS_DIR/current_build.txt"
echo "$IMAGE_TAG" > "$BUILD_FILE" || fail_build "Cannot write build file"

# Source snapshot (without VCS history and dependency folders, which only waste disk)
tar --exclude=.git --exclude=node_modules -czf "$BUILDS_DIR/$DEPLOYMENT_ID.tar.gz" -C "$SOURCE_DIR" . \
    || fail_build "Cannot archive source"

# Retention: keep the newest N source snapshots.
{ ls -1t "$BUILDS_DIR"/*.tar.gz 2>/dev/null | tail -n +$((BUILD_KEEP_ARCHIVES + 1)) | while read -r old; do
    rm -f "$old"
  done; } || true

# Retention: keep the newest N image tags. Never remove the new, active or previous image.
# (`docker rmi` also refuses to remove an image a container is using.)
ACTIVE_IMAGE=$(cat "$REPO_DIR/active_image.txt" 2>/dev/null || true)
PREVIOUS_IMAGE=$(cat "$REPO_DIR/previous_image.txt" 2>/dev/null || true)
{ docker images --format '{{.Repository}}:{{.Tag}}' "$IMAGE_NAME" 2>/dev/null | tail -n +$((BUILD_KEEP_IMAGES + 1)) | while read -r img; do
    if [ "$img" = "$IMAGE_TAG" ] || [ "$img" = "$ACTIVE_IMAGE" ] || [ "$img" = "$PREVIOUS_IMAGE" ]; then continue; fi
    docker rmi "$img" >/dev/null 2>&1 || true
  done; } || true

update_state "BUILT"
log_info "Build completed successfully"
exit 0

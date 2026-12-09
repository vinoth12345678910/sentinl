#!/bin/bash
set -euo pipefail
. ./common.sh

REPO_NAME="${1:-}"
DEPLOYMENT_ID="${2:-}"
HOST_PORT="${3:-}"
CONTAINER_PORT="${4:-}"
HEALTH_PATH="${5:-}"
ENV_FILE="${6:-}"

validate_args "REPO_NAME" "$REPO_NAME" "DEPLOYMENT_ID" "$DEPLOYMENT_ID" "HOST_PORT" "$HOST_PORT" "CONTAINER_PORT" "$CONTAINER_PORT" "HEALTH_PATH" "$HEALTH_PATH"

log_info "Starting deploy for $REPO_NAME"

REPO_DIR="$REPOS_DIR/$REPO_NAME"
if [ -f "$REPO_DIR/quarantined.txt" ]; then
    log_error "$REPO_NAME is quarantined — refusing to deploy"
    update_state "FAILED_AT_DEPLOY" "App is quarantined"
    exit 1
fi
BUILDS_DIR="$REPO_DIR/builds"
BUILD_FILE="$BUILDS_DIR/current_build.txt"
ACTIVE_CONTAINER_FILE="$REPO_DIR/active_container.txt"
ACTIVE_IMAGE_FILE="$REPO_DIR/active_image.txt"
PREVIOUS_IMAGE_FILE="$REPO_DIR/previous_image.txt"
HOST_PORT_FILE="$REPO_DIR/host_port.txt"
CONTAINER_PORT_FILE="$REPO_DIR/container_port.txt"

# PROMOTE_IMAGE is set only when Sentinel promotes a canary: deploy exactly the image the canary proved healthy.
if [ -z "${PROMOTE_IMAGE:-}" ] && [ ! -f "$BUILD_FILE" ]; then
    log_error "Build file not found: $BUILD_FILE"
    update_state "FAILED_AT_DEPLOY"
    exit 1
fi

IMAGE_TAG="${PROMOTE_IMAGE:-$(cat "$BUILD_FILE")}"
log_info "Current image tag: $IMAGE_TAG"

# --- Preview deploy (a branch other than main/master) ---------------------------------------------------------
# A preview must NEVER touch production: it gets its own container (<app>-pv-<slug>) and its own state files under
# previews/<slug>/. It does not use canary or Safe Rollout, does not remove the live container, and does not change
# active_container.txt, active_image.txt, previous_image.txt, host_port.txt or health_path.txt.
if [ -n "${PREVIEW_SLUG:-}" ]; then
    if ! echo "$PREVIEW_SLUG" | grep -qE '^[a-z0-9]([a-z0-9-]{0,38}[a-z0-9])?$'; then
        log_error "Invalid preview slug"
        update_state "FAILED_AT_DEPLOY" "Invalid preview slug"
        exit 1
    fi
    PV_NAME="${REPO_NAME}-pv-${PREVIEW_SLUG}"
    PV_DIR="$REPO_DIR/previews/$PREVIEW_SLUG"
    mkdir -p "$PV_DIR" || { update_state "FAILED_AT_DEPLOY" "Cannot create preview directory"; exit 1; }
    log_info "Preview deploy: container $PV_NAME on port $HOST_PORT (production is not touched)"
    docker rm -f "$PV_NAME" >/dev/null 2>&1 || true
    build_run_opts "$PV_NAME" "$HOST_PORT" "$CONTAINER_PORT" "$ENV_FILE"
    docker run "${RUN_OPTS[@]}" "$IMAGE_TAG" || { update_state "FAILED_AT_DEPLOY"; exit 1; }
    echo "$PV_NAME" > "$PV_DIR/container.txt"
    echo "$IMAGE_TAG" > "$PV_DIR/image.txt"
    echo "$HOST_PORT" > "$PV_DIR/host_port.txt"
    update_state "DEPLOYED"
    log_info "Preview deploy completed successfully"
    exit 0
fi
# ----------------------------------------------------------------------------------------------------------

# --- Canary (strategy "canary", default off) --------------------------------------------------------------
# Instead of replacing the running version, start the new image NEXT TO it as <app>-canary and hand over to
# Sentinel (POST /apps/<app>/canary/begin). Sentinel then sends it a growing share of traffic through nginx and
# promotes it or aborts. Needs a running stable container and an nginx config with the Sentinel upstream block.
# If anything is missing we fall through to the normal deploy below (fail open: a deploy is never lost).
# Exit codes: 21 = canary started (the pipeline stops here), 20 = the canary was not healthy (stable untouched).
DEPLOY_STRATEGY="standard"
if [ -f "$REPO_DIR/strategy.txt" ]; then DEPLOY_STRATEGY=$(tr -d '[:space:]' < "$REPO_DIR/strategy.txt"); fi
# "bluegreen" uses the same hand-over: the new version starts next to the old one; Sentinel moves all traffic to it.
if { [ "$DEPLOY_STRATEGY" = "canary" ] || [ "$DEPLOY_STRATEGY" = "bluegreen" ]; } && [ "${CANARY_PROMOTE:-0}" != "1" ] && [ -f "$ACTIVE_CONTAINER_FILE" ]; then
    LIVE_CONTAINER=$(cat "$ACTIVE_CONTAINER_FILE")
    LIVE_RUNNING=$(docker inspect -f '{{.State.Running}}' "$LIVE_CONTAINER" 2>/dev/null || echo "false")
    NGINX_CONF=$(cat "$REPO_DIR/nginx_conf.txt" 2>/dev/null || echo "")
    if [ "$LIVE_RUNNING" != "true" ]; then
        log_warn "Canary: the stable version is not running — deploying normally"
    elif [ -z "$NGINX_CONF" ] || ! grep -q "sentinel-upstream-begin" "$NGINX_CONF" 2>/dev/null; then
        log_warn "Canary: this app has no nginx config with a traffic split yet — deploying normally"
    else
        CANARY_NAME="${REPO_NAME}-canary"
        if grep -qE '"status": *"(running|promoting|promote_failed)"' "$REPO_DIR/canary/state.json" 2>/dev/null; then
            log_warn "Canary: aborting earlier canary rollout before starting new canary"
            curl -s -o /dev/null -X POST "$BACKEND_URL/apps/$REPO_NAME/canary/abort" \
                -H "Content-Type: application/json" -H "x-api-key: $SENTINEL_API_KEY" \
                -d '{"reason":"Replaced by a newer canary deployment"}' 2>/dev/null || true
        fi
        CANARY_PORT=$(find_free_port || true)
        if [ -z "$CANARY_PORT" ]; then
            log_warn "Canary: no free port — deploying normally"
        else
            docker rm -f "$CANARY_NAME" >/dev/null 2>&1 || true   # leftover of an earlier canary
            log_info "Canary: starting $CANARY_NAME on port $CANARY_PORT"
            build_run_opts "$CANARY_NAME" "$CANARY_PORT" "$CONTAINER_PORT" "$ENV_FILE"
            CANARY_OK=1
            docker run "${RUN_OPTS[@]}" "$IMAGE_TAG" >/dev/null || CANARY_OK=0
            if [ "$CANARY_OK" = "1" ]; then
                ./verify.sh "$REPO_NAME" "$DEPLOYMENT_ID" "http://${HEALTH_HOST:-localhost}:$CANARY_PORT$HEALTH_PATH" || CANARY_OK=0
            fi
            if [ "$CANARY_OK" != "1" ]; then
                docker rm -f "$CANARY_NAME" >/dev/null 2>&1 || true
                log_error "Canary: the new version failed its health checks — the running version was NOT touched"
                update_state "FAILED_AT_VERIFY" "New version failed health checks before the canary started; previous version is still running"
                exit 20
            fi
            CANARY_BODY=$(REPO_NAME="$REPO_NAME" DEPLOYMENT_ID="$DEPLOYMENT_ID" IMAGE_TAG="$IMAGE_TAG" CANARY_PORT="$CANARY_PORT" \
                CANARY_NAME="$CANARY_NAME" HOST_PORT="$HOST_PORT" CONTAINER_PORT="$CONTAINER_PORT" HEALTH_PATH="$HEALTH_PATH" python3 -c "
import os,json,sys
sys.stdout.write(json.dumps({
    'deployment_id': os.environ['DEPLOYMENT_ID'],
    'image': os.environ['IMAGE_TAG'],
    'canary_port': int(os.environ['CANARY_PORT']),
    'canary_container': os.environ['CANARY_NAME'],
    'stable_port': int(os.environ['HOST_PORT']),
    'container_port': int(os.environ['CONTAINER_PORT']),
    'health_path': os.environ['HEALTH_PATH']
}))
" 2>/dev/null || echo "")
            CANARY_HTTP="000"
            if [ -n "$CANARY_BODY" ]; then
                CANARY_HTTP=$(curl -s -o /dev/null -w "%{http_code}" -X POST "$BACKEND_URL/apps/$REPO_NAME/canary/begin" \
                    -H "Content-Type: application/json" -H "x-api-key: $SENTINEL_API_KEY" -d "$CANARY_BODY" 2>/dev/null || echo "000")
            fi
            if [ "$CANARY_HTTP" = "201" ]; then
                update_state "CANARY"
                log_info "Canary started: Sentinel now widens it step by step and promotes or aborts it"
                exit 21
            fi
            log_warn "Canary could not be started (HTTP $CANARY_HTTP) — deploying normally"
            docker rm -f "$CANARY_NAME" >/dev/null 2>&1 || true
        fi
    fi
fi

# A standard deploy replaces the stable version, so an unfinished canary of an older build must end first.
if [ "${CANARY_PROMOTE:-0}" != "1" ] && grep -qE '"status": *"(running|promoting|promote_failed)"' "$REPO_DIR/canary/state.json" 2>/dev/null; then
    log_warn "A canary rollout is still running: aborting it before this deployment replaces the stable version"
    curl -s -o /dev/null -X POST "$BACKEND_URL/apps/$REPO_NAME/canary/abort" \
        -H "Content-Type: application/json" -H "x-api-key: $SENTINEL_API_KEY" \
        -d '{"reason":"Replaced by a standard deployment"}' 2>/dev/null || true
fi
# ----------------------------------------------------------------------------------------------------------

# --- Safe Rollout (SAFE_ROLLOUT=1, default off) ---------------------------------------------
# Start the new image on a spare port and prove it is healthy BEFORE it replaces the running
# version. If it is not healthy, the running version is left untouched and we exit with 20
# (pipeline.sh then skips rollback: there is nothing to roll back).
SAFE_ROLLOUT="${SAFE_ROLLOUT:-0}"
if [ "$SAFE_ROLLOUT" = "1" ] && [ -f "$ACTIVE_CONTAINER_FILE" ]; then
    LIVE_CONTAINER=$(cat "$ACTIVE_CONTAINER_FILE")
    LIVE_RUNNING=$(docker inspect -f '{{.State.Running}}' "$LIVE_CONTAINER" 2>/dev/null || echo "false")
    if [ "$LIVE_RUNNING" = "true" ]; then
        CAND_NAME="${REPO_NAME}-candidate"
        CAND_PORT=$(find_free_port || true)
        if [ -z "$CAND_PORT" ]; then
            log_warn "Safe Rollout: no free port for a candidate — deploying directly"
        else
            cleanup_candidate() { docker rm -f "$CAND_NAME" >/dev/null 2>&1 || true; }
            trap cleanup_candidate EXIT
            trap 'exit 143' TERM INT
            cleanup_candidate   # leftover from an interrupted deploy
            log_info "Safe Rollout: starting candidate $CAND_NAME on port $CAND_PORT"
            build_run_opts "$CAND_NAME" "$CAND_PORT" "$CONTAINER_PORT" "$ENV_FILE"
            CAND_OK=1
            docker run "${RUN_OPTS[@]}" "$IMAGE_TAG" >/dev/null || CAND_OK=0
            if [ "$CAND_OK" = "1" ]; then
                ./verify.sh "$REPO_NAME" "$DEPLOYMENT_ID" "http://${HEALTH_HOST:-localhost}:$CAND_PORT$HEALTH_PATH" || CAND_OK=0
            fi
            cleanup_candidate
            trap - EXIT
            if [ "$CAND_OK" != "1" ]; then
                log_error "Safe Rollout: new version failed health checks — the running version was NOT replaced"
                update_state "FAILED_AT_VERIFY" "New version failed health checks before the switch; previous version is still running"
                exit 20
            fi
            log_info "Safe Rollout: candidate is healthy — switching to the new version"
        fi
    fi
fi
# ----------------------------------------------------------------------------------------------

# Save previous image info before deploying new one
if [ -f "$ACTIVE_CONTAINER_FILE" ]; then
    OLD_CONTAINER=$(cat "$ACTIVE_CONTAINER_FILE")
    if docker inspect "$OLD_CONTAINER" > /dev/null 2>&1; then
        if [ -f "$ACTIVE_IMAGE_FILE" ]; then
            OLD_IMAGE=$(cat "$ACTIVE_IMAGE_FILE")
            echo "$OLD_IMAGE" > "$PREVIOUS_IMAGE_FILE"
            log_info "Saved previous image: $OLD_IMAGE"
        fi
        docker rm -f "$OLD_CONTAINER" || { update_state "FAILED_AT_DEPLOY"; exit 1; }
        log_info "Removed old container: $OLD_CONTAINER"
    else
        log_warn "Old container '$OLD_CONTAINER' not found — skipping stop/rm"
    fi
else
    log_info "No active container found. First deployment."
    # Clean up any leftover failed container from a previous aborted first deploy.
    docker rm -f "$REPO_NAME" >/dev/null 2>&1 || true
fi

build_run_opts "$REPO_NAME" "$HOST_PORT" "$CONTAINER_PORT" "$ENV_FILE"
if [ -n "$ENV_FILE" ] && [ -f "$ENV_FILE" ] && [ -r "$ENV_FILE" ]; then
    log_info "Using env file: $ENV_FILE"
fi
docker run "${RUN_OPTS[@]}" "$IMAGE_TAG" || { update_state "FAILED_AT_DEPLOY"; exit 1; }

echo "$REPO_NAME" > "$ACTIVE_CONTAINER_FILE" || { update_state "FAILED_AT_DEPLOY" "Cannot write active_container_file"; exit 1; }
echo "$IMAGE_TAG" > "$ACTIVE_IMAGE_FILE" || { update_state "FAILED_AT_DEPLOY" "Cannot write active_image_file"; exit 1; }
echo "$HOST_PORT" > "$HOST_PORT_FILE" || { update_state "FAILED_AT_DEPLOY" "Cannot write host_port_file"; exit 1; }
echo "$CONTAINER_PORT" > "$CONTAINER_PORT_FILE" || { update_state "FAILED_AT_DEPLOY" "Cannot write container_port_file"; exit 1; }
echo "$HEALTH_PATH" > "$REPO_DIR/health_path.txt" || { update_state "FAILED_AT_DEPLOY" "Cannot write health_path"; exit 1; }

update_state "DEPLOYED"
log_info "Deploy completed successfully"
exit 0

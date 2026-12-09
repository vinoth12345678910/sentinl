#!/bin/bash
set -euo pipefail
. ./common.sh

REPO_NAME="${1:-}"
DEPLOYMENT_ID="${2:-}"
REPO_URL="${3:-}"
COMMIT_HASH="${4:-}"
HOST_PORT="${5:-}"
CONTAINER_PORT="${6:-}"
HEALTH_PATH="${7:-}"
ENV_FILE="${8:-}"
BRANCH="${9:-main}"

HEALTH_URL="http://${HEALTH_HOST:-localhost}:$HOST_PORT$HEALTH_PATH"

# Where this deploy's code lives under repos/<app>/ ("source", or "source-<slug>" for a fork). It becomes a folder
# name, so only that shape is accepted.
SOURCE_SUBDIR="${SOURCE_SUBDIR:-source}"
case "$SOURCE_SUBDIR" in
    source|source-[a-z0-9]*) ;;
    *) echo "[ERROR] invalid SOURCE_SUBDIR" >&2; exit 1 ;;
esac
case "$SOURCE_SUBDIR" in *[!a-z0-9-]*) echo "[ERROR] invalid SOURCE_SUBDIR" >&2; exit 1 ;; esac
export SOURCE_SUBDIR

IS_PREVIEW=false
PREVIEW_SLUG=""
if [ -n "${PRODUCTION_BRANCH:-}" ]; then
    # The app names its own production branch.
    [ "$BRANCH" = "$PRODUCTION_BRANCH" ] || IS_PREVIEW=true
else
    case "$BRANCH" in
        main|master) ;;
        *) IS_PREVIEW=true ;;
    esac
fi
if [ "$IS_PREVIEW" = true ]; then
    # Same rules as slugify() in src/services/previewNaming.js (a test keeps them identical).
    PREVIEW_SLUG=$(printf '%s' "$BRANCH" | sed 's/[^a-zA-Z0-9-]/-/g' | sed 's/--*/-/g' | sed 's/^-//;s/-$//' | tr '[:upper:]' '[:lower:]' | cut -c1-40 | sed 's/-$//')
    [ -n "$PREVIEW_SLUG" ] || PREVIEW_SLUG="branch"
    export PREVIEW_SLUG
fi

validate_args "REPO_NAME" "$REPO_NAME" "DEPLOYMENT_ID" "$DEPLOYMENT_ID" "REPO_URL" "$REPO_URL" "COMMIT_HASH" "$COMMIT_HASH" "HOST_PORT" "$HOST_PORT" "CONTAINER_PORT" "$CONTAINER_PORT" "HEALTH_PATH" "$HEALTH_PATH"

IS_SENTINEL=false
REPO_NAME_LOWER=$(echo "$REPO_NAME" | tr '[:upper:]' '[:lower:]')
if [ "$REPO_NAME_LOWER" = "sentinel" ]; then
    IS_SENTINEL=true
    log_info "Detected Sentinel self-deploy — using PM2 path"
fi

log_info "Pipeline started for $REPO_NAME (deployment: $DEPLOYMENT_ID)"
update_state "STARTED"

# A quarantined app is frozen on purpose; a deploy would replace the evidence. Release it first.
if [ -f "$REPOS_DIR/$REPO_NAME/quarantined.txt" ]; then
    log_error "App is quarantined — release it before deploying"
    update_state "FAILED" "App is quarantined; release it before deploying"
    exit 1
fi

STEP_TIMEOUT=600  # 10 minutes per step
run_step() {
  local label="$1"
  shift
  log_info "Step: $label"
  # GNU timeout is missing on macOS (coreutils installs it as gtimeout); without either, run with no time limit.
  local TIMEOUT_BIN=""
  if command -v timeout >/dev/null 2>&1; then TIMEOUT_BIN=timeout
  elif command -v gtimeout >/dev/null 2>&1; then TIMEOUT_BIN=gtimeout; fi
  ${TIMEOUT_BIN:+$TIMEOUT_BIN "$STEP_TIMEOUT"} "$@" || {
    local rc=$?
    if [ "$rc" = "124" ]; then
      log_error "Step '$label' timed out after ${STEP_TIMEOUT}s"
    fi
    return "$rc"
  }
}

LOCK_FILE="$REPOS_DIR/$REPO_NAME/.deploy.lock"
CURRENT_TIME=$(date +%s)
LOCK_ACQUIRED=0

cleanup() {
    if [ "$LOCK_ACQUIRED" = "1" ]; then
        rm -f "$LOCK_FILE"
    fi
}

trap cleanup EXIT

if [ -f "$LOCK_FILE" ] && [ "$(wc -l < "$LOCK_FILE" 2>/dev/null || echo 0)" -ge 3 ]; then
    {
        read -r LOCK_TIME
        read -r LOCK_PID
        read -r LOCK_DEPLOY
    } < "$LOCK_FILE"

    AGE=$((CURRENT_TIME - LOCK_TIME))
elif [ -f "$LOCK_FILE" ]; then
    log_warn "Lock file is malformed — removing"
    rm -f "$LOCK_FILE"
fi

if [ -n "${LOCK_PID:-}" ]; then

    if kill -0 "$LOCK_PID" 2>/dev/null && [ "$AGE" -lt 1800 ]; then
        log_error "Deployment already running for $REPO_NAME (lock held by PID $LOCK_PID)"
        update_state "FAILED"
        exit 1
    fi

    log_warn "Removing stale deployment lock (age: ${AGE}s)"
    rm -f "$LOCK_FILE"
fi

{
    echo "$CURRENT_TIME"
    echo "$$"
    echo "$DEPLOYMENT_ID"
} > "$LOCK_FILE"
LOCK_ACQUIRED=1

log_info "Stage 1: Cloning/pulling repository"
run_step "Clone/Pull" ./clone_pull.sh "$REPO_NAME" "$REPO_URL" "$COMMIT_HASH" "$DEPLOYMENT_ID" "${GIT_BRANCH:-$BRANCH}" || {
    log_error "Clone/pull failed"
    update_state "FAILED_AT_CLONE"
    exit 1
}

# Pre-flight Guard (GUARD_MODE=off|warn|block, default warn). Fail-open: only an explicit
# block (exit 3, block mode) stops the deploy; a crash of the guard itself never does.
log_info "Stage 1b: Pre-flight Guard"
GUARD_RC=0
GUARD_ENV_FILE="$ENV_FILE" run_step "Preflight" ./preflight.sh "$REPO_NAME" "$DEPLOYMENT_ID" || GUARD_RC=$?
if [ "$GUARD_RC" -eq 3 ]; then
    log_error "Pre-flight Guard blocked this deployment — see [GUARD] lines above"
    update_state "FAILED_AT_PREFLIGHT" "Pre-flight Guard found blocking issues (for example committed secrets)"
    exit 1
elif [ "$GUARD_RC" -ne 0 ]; then
    log_warn "Pre-flight Guard error (exit $GUARD_RC) — continuing without it"
fi

if [ "$IS_SENTINEL" = true ]; then
    log_info "Stage 2: Deploying Sentinel via PM2"
    # NOTE: under `set -e` a bare failing run_step would exit before $? is read,
    # so capture the exit code with `|| VAR=$?`.
    DEPLOY_EXIT=0
    run_step "Deploy-Sentinel" ./deploy-sentinel.sh "$REPO_NAME" "$DEPLOYMENT_ID" "$HOST_PORT" "$HEALTH_PATH" || DEPLOY_EXIT=$?
    if [ "$DEPLOY_EXIT" -ne 0 ]; then
        log_error "Sentinel self-deploy failed"
        update_state "FAILED_AT_DEPLOY"
        exit 1
    fi
else
    log_info "Stage 2: Building Docker image"
    run_step "Build" ./build.sh "$REPO_NAME" "$DEPLOYMENT_ID" || {
        log_error "Build failed"
        exit 1
    }

    log_info "Stage 3: Deploying container"
    DEPLOY_EXIT=0
    run_step "Deploy" ./deploy.sh "$REPO_NAME" "$DEPLOYMENT_ID" "$HOST_PORT" "$CONTAINER_PORT" "$HEALTH_PATH" "$ENV_FILE" || DEPLOY_EXIT=$?
    if [ "$DEPLOY_EXIT" -eq 20 ]; then
        # Safe Rollout rejected the new version before switching; the old version is still live.
        log_error "Safe Rollout rejected the new version — the previous version is still running (no rollback needed)"
        exit 1
    fi
    if [ "$DEPLOY_EXIT" -eq 21 ]; then
        # Canary: the new version runs next to the stable one and Sentinel promotes or aborts it. The stable
        # version, its nginx config and its domain are unchanged, so the remaining stages must not run.
        log_info "Canary rollout started — Sentinel takes it from here (see the app's Deploy strategy tab)"
        exit 0
    fi
    if [ "$DEPLOY_EXIT" -ne 0 ] && [ "$IS_PREVIEW" = true ]; then
        # A failed preview is removed; there is nothing to roll back and production must stay untouched.
        log_error "Preview deploy failed — removing the preview container (production is untouched)"
        docker rm -f "${REPO_NAME}-pv-${PREVIEW_SLUG}" >/dev/null 2>&1 || true
        update_state "FAILED_AT_DEPLOY"
        exit 1
    fi
    if [ "$DEPLOY_EXIT" -ne 0 ]; then
        log_error "Deploy failed"
        update_state "FAILED_AT_DEPLOY"
        run_step "Rollback" ./rollback.sh "$REPO_NAME" "$DEPLOYMENT_ID" "$HEALTH_URL" "$HOST_PORT" "$CONTAINER_PORT" "$ENV_FILE" || {
            log_error "Rollback also failed"
            update_state "FAILED"
        }
        exit 1
    fi

    log_info "Stage 4: Verifying deployment health"
    VERIFY_EXIT=0
    run_step "Verify" ./verify.sh "$REPO_NAME" "$DEPLOYMENT_ID" "$HEALTH_URL" || VERIFY_EXIT=$?
    if [ "$VERIFY_EXIT" -ne 0 ] && [ "$IS_PREVIEW" = true ]; then
        log_error "Preview verification failed — removing the preview container (production is untouched)"
        docker rm -f "${REPO_NAME}-pv-${PREVIEW_SLUG}" >/dev/null 2>&1 || true
        update_state "FAILED_AT_VERIFY"
        exit 1
    fi
    if [ "$VERIFY_EXIT" -ne 0 ]; then
        log_error "Verification failed — starting rollback"
        update_state "FAILED_AT_VERIFY"
        run_step "Rollback" ./rollback.sh "$REPO_NAME" "$DEPLOYMENT_ID" "$HEALTH_URL" "$HOST_PORT" "$CONTAINER_PORT" "$ENV_FILE" || {
            log_error "Rollback also failed"
            update_state "FAILED"
        }
        exit 1
    fi
fi

log_info "Stage 5: Configuring Nginx reverse proxy"

# Fetch custom domains from backend for this app
CUSTOM_DOMAINS=""
if [ "$IS_PREVIEW" = false ]; then
    APP_DATA=$(curl -s -H "x-api-key: $SENTINEL_API_KEY" "$BACKEND_URL/apps/$REPO_NAME" 2>/dev/null || echo "{}")
    CUSTOM_DOMAINS=$(echo "$APP_DATA" | python3 -c "
import sys,json
try:
    d=json.load(sys.stdin)
    cds=d.get('custom_domains',{})
    # only domains whose owner has been proven (TXT record) are routed
    print(','.join(k for k,v in cds.items() if isinstance(v,dict) and v.get('verified')))
except: print('')
" 2>/dev/null || echo "")
    if [ -n "$CUSTOM_DOMAINS" ]; then
        log_info "Custom domains: $CUSTOM_DOMAINS"
        export CUSTOM_DOMAINS
    fi
fi

# How this app gets its address (set by Sentinel: services/domainService.js routingMode):
#   tunnel  Cloudflare tunnel: Sentinel pushes the routes itself; no nginx, no certificate (Cloudflare serves HTTPS)
#   nginx   nginx on this server (+ certbot)
#   none    no base domain set: the app stays on its port (Admin, Domain sets one up)
BASE_DOMAIN="${BASE_DOMAIN:-}"
ROUTING_MODE="${ROUTING_MODE:-nginx}"
[ -n "$BASE_DOMAIN" ] || ROUTING_MODE="none"
REPO_LOWER=$(echo "$REPO_NAME" | tr '[:upper:]' '[:lower:]')

NGINX_DOMAIN=""
if [ "$ROUTING_MODE" = "none" ]; then
    log_info "No base domain is set (Admin, Domain): $REPO_NAME is reachable on port $HOST_PORT"
elif [ "$IS_PREVIEW" = true ]; then
    PREVIEW_DOMAIN="${PREVIEW_SLUG}--${REPO_LOWER}.${BASE_DOMAIN}"
    log_info "Preview domain: $PREVIEW_DOMAIN"
    if [ "$ROUTING_MODE" = "tunnel" ]; then
        NGINX_DOMAIN="$PREVIEW_DOMAIN"
        # In the Docker install the tunnel points at nginx inside the container (INTERNAL_NGINX=1), so it needs a server block
        [ "${INTERNAL_NGINX:-0}" = "1" ] && { run_step "Nginx-Config" ./nginx-config.sh "$REPO_NAME" "$HOST_PORT" "$PREVIEW_DOMAIN" >/dev/null || log_warn "Could not configure nginx for the preview"; }
    else NGINX_DOMAIN=$(run_step "Nginx-Config" ./nginx-config.sh "$REPO_NAME" "$HOST_PORT" "$PREVIEW_DOMAIN" || echo ""); fi
else
    if [ "$ROUTING_MODE" = "tunnel" ]; then
        NGINX_DOMAIN="${REPO_LOWER}.${BASE_DOMAIN}"
        # Docker install: nginx inside the container sits between the tunnel and the app, which is what makes canary and
        # blue-green possible there ("main" records this config for Canary).
        [ "${INTERNAL_NGINX:-0}" = "1" ] && { run_step "Nginx-Config" ./nginx-config.sh "$REPO_NAME" "$HOST_PORT" "$NGINX_DOMAIN" main >/dev/null || log_warn "Could not configure nginx: canary and blue-green are unavailable for this app"; }
    else NGINX_DOMAIN=$(run_step "Nginx-Config" ./nginx-config.sh "$REPO_NAME" "$HOST_PORT" "" || echo ""); fi
fi

SSL_ENABLED=0
[ "$ROUTING_MODE" = "tunnel" ] && [ -n "$NGINX_DOMAIN" ] && SSL_ENABLED=1   # HTTPS is terminated by Cloudflare
if [ -n "$NGINX_DOMAIN" ]; then
    log_info "Address: $NGINX_DOMAIN (routing: $ROUTING_MODE)"

    if [ "$IS_PREVIEW" = false ] && [ "$ROUTING_MODE" != "tunnel" ]; then
        # Stage 6: Provision SSL certificate (non-blocking — HTTP fallback)
        log_info "Stage 6: Provisioning SSL certificate for $NGINX_DOMAIN"
        update_state "SSL_PROVISIONING"

        # Collect custom domains for multi-domain cert
        SSL_DOMAINS=("$NGINX_DOMAIN")
        if [ -n "${CUSTOM_DOMAINS:-}" ]; then
            IFS=',' read -ra CDS <<< "$CUSTOM_DOMAINS"
            for CD in "${CDS[@]}"; do
                read -r CD_TRIMMED <<< "$CD"
                if [ -n "$CD_TRIMMED" ]; then
                    SSL_DOMAINS+=("$CD_TRIMMED")
                fi
            done
        fi

        # Retry up to 3 times with 30s delay for DNS propagation
        for attempt in 1 2 3; do
            if ./provision-ssl.sh "${SSL_DOMAINS[@]}" 2>&1; then
                SSL_ENABLED=1
                log_info "SSL ready for ${SSL_DOMAINS[*]}"
                nginx -s reload 2>/dev/null || systemctl reload nginx 2>/dev/null || log_warn "Could not reload nginx after SSL provisioning"
                break
            fi
            if [ "$attempt" -lt 3 ]; then
                log_warn "SSL provisioning attempt $attempt failed — retrying in 30s (DNS propagation?)"
                sleep 30
            fi
        done

        if [ "$SSL_ENABLED" = "1" ]; then
            log_info "HTTPS enabled for $NGINX_DOMAIN"
        else
            log_warn "SSL provisioning failed after 3 attempts — app accessible via HTTP only"
        fi
    fi

    # Register domain with backend
    if [ "$IS_PREVIEW" = true ]; then
        PREVIEW_DATA=$(export BRANCH HOST_PORT NGINX_DOMAIN DEPLOYMENT_ID; python3 -c "
import os,json,sys
sys.stdout.write(json.dumps({
    'preview_branch': os.environ['BRANCH'],
    'host_port': int(os.environ['HOST_PORT']),
    'domain': os.environ['NGINX_DOMAIN'],
    'deployment_id': os.environ['DEPLOYMENT_ID']
}))
" 2>/dev/null || echo "")
        if [ -n "$PREVIEW_DATA" ]; then
            ENC_BRANCH=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$BRANCH")
            curl -s -o /dev/null -X PUT "$BACKEND_URL/apps/$REPO_NAME/previews/$ENC_BRANCH" \
                -H "Content-Type: application/json" \
                -H "x-api-key: $SENTINEL_API_KEY" \
                -d "$PREVIEW_DATA" || log_warn "Failed to register preview with backend"
        else
            log_warn "Failed to build preview JSON payload"
        fi
    else
        DOMAIN_DATA=$(export NGINX_DOMAIN SSL_ENABLED; python3 -c "
import os,json,sys
sys.stdout.write(json.dumps({
    'domain': os.environ['NGINX_DOMAIN'],
    'ssl': os.environ.get('SSL_ENABLED', '0') == '1',
    'skip_routing': True
}))
" 2>/dev/null || echo "")
        if [ -n "$DOMAIN_DATA" ]; then
            curl -s -o /dev/null -X PATCH "$BACKEND_URL/apps/$REPO_NAME/domain" \
                -H "Content-Type: application/json" \
                -H "x-api-key: $SENTINEL_API_KEY" \
                -d "$DOMAIN_DATA" || log_warn "Failed to register domain with backend"
        else
            log_warn "Failed to build domain JSON payload"
        fi
    fi
elif [ "$ROUTING_MODE" = "none" ]; then
    log_info "Deployment healthy; no domain configured"
    if [ "$IS_PREVIEW" = true ]; then
        # no address to give it, but its PORT must still be recorded so the preview can be found (and cleaned up later)
        PREVIEW_DATA=$(export BRANCH HOST_PORT DEPLOYMENT_ID; python3 -c "
import os,json,sys
sys.stdout.write(json.dumps({'preview_branch': os.environ['BRANCH'], 'host_port': int(os.environ['HOST_PORT']), 'domain': '', 'deployment_id': os.environ['DEPLOYMENT_ID']}))
" 2>/dev/null || echo "")
        ENC_BRANCH=$(python3 -c "import urllib.parse,sys;print(urllib.parse.quote(sys.argv[1],safe=''))" "$BRANCH")
        [ -n "$PREVIEW_DATA" ] && curl -s -o /dev/null -X PUT "$BACKEND_URL/apps/$REPO_NAME/previews/$ENC_BRANCH" \
            -H "Content-Type: application/json" -H "x-api-key: $SENTINEL_API_KEY" -d "$PREVIEW_DATA" || log_warn "Failed to register preview with backend"
        log_info "Preview $BRANCH is on port $HOST_PORT"
    fi
else
    log_warn "Nginx config generation failed — deployment still healthy but may not be accessible via domain"
fi

if [ "$IS_SENTINEL" = false ]; then
    # Only Sentinel's own leftovers: images built by build.sh carry the sentinel.managed label. A global
    # `docker system prune` would also delete other projects' stopped containers, networks and images on this host.
    docker image prune -f --filter "label=sentinel.managed=true" --filter "until=24h" >/dev/null 2>&1 || true
fi

log_info "Pipeline completed successfully for $REPO_NAME"
update_state "SUCCESS"
exit 0

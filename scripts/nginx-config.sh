#!/bin/bash
set -euo pipefail
. ./common.sh

REPO_NAME="$1"
HOST_PORT="$2"
DOMAIN="${3:-}"
# 4th argument "main" = this is the app's own config (record it for Canary) even though the domain is given explicitly
CONF_KIND="${4:-}"
LISTEN_PORT="${NGINX_LISTEN_PORT:-80}"
UPSTREAM_HOST="${APP_UPSTREAM_HOST:-127.0.0.1}"

validate_args "REPO_NAME" "$REPO_NAME" "HOST_PORT" "$HOST_PORT"

# If domain not explicitly provided, auto-generate from repo name and the base domain (Admin, Domain)
if [ -z "$DOMAIN" ]; then
    if [ -z "${BASE_DOMAIN:-}" ]; then
        log_error "No domain given and no base domain is set: nothing to configure"
        exit 1
    fi
    DOMAIN=$(echo "$REPO_NAME" | tr '[:upper:]' '[:lower:]')."$BASE_DOMAIN"
fi

log_info "Generating Nginx config for $DOMAIN → localhost:$HOST_PORT"

NGINX_AVAILABLE="${NGINX_SITES_AVAILABLE:-/etc/nginx/sites-available}"
NGINX_ENABLED="${NGINX_SITES_ENABLED:-/etc/nginx/sites-enabled}"
CONFIG_FILE="sentinel-$(echo "$DOMAIN" | sed 's/[^a-zA-Z0-9-]/-/g').conf"
CONFIG_PATH="$NGINX_AVAILABLE/$CONFIG_FILE"

mkdir -p "$NGINX_AVAILABLE" "$NGINX_ENABLED" || { log_error "Cannot create nginx config directories"; exit 1; }

# A name no app owns must not be answered by whichever app happens to sort first: give it a plain 404.
CATCHALL="$NGINX_AVAILABLE/00-sentinel-catchall.conf"
if [ ! -f "$CATCHALL" ]; then
    cat > "$CATCHALL" <<CATCHEOF
# Sentinel: requests for a hostname that no app owns get a plain 404
server {
    listen $LISTEN_PORT;
    server_name _;
    return 404;
}
CATCHEOF
    ln -sf "$CATCHALL" "$NGINX_ENABLED/00-sentinel-catchall.conf"
fi

# Build server_name with all domains
DOMAIN_RE='^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$'
if ! echo "$DOMAIN" | grep -qE "$DOMAIN_RE"; then
    log_error "Invalid domain: $DOMAIN"
    exit 1
fi
if ! echo "$HOST_PORT" | grep -qE '^[0-9]+$' || ! echo "$LISTEN_PORT" | grep -qE '^[0-9]+$'; then
    log_error "Invalid port"
    exit 1
fi
SERVER_NAME="$DOMAIN"
if [ -n "${CUSTOM_DOMAINS:-}" ]; then
    IFS=',' read -ra DOMAINS <<< "$CUSTOM_DOMAINS"
    for CD in "${DOMAINS[@]}"; do
        # trim whitespace using read
        read -r CD_TRIMMED <<< "$CD"
        if [ -n "$CD_TRIMMED" ]; then
            if ! echo "$CD_TRIMMED" | grep -qE "$DOMAIN_RE"; then
                log_error "Invalid custom domain: $CD_TRIMMED"
                exit 1
            fi
            SERVER_NAME="$SERVER_NAME $CD_TRIMMED"
        fi
    done
fi

# The app sits behind an upstream so Canary can split its traffic by changing weights. The block between the
# two marker comments is the ONLY part Sentinel ever rewrites later (see src/services/trafficService.js).
# With no canary it is a single server on HOST_PORT, so behaviour is the same as proxying to the port directly.
UPSTREAM_NAME="sentinel_$(echo "$DOMAIN" | sed 's/[^a-zA-Z0-9]/_/g')"

cat > "$CONFIG_PATH" <<CFGEOF
# Sentinel - $REPO_NAME
# Generated on $(date)
# sentinel-upstream-begin
upstream $UPSTREAM_NAME {
    server $UPSTREAM_HOST:$HOST_PORT;
}
# sentinel-upstream-end

server {
    listen $LISTEN_PORT;
    server_name $SERVER_NAME;

    client_max_body_size 50M;

    location / {
        proxy_pass http://$UPSTREAM_NAME;
        proxy_http_version 1.1;
        proxy_set_header Upgrade \$http_upgrade;
        proxy_set_header Connection "upgrade";
        proxy_set_header Host \$host;
        proxy_set_header X-Real-IP \$remote_addr;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
        proxy_read_timeout 60s;
        proxy_connect_timeout 10s;
        proxy_send_timeout 60s;
    }
}
CFGEOF

ln -sf "$CONFIG_PATH" "$NGINX_ENABLED/$CONFIG_FILE"

# Remember where the app's main config lives, so Canary can find it. (Previews pass an explicit domain: skipped.)
if { [ -z "${3:-}" ] || [ "$CONF_KIND" = "main" ]; } && [ -d "$REPOS_DIR/$REPO_NAME" ]; then
    echo "$CONFIG_PATH" > "$REPOS_DIR/$REPO_NAME/nginx_conf.txt" 2>/dev/null || log_warn "Could not record the nginx config path (Canary will not be available)"
fi

${NGINX_TEST_CMD:-nginx -t} > /dev/null 2>&1 || {
    log_error "Nginx config test failed for $DOMAIN"
    rm -f "$NGINX_ENABLED/$CONFIG_FILE"
    exit 1
}

if [ -n "${NGINX_RELOAD_CMD:-}" ]; then
    ${NGINX_RELOAD_CMD} >/dev/null 2>&1 || log_warn "Could not reload nginx — reload manually"
else
    systemctl reload nginx >/dev/null 2>/dev/null || nginx -s reload >/dev/null 2>/dev/null || log_warn "Could not reload nginx — reload manually"
fi

log_info "Nginx config live: http://$DOMAIN → localhost:$HOST_PORT"
echo "$DOMAIN"
exit 0

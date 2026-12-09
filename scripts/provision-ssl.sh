#!/bin/bash
set -euo pipefail

# provision-ssl.sh — provisions Let's Encrypt SSL via Certbot for one or more domains
# Usage: ./provision-ssl.sh <primary-domain> [additional-domain ...]
# Exits 0 on success, 1 on failure (deployment continues regardless)

PRIMARY_DOMAIN="${1:-}"
CERTBOT_EMAIL="${CERTBOT_EMAIL:-}"

log_info() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [INFO]  $1" >&2; }
log_warn() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [WARN]  $1" >&2; }
log_error() { echo "[$(date '+%Y-%m-%d %H:%M:%S')] [ERROR] $1" >&2; }

if [ -z "$PRIMARY_DOMAIN" ]; then
    log_error "No primary domain provided"
    exit 1
fi

ALL_DOMAINS="$PRIMARY_DOMAIN"
ADDITIONAL_DOMAINS=""
shift || true
for AD in "$@"; do
    if [ -n "$AD" ]; then
        ADDITIONAL_DOMAINS="$ADDITIONAL_DOMAINS $AD"
        ALL_DOMAINS="$ALL_DOMAINS $AD"
    fi
done

log_info "Provisioning SSL for: $ALL_DOMAINS"

# Build certbot args using array
DOMAIN_RE='^[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(\.[a-zA-Z0-9]([a-zA-Z0-9-]{0,61}[a-z0-9])?)+$'
if ! echo "$PRIMARY_DOMAIN" | grep -qE "$DOMAIN_RE"; then
    log_error "Invalid primary domain: $PRIMARY_DOMAIN"
    exit 1
fi
CERTBOT_ARGS=(--nginx -d "$PRIMARY_DOMAIN")
if [ -n "$ADDITIONAL_DOMAINS" ]; then
    read -ra DOMAIN_PARTS <<< "$ADDITIONAL_DOMAINS"
    for AD in "${DOMAIN_PARTS[@]}"; do
        if [ -n "$AD" ]; then
            if ! echo "$AD" | grep -qE "$DOMAIN_RE"; then
                log_error "Invalid additional domain: $AD"
                exit 1
            fi
            CERTBOT_ARGS+=(-d "$AD")
        fi
    done
fi

# Check if cert already exists and is valid for the primary domain
# If so, run certbot install to wire it into nginx's config (which was
# just regenerated HTTP-only by nginx-config.sh in pipeline Stage 5).
CERT_FILE="/etc/letsencrypt/live/$PRIMARY_DOMAIN/fullchain.pem"
if [ -f "$CERT_FILE" ]; then
    if openssl x509 -checkend $((30 * 86400)) -noout -in "$CERT_FILE" 2>/dev/null; then
        log_info "Valid cert exists for $PRIMARY_DOMAIN — running certbot install to wire into nginx"
        if certbot install --cert-name "$PRIMARY_DOMAIN" --nginx 2>&1; then
            log_info "Nginx SSL config updated for $PRIMARY_DOMAIN (existing cert)"
            exit 0
        fi
        log_error "certbot install failed for $PRIMARY_DOMAIN — app still accessible via HTTP only"
        exit 1
    fi
    log_info "Existing certificate for $PRIMARY_DOMAIN expires soon — renewing"
fi

if [ -z "$CERTBOT_EMAIL" ]; then
    log_warn "CERTBOT_EMAIL not set — skipping SSL provisioning"
    exit 0
fi

# Run certbot
if certbot "${CERTBOT_ARGS[@]}" --non-interactive --agree-tos -m "$CERTBOT_EMAIL" 2>&1; then
    log_info "SSL certificate issued and configured for: $ALL_DOMAINS"
    exit 0
else
    log_error "SSL provisioning failed for: $ALL_DOMAINS — app still accessible via HTTP"
    exit 1
fi

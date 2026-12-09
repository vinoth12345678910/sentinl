# Sentinel: one image with everything the product needs (server, dashboard, Docker CLI, git, cloudflared).
#
#   docker build -t sentinel .                        builds the dashboard inside the image (needs the frontend/ source)
#   docker build --build-arg FRONTEND=prebuilt ...    uses an already built frontend/out (the npm package does this)
#
# It runs as an unprivileged user and keeps ALL its state in the /data volume (database, keys, repos, logs).
# It controls the host's Docker through the mounted socket: that is how it builds and runs your apps, and it means
# Sentinel can start containers on this machine. Only run it where you trust the people who sign in.

ARG FRONTEND=build-out
# Pinned so two builds of the same Sentinel version are the same image (this is the version the tunnel code was tested with).
ARG CLOUDFLARED_VERSION=2026.11.2

# ---- dashboard -----------------------------------------------------------------------------------------------------
FROM node:20-bookworm-slim AS frontend-src
WORKDIR /f
COPY frontend/package.json frontend/package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY frontend ./
RUN node scripts/build-css.js && npx next build

FROM scratch AS frontend-build-out
COPY --from=frontend-src /f/out /out

FROM scratch AS frontend-prebuilt
COPY frontend/out /out

FROM frontend-${FRONTEND} AS frontend-final

# ---- tools copied from their official images ---------------------------------------------------------------------------
FROM docker:27-cli AS docker-cli
FROM cloudflare/cloudflared:${CLOUDFLARED_VERSION} AS cloudflared

# ---- runtime -----------------------------------------------------------------------------------------------------------
FROM node:20-bookworm-slim
WORKDIR /app

RUN apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=3 \
    bash git curl ca-certificates python3 jq gosu nginx-light \
  && rm -rf /var/lib/apt/lists/*

COPY --from=docker-cli /usr/local/bin/docker /usr/local/bin/docker
COPY --from=cloudflared /usr/local/bin/cloudflared /usr/local/bin/cloudflared

# Backend dependencies (better-sqlite3 and bcrypt compile native code)
COPY package.json package-lock.json ./
RUN apt-get update && apt-get install -y --no-install-recommends -o Acquire::Retries=3 make g++ \
  && npm ci --omit=dev --no-audit --no-fund \
  && apt-get purge -y --auto-remove make g++ && rm -rf /var/lib/apt/lists/*

COPY --from=frontend-final /out ./frontend/out
COPY server.js ./
COPY src ./src
COPY control-plane ./control-plane
COPY scripts ./scripts
COPY docker/entrypoint.sh /usr/local/bin/sentinel-entrypoint
COPY docker/nginx.conf /app/docker/nginx.conf
RUN sed -i 's/\r$//' scripts/*.sh /usr/local/bin/sentinel-entrypoint \
  && chmod +x scripts/*.sh /usr/local/bin/sentinel-entrypoint \
  && groupmod -n sentinel node && usermod -l sentinel -d /home/sentinel -m -s /usr/sbin/nologin node \
  && mkdir -p /data/repos /data/data /data/logs && chown -R sentinel:sentinel /data /app/frontend/out

# The same image also runs the central account service: `sentinel central up` starts it with `node control-plane/server.js`.
# Where things live. Nothing here is a secret: JWT keys, the API key and the webhook secret are generated on the first
# start and kept in /data/data/secrets.json.
ENV NODE_ENV=production \
    ENABLE_MONITORS=0 \
    PORT=3000 \
    REPOS_BASE_PATH=/data/repos \
    DATA_PATH=/data/data \
    SCRIPTS_PATH=/app/scripts \
    BACKEND_URL=http://localhost:3000 \
    HEALTH_HOST=host.docker.internal \
    APP_UPSTREAM_HOST=host.docker.internal \
    INTERNAL_NGINX=1 \
    NGINX_LISTEN_PORT=8080 \
    NGINX_SITES_AVAILABLE=/data/nginx/sites-available \
    NGINX_SITES_ENABLED=/data/nginx/sites-enabled \
    NGINX_ERROR_LOG=/data/logs/nginx-error.log \
    NGINX_ACCESS_LOG=/data/logs/nginx-access.log \
    NGINX_TEST_CMD="nginx -t -c /app/docker/nginx.conf" \
    NGINX_RELOAD_CMD="nginx -s reload -c /app/docker/nginx.conf"

VOLUME /data
EXPOSE 3000 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=40s --retries=3 CMD curl -fsS http://localhost:3000/health || exit 1

ENTRYPOINT ["sentinel-entrypoint"]
CMD ["sh", "-c", "mkdir -p /data/nginx/sites-available /data/nginx/sites-enabled && (while true; do nginx -g 'daemon off;' -c /app/docker/nginx.conf; sleep 2; done) & (while true; do /app/scripts/start-monitors.sh; sleep 5; done) & exec node server.js"]

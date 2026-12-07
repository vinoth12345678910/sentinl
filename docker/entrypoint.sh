#!/bin/bash
# Container entrypoint: get /data ready, let the unprivileged "sentinel" user talk to the host's Docker, drop root.
set -euo pipefail

# Started as a normal user already (docker run --user ...): nothing to prepare.
if [ "$(id -u)" != "0" ]; then exec "$@"; fi

mkdir -p /data/repos /data/data /data/logs
# A volume made by an earlier run as root (or by another uid) must be writable by the server.
chown -R sentinel:sentinel /data 2>/dev/null || true

if [ -S /var/run/docker.sock ]; then
  gid="$(stat -c '%g' /var/run/docker.sock)"
  grp="$(getent group "$gid" | cut -d: -f1 || true)"
  if [ -z "$grp" ]; then grp="dockersock"; groupadd -g "$gid" "$grp" 2>/dev/null || true; fi
  usermod -aG "$grp" sentinel 2>/dev/null || true
else
  echo "[sentinel] WARNING: /var/run/docker.sock is not mounted: Sentinel starts, but it cannot build or run apps." >&2
  echo "[sentinel]          Start it with:  -v /var/run/docker.sock:/var/run/docker.sock" >&2
fi

exec gosu sentinel "$@"

#!/bin/bash
# The npm package and the Docker image recipe: what ships, what must never ship, that it installs and finds its server
# source, and the properties of the Dockerfile that matter (unprivileged user, one data volume, no secrets baked in).
# Builds the real package with a stub dashboard (fast); no Docker needed. Run: bash test/unit/package.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
command -v npm >/dev/null 2>&1 || { echo "SKIP: npm not installed"; exit 0; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()   { echo "ok   $1"; }
bad()  { echo "FAIL $1"; FAIL=1; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$3], got [$2])"; fi; }
has()  { grep -qE "$2" <<<"$1" && ok "$3" || bad "$3 (no match for $2)"; }
hasnt(){ if grep -qE "$2" <<<"$1"; then bad "$3 (found: $(grep -E "$2" <<<"$1" | head -3 | tr '\n' ' '))"; else ok "$3"; fi; }

# a stub dashboard build so the test does not need the frontend toolchain
mkdir -p "$TMP/out/_next" && echo "<html>stub</html>" > "$TMP/out/index.html" && echo "x" > "$TMP/out/_next/a.js"
VERSION="$(node -p "require('$ROOT/package.json').version")"
( cd "$ROOT" && SKIP_FRONTEND_BUILD=1 FRONTEND_OUT="$TMP/out" OUT_DIR="$TMP/dist" bash scripts/pack-npm.sh >"$TMP/pack.log" 2>&1 ); check "pack-npm.sh exits 0" "$?" "0"
TGZ="$TMP/dist/sentinel-cloud-$VERSION.tgz"
[ -f "$TGZ" ] && ok "writes sentinel-cloud-$VERSION.tgz" || { bad "no tarball: $(cat "$TMP/pack.log")"; exit 1; }
LIST="$(tar -tzf "$TGZ")"

# ---- what ships ---------------------------------------------------------------------------------------------------
for f in package/package.json package/README.md package/bin/sentinel.js package/app/server.js package/app/package.json package/app/package-lock.json \
         package/app/src/app.js package/app/src/services/defaults.js package/app/scripts/pipeline.sh package/app/scripts/clone_pull.sh \
         package/app/control-plane/server.js package/app/control-plane/public/index.html package/app/src/services/centralToken.js \
         package/desktop/package.json package/desktop/main.js package/desktop/preload.js package/desktop/lib/instances.js package/desktop/renderer/index.html \
         package/app/Dockerfile package/app/.dockerignore package/app/docker/entrypoint.sh package/app/.sentinel-package package/app/frontend/out/index.html; do
  has "$LIST" "^$f\$" "ships $f"
done
# ---- what must never ship (this repository has a real .env, repos/, data/ and a video/ folder) ----------------------------
hasnt "$LIST" '(^|/)\.env' "no .env of any kind"
hasnt "$LIST" 'node_modules' "no node_modules"
hasnt "$LIST" '/(repos|data|logs)/' "no repos/, data/ or logs/"
hasnt "$LIST" '/(test|tests|docs|video|e2e[^/]*)/' "no tests, docs, videos or e2e reports"
hasnt "$LIST" '(^|/)\.git(/|$)|\.claude|\.sqlite|\.db$|keyring|secrets\.json' "no git history, editor files, databases or key files"
hasnt "$LIST" 'frontend/(pages|components|lib|styles)/' "no dashboard source (only the build)"

# ---- the package.json of the package ----------------------------------------------------------------------------------------
PJ="$(tar -xzOf "$TGZ" package/package.json)"
check "package name" "$(node -p "JSON.parse(process.argv[1]).name" "$PJ")" "sentinel-cloud"
check "package version follows the server" "$(node -p "JSON.parse(process.argv[1]).version" "$PJ")" "$VERSION"
check "bin: sentinel" "$(node -p "JSON.parse(process.argv[1]).bin.sentinel" "$PJ")" "./bin/sentinel.js"
check "files list limits what is published" "$(node -p "JSON.parse(process.argv[1]).files.join(',')" "$PJ")" "bin/,app/,desktop/,README.md,LICENSE"
hasnt "$LIST" 'control-plane/data|desktop/node_modules|desktop/test' "no central service data, no desktop node_modules or tests"
check "engines" "$(node -p "JSON.parse(process.argv[1]).engines.node" "$PJ")" ">=18.0.0"
check "no install scripts (nothing runs on npm install)" "$(node -p "const s=JSON.parse(process.argv[1]).scripts||{}; ['preinstall','install','postinstall','prepare'].filter(k=>s[k]).length" "$PJ")" "0"

# ---- install it for real and run it ---------------------------------------------------------------------------------------
npm install -g --prefix "$TMP/prefix" --no-audit --no-fund "$TGZ" >"$TMP/install.log" 2>&1; check "npm install -g of the package" "$?" "0"
SENT="$TMP/prefix/bin/sentinel"
check "sentinel --version" "$("$SENT" --version 2>&1)" "$VERSION"
WHERE="$("$SENT" build --where 2>&1)"
case "$WHERE" in */sentinel-cloud/app) ok "the installed CLI finds the server source it ships";; *) bad "build --where: $WHERE";; esac
[ -f "$WHERE/Dockerfile" ] && [ -f "$WHERE/server.js" ] && [ -f "$WHERE/.sentinel-package" ] && ok "and that folder has the Dockerfile, the server and the marker" || bad "incomplete app folder"
has "$("$SENT" --help 2>&1)" "sentinel up" "--help documents sentinel up"
DESK="$("$SENT" desktop --where 2>&1)"
case "$DESK" in */sentinel-cloud/desktop) [ -f "$DESK/main.js" ] && ok "sentinel desktop finds the shipped desktop app" || bad "desktop folder has no main.js";; *) bad "desktop --where: $DESK";; esac
has "$("$SENT" --help 2>&1)" "sentinel central up" "--help documents sentinel central"
has "$("$SENT" --help 2>&1)" "sentinel build" "--help documents sentinel build"

# ---- the Dockerfile ------------------------------------------------------------------------------------------------------------
DF="$(cat "$ROOT/Dockerfile")"
has "$DF" '^ENTRYPOINT \["sentinel-entrypoint"\]' "starts through the entrypoint"
has "$DF" '^VOLUME /data' "all state is in one volume: /data"
has "$DF" '^HEALTHCHECK' "has a health check"
has "$DF" 'usermod -l sentinel .* node' "runs as an unprivileged user named sentinel (the base image's uid 1000 user, renamed)"
has "$DF" 'REPOS_BASE_PATH=/data/repos' "repos live in the volume"
has "$DF" 'DATA_PATH=/data/data' "the database and keys live in the volume"
has "$DF" 'FROM frontend-\$\{FRONTEND\} AS frontend-final' "the dashboard is built in the image, or taken prebuilt (the package)"
hasnt "$DF" '(API_KEY|SECRET|PASSWORD|TOKEN)=[^ $]' "no secret is baked into the image"
has "$DF" 'cloudflare/cloudflared:\$\{CLOUDFLARED_VERSION\} AS cloudflared' "cloudflared comes from a pinned tag, not :latest"
has "$DF" '^ARG CLOUDFLARED_VERSION=[0-9]+\.[0-9]+\.[0-9]+' "with a concrete version"
hasnt "$DF" ':latest' "no :latest anywhere in the image recipe"
EP="$(cat "$ROOT/docker/entrypoint.sh")"
has "$EP" 'exec gosu sentinel' "the entrypoint drops root before running the server"
has "$EP" 'stat -c .%g. /var/run/docker.sock' "and gives the user the docker socket's group"
bash -n "$ROOT/docker/entrypoint.sh" && ok "entrypoint.sh is valid bash" || bad "entrypoint.sh has a syntax error"
# the entrypoint does nothing when it is not root (docker run --user ...)
OUT="$(cd "$TMP" && bash "$ROOT/docker/entrypoint.sh" echo started-as-user 2>&1)"; check "entrypoint runs the command as is when not root" "$OUT" "started-as-user"
# .dockerignore keeps the build context small and clean
DI="$(cat "$ROOT/.dockerignore")"
for x in .env node_modules repos data test video; do has "$DI" "^$x\$" ".dockerignore excludes $x"; done

[ "$FAIL" = 0 ] && echo "all package tests passed" || { echo "package tests FAILED"; exit 1; }

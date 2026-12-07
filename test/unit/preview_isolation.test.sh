#!/bin/bash
# Real-container regression test: a preview deploy must never touch the production app.
# Uses the local nginx:alpine image; skips with exit 0 if Docker or the image is missing. Cleans up after itself.
# Run: bash test/unit/preview_isolation.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
if ! docker info >/dev/null 2>&1; then echo "SKIP: no Docker daemon reachable"; exit 0; fi
if ! docker image inspect nginx:alpine >/dev/null 2>&1; then echo "SKIP: nginx:alpine not present locally (test never pulls images)"; exit 0; fi

TMP="$(mktemp -d)"
APP="sntlpv$$"
FAIL=0
cleanup() {
  docker rm -f "$APP" "$APP-pv-feature-x" "$APP-pv-other" >/dev/null 2>&1
  docker images --format '{{.Repository}}:{{.Tag}}' | grep "^$APP" | while read -r i; do docker rmi "$i" >/dev/null 2>&1; done
  rm -rf "$TMP"
}
trap cleanup EXIT
ok()   { echo "ok   $1"; }
bad()  { echo "FAIL $1"; FAIL=1; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$3], got [$2])"; fi; }

REPOS="$TMP/repos"; mkdir -p "$REPOS/$APP/builds"
cd "$ROOT/scripts" && . ./common.sh
PROD_PORT="$(find_free_port)"; PV_PORT="$(find_free_port)"
[ -n "$PROD_PORT" ] && [ -n "$PV_PORT" ] && [ "$PROD_PORT" != "$PV_PORT" ] || { echo "no free ports"; exit 1; }

build_image() { local ctx="$TMP/ctx-$1"; mkdir -p "$ctx"; echo "$2" > "$ctx/health"; printf 'FROM nginx:alpine\nCOPY health /usr/share/nginx/html/health\n' > "$ctx/Dockerfile"; docker build -q -t "$1" "$ctx" >/dev/null; }
body() { curl -s --max-time 3 "http://localhost:$1/health" 2>/dev/null; }
wait_body() { local i; for i in $(seq 1 25); do [ "$(body "$1")" = "$2" ] && return 0; sleep 1; done; return 1; }
deploy() { # $1 deployment id, $2 port, rest = env assignments
  local id="$1" port="$2"; shift 2
  ( cd "$ROOT/scripts" && env "$@" REPOS_DIR="$REPOS" bash ./deploy.sh "$APP" "$id" "$port" 80 /health "" >"$TMP/last.log" 2>&1 ); return $?
}
set_build() { echo "$1" > "$REPOS/$APP/builds/current_build.txt"; }

build_image "$APP:prod1" PROD good 2>/dev/null; build_image "$APP:prev1" PREVIEW good 2>/dev/null

# 1 — production is live
set_build "$APP:prod1"
deploy dep-prod "$PROD_PORT"; check "production deploy exits 0" "$?" "0"
wait_body "$PROD_PORT" PROD && ok "production is serving" || bad "production not serving"
PROD_ID="$(docker inspect -f '{{.Id}}' "$APP")"
SNAP="$(cd "$REPOS/$APP" && for f in active_container.txt active_image.txt host_port.txt container_port.txt health_path.txt; do echo "$f=$(cat $f 2>/dev/null)"; done)"

# 2 — a preview deploy runs next to production and changes nothing of production
set_build "$APP:prev1"
deploy dep-pv "$PV_PORT" PREVIEW_SLUG=feature-x; check "preview deploy exits 0" "$?" "0"
wait_body "$PV_PORT" PREVIEW && ok "preview is serving on its own port" || bad "preview not serving"
[ "$(body "$PROD_PORT")" = "PROD" ] && ok "production still serves PROD" || bad "production was disturbed by the preview"
check "production container is the same container (not recreated)" "$(docker inspect -f '{{.Id}}' "$APP")" "$PROD_ID"
check "production container still runs the production image" "$(docker inspect -f '{{.Config.Image}}' "$APP")" "$APP:prod1"
check "preview runs in its own container" "$(docker inspect -f '{{.Config.Image}}' "$APP-pv-feature-x")" "$APP:prev1"
AFTER="$(cd "$REPOS/$APP" && for f in active_container.txt active_image.txt host_port.txt container_port.txt health_path.txt; do echo "$f=$(cat $f 2>/dev/null)"; done)"
check "production state files are unchanged" "$AFTER" "$SNAP"
[ -f "$REPOS/$APP/previous_image.txt" ] && bad "previous_image.txt must not be written by a preview" || ok "previous_image.txt not written by a preview"
check "preview state is kept under previews/<slug>/" "$(cat "$REPOS/$APP/previews/feature-x/container.txt")" "$APP-pv-feature-x"

# 3 — redeploying the same preview replaces only the preview
build_image "$APP:prev2" PREVIEW2 good 2>/dev/null; set_build "$APP:prev2"
deploy dep-pv2 "$PV_PORT" PREVIEW_SLUG=feature-x; check "preview redeploy exits 0" "$?" "0"
wait_body "$PV_PORT" PREVIEW2 && ok "preview updated in place" || bad "preview not updated"
check "production container still untouched after preview redeploy" "$(docker inspect -f '{{.Id}}' "$APP")" "$PROD_ID"

# 4 — a bad slug is refused and production is untouched
deploy dep-bad "$PV_PORT" 'PREVIEW_SLUG=../evil'; check "invalid slug exits 1" "$?" "1"
[ "$(body "$PROD_PORT")" = "PROD" ] && ok "production untouched after refused slug" || bad "production disturbed by refused slug"

# 5 — a normal deploy still replaces production as before (no regression)
build_image "$APP:prod2" PROD2 good 2>/dev/null; set_build "$APP:prod2"
deploy dep-prod2 "$PROD_PORT"; check "second production deploy exits 0" "$?" "0"
wait_body "$PROD_PORT" PROD2 && ok "production updated by a normal deploy" || bad "production not updated"
check "previous image recorded for rollback" "$(cat "$REPOS/$APP/previous_image.txt")" "$APP:prod1"
[ "$(body "$PV_PORT")" = "PREVIEW2" ] && ok "preview survives a production deploy" || bad "preview was removed by a production deploy"

[ "$FAIL" = 0 ] && echo "all preview_isolation e2e tests passed" || { echo "preview_isolation e2e tests FAILED"; echo "--- last script log ---"; tail -25 "$TMP/last.log"; exit 1; }

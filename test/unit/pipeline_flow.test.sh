#!/bin/bash
# Pipeline control-flow test: which stages run, and is rollback triggered correctly?
# Stages are replaced by stubs that log their call; no Docker/nginx/network needed.
# Run: bash test/unit/pipeline_flow.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
FAIL=0

mkdir -p "$TMP/bin" "$TMP/repos/app"
# fake docker + timeout (macOS has no `timeout`)
printf '#!/bin/bash\nexit 0\n' > "$TMP/bin/docker"
printf '#!/bin/bash\nshift\nexec "$@"\n' > "$TMP/bin/timeout"
chmod +x "$TMP/bin/docker" "$TMP/bin/timeout"

setup_scripts() {
  rm -rf "$TMP/scripts"; cp -R "$ROOT/scripts" "$TMP/scripts"
  for s in clone_pull build deploy verify rollback nginx-config provision-ssl deploy-sentinel preflight; do
    cat > "$TMP/scripts/$s.sh" <<EOF
#!/bin/bash
echo "$s \$*" >> "\$STUB_LOG"
# STUB_RC_<name>=<code> makes this stage exit with that code
var="STUB_RC_${s//-/_}"
exit "\${!var:-0}"
EOF
    chmod +x "$TMP/scripts/$s.sh"
  done
}

# run_pipeline <name-of-case> [VAR=value ...]  -> sets RC and CALLS (space-joined stage names)
run_pipeline() {
  setup_scripts
  export STUB_LOG="$TMP/calls.log"; : > "$STUB_LOG"
  rm -f "$TMP/repos/app/.deploy.lock"
  (cd "$TMP/scripts" && env BASE_DOMAIN=example.test "$@" PATH="$TMP/bin:$PATH" REPOS_DIR="$TMP/repos" \
     BACKEND_URL=http://127.0.0.1:9 SENTINEL_API_KEY=k \
     bash ./pipeline.sh app dep-1 https://github.com/x/app abc 8080 3000 /health "" main >/dev/null 2>&1)
  RC=$?
  CALLS="$(awk '{print $1}' "$STUB_LOG" | tr '\n' ' ')"
}
check() { if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1"; echo "  expected: [$3]"; echo "  actual:   [$2]"; FAIL=1; fi; }
has() { case " $CALLS " in *" $1 "*) return 0;; *) return 1;; esac; }

# A. everything passes
run_pipeline X=1
check "A: success exits 0" "$RC" "0"
has rollback && { echo "FAIL A: rollback must not run on success"; FAIL=1; } || echo "ok   A: no rollback on success"

# B. verify fails -> rollback must run, pipeline fails
run_pipeline STUB_RC_verify=1
check "B: verify failure exits 1" "$RC" "1"
has rollback && echo "ok   B: rollback runs after verify failure" || { echo "FAIL B: rollback did NOT run after verify failure (calls: $CALLS)"; FAIL=1; }
has nginx-config && { echo "FAIL B: nginx must not be configured after failed verify"; FAIL=1; } || echo "ok   B: nginx not configured after failed verify"

# C. deploy fails -> rollback must run
run_pipeline STUB_RC_deploy=1
check "C: deploy failure exits 1" "$RC" "1"
has rollback && echo "ok   C: rollback runs after deploy failure" || { echo "FAIL C: rollback did NOT run after deploy failure (calls: $CALLS)"; FAIL=1; }

# D. build fails -> old container untouched, no rollback, no deploy
run_pipeline STUB_RC_build=1
check "D: build failure exits 1" "$RC" "1"
has rollback && { echo "FAIL D: rollback must not run when only the build failed"; FAIL=1; } || echo "ok   D: no rollback after build failure"
has deploy && { echo "FAIL D: deploy must not run after failed build"; FAIL=1; } || echo "ok   D: deploy skipped after build failure"

# E. rollback itself fails -> pipeline still exits 1 (no hang, no success)
run_pipeline STUB_RC_verify=1 STUB_RC_rollback=1
check "E: failed rollback still exits 1" "$RC" "1"

# F. Pre-flight Guard blocks (exit 3) -> stop before build; no rollback (nothing was deployed)
run_pipeline STUB_RC_preflight=3
check "F: guard block exits 1" "$RC" "1"
has build && { echo "FAIL F: build must not run after a guard block"; FAIL=1; } || echo "ok   F: build skipped after guard block"
has rollback && { echo "FAIL F: rollback must not run after a guard block"; FAIL=1; } || echo "ok   F: no rollback after guard block"

# G. Pre-flight Guard itself errors (exit 5 / 127) -> fail open, deploy continues
run_pipeline STUB_RC_preflight=5
check "G: guard error (5) does not fail the deploy" "$RC" "0"
has deploy && echo "ok   G: deploy ran despite guard error" || { echo "FAIL G: deploy did not run"; FAIL=1; }
run_pipeline STUB_RC_preflight=127
check "G: guard missing (127) does not fail the deploy" "$RC" "0"

# I. Safe Rollout rejects the new version (deploy exit 20): old version is still live -> no rollback, no verify, no nginx
run_pipeline STUB_RC_deploy=20
check "I: rejected candidate exits 1" "$RC" "1"
has rollback && { echo "FAIL I: rollback must not run when the live version was never replaced"; FAIL=1; } || echo "ok   I: no rollback when candidate rejected"
has verify && { echo "FAIL I: verify must not run after rejection"; FAIL=1; } || echo "ok   I: verify skipped after rejection"
has nginx-config && { echo "FAIL I: nginx must not be touched after rejection"; FAIL=1; } || echo "ok   I: nginx untouched after rejection"

# J. Canary started (deploy exit 21): the new version runs NEXT TO the stable one. The pipeline ends successfully and must
#    not verify, roll back, or touch nginx/SSL (that would reset the traffic split and the stable version's domain).
run_pipeline STUB_RC_deploy=21
check "J: canary start exits 0 (the deployment is in progress, not failed)" "$RC" "0"
has rollback && { echo "FAIL J: rollback must not run when a canary started"; FAIL=1; } || echo "ok   J: no rollback when a canary started"
has verify && { echo "FAIL J: verify of the stable port must not run"; FAIL=1; } || echo "ok   J: verify skipped when a canary started"
has nginx-config && { echo "FAIL J: nginx must not be regenerated while a canary is running"; FAIL=1; } || echo "ok   J: nginx untouched when a canary started"

# H. Guard runs after clone and before build
run_pipeline X=1
check "H: stage order" "$CALLS" "clone_pull preflight build deploy verify nginx-config "

# K. Routing modes (Admin, Domain). nginx mode is every case above.
#    tunnel: Cloudflare serves HTTPS and Sentinel pushes the routes, so neither nginx nor certbot is touched.
run_pipeline ROUTING_MODE=tunnel
check "K: tunnel mode succeeds" "$RC" "0"
check "K: tunnel mode runs no nginx and no certificate step" "$CALLS" "clone_pull preflight build deploy verify "
#    none: no base domain, so there is nothing to route; the deploy still succeeds and the app stays on its port.
run_pipeline BASE_DOMAIN=
check "K: no base domain succeeds" "$RC" "0"
check "K: no base domain runs no nginx and no certificate step" "$CALLS" "clone_pull preflight build deploy verify "
#    a hostile folder name never becomes a path
run_pipeline SOURCE_SUBDIR=../../etc
check "K: a path-like SOURCE_SUBDIR is refused before any stage" "$CALLS" ""

[ "$FAIL" = 0 ] && echo "all pipeline_flow tests passed" || { echo "pipeline_flow tests FAILED"; exit 1; }

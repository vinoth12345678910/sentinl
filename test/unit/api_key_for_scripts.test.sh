#!/bin/bash
# The shell scripts (monitors) must find the API key the server generated (secrets.json) when it is not in their environment,
# and must never replace one that is. Run: bash test/unit/api_key_for_scripts.test.sh
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT; FAIL=0
ok(){ echo "ok   $1"; }; bad(){ echo "FAIL $1"; FAIL=1; }
echo '{"SENTINEL_API_KEY":"key-from-secrets-file-0123456789"}' > "$TMP/secrets.json"
r=$(env -u SENTINEL_API_KEY DATA_PATH="$TMP" bash -c ". '$ROOT/scripts/common.sh'; printf %s \"\$SENTINEL_API_KEY\"")
[ "$r" = "key-from-secrets-file-0123456789" ] && ok "loaded from secrets.json when not in the environment" || bad "not loaded: [$r]"
r=$(SENTINEL_API_KEY=from-env DATA_PATH="$TMP" bash -c ". '$ROOT/scripts/common.sh'; printf %s \"\$SENTINEL_API_KEY\"")
[ "$r" = "from-env" ] && ok "an existing environment value wins" || bad "env value replaced: [$r]"
r=$(env -u SENTINEL_API_KEY DATA_PATH="$TMP/none" bash -c ". '$ROOT/scripts/common.sh'; printf %s \"\${SENTINEL_API_KEY:-empty}\"; echo >/dev/null")
[ "$r" = "empty" ] && ok "no secrets file: stays empty, nothing breaks (set -e safe)" || bad "unexpected: [$r]"
r=$(env -u SENTINEL_API_KEY DATA_PATH="$TMP" bash -c "set -euo pipefail; . '$ROOT/scripts/common.sh'; echo sourced")
[ "$r" = "sourced" ] && ok "sourcing under set -euo pipefail works" || bad "sourcing failed: [$r]"
grep -q 'load_api_key' "$ROOT/scripts/monitor.sh" && ok "monitor.sh reloads the key before reporting a crash" || bad "monitor.sh does not reload the key"
[ $FAIL = 0 ] && echo "all api_key_for_scripts tests passed" || exit 1

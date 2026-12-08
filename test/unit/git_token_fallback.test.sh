#!/bin/bash
# clone_pull.sh: a rejected GitHub token must not break a PUBLIC repository (GitHub refuses a dead token even for public repos).
# git_net retries once without the token; a private repository still fails; other errors are not retried.
# Run: bash test/unit/git_token_fallback.test.sh
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT; FAIL=0
ok(){ echo "ok   $1"; }; bad(){ echo "FAIL $1"; FAIL=1; }
sed -n '/^git_net()/,/^}/p' "$ROOT/scripts/clone_pull.sh" > "$TMP/fn.sh"; [ -s "$TMP/fn.sh" ] && ok "git_net is defined in clone_pull.sh" || { bad "git_net missing"; exit 1; }
mkdir "$TMP/bin"
cat > "$TMP/bin/fakegit" <<'G'
#!/bin/bash
# the "server": a token is refused (401); without it a public repo works, a private one asks for credentials
echo "$*" >> "$FAKE_LOG"
if [ -n "${GIT_CONFIG_COUNT:-}" ]; then echo "fatal: Authentication failed for 'https://github.com/x/y.git/'"; exit 128; fi
if [ "$FAKE_PRIVATE" = 1 ]; then echo "fatal: could not read Username for 'https://github.com': terminal prompts disabled"; exit 128; fi
if [ "$FAKE_OTHER" = 1 ]; then echo "fatal: unable to access: Could not resolve host: github.com"; exit 128; fi
echo "cloned"; exit 0
G
chmod +x "$TMP/bin/fakegit"
run() { env FAKE_LOG="$TMP/calls" "$@" bash -c "log_warn() { echo \"WARN \$1\" >&2; }; . '$TMP/fn.sh'; git_net '$TMP/bin/fakegit' clone u d; echo rc=\$?" 2>&1; }
: > "$TMP/calls"; OUT=$(run GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=k GIT_CONFIG_VALUE_0=v)
echo "$OUT" | grep -q "cloned" && echo "$OUT" | grep -q "rc=0" && ok "public repo + dead token: retried without the token and it worked" || bad "no fallback: $OUT"
echo "$OUT" | grep -q "GitHub rejected the saved token" && ok "and it says so (reconnect GitHub)" || bad "silent: $OUT"
[ "$(wc -l < "$TMP/calls" | tr -d ' ')" = 2 ] && ok "exactly two attempts (with the token, then without)" || bad "attempts: $(cat $TMP/calls)"
: > "$TMP/calls"; OUT=$(run FAKE_PRIVATE=1 GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0=k GIT_CONFIG_VALUE_0=v)
echo "$OUT" | grep -q "rc=1" && echo "$OUT" | grep -q "could not read Username" && ok "private repo + dead token: still fails, with git's message for the usual 'connect GitHub' hint" || bad "private: $OUT"
: > "$TMP/calls"; OUT=$(run FAKE_OTHER=1)
echo "$OUT" | grep -q "rc=1" && [ "$(wc -l < "$TMP/calls" | tr -d ' ')" = 1 ] && ok "no token and another error (network): not retried" || bad "retried: $OUT"
: > "$TMP/calls"; OUT=$(run)
echo "$OUT" | grep -q "rc=0" && [ "$(wc -l < "$TMP/calls" | tr -d ' ')" = 1 ] && ok "no token, public repo: one attempt" || bad "plain: $OUT"
[ $FAIL = 0 ] && echo "all git_token_fallback tests passed" || exit 1

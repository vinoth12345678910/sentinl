#!/bin/bash
# monitor.sh: crashes that Docker already recovered from are read from `docker events`, one line per crash.
# An OOM kill (an "oom" event plus a "die" with 137) counts once; clean exits (0, 143), other containers and old events are ignored.
# Run: bash test/unit/monitor_events.test.sh
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"; TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT; FAIL=0
ok(){ echo "ok   $1"; }; bad(){ echo "FAIL $1"; FAIL=1; }
mkdir "$TMP/bin"; sed -n '/^recovered_crash()/,/^}/p' "$ROOT/scripts/monitor.sh" > "$TMP/rc.sh"
[ -s "$TMP/rc.sh" ] && ok "recovered_crash is defined in monitor.sh" || { bad "recovered_crash missing"; exit 1; }
cat > "$TMP/bin/docker" <<'D'
#!/bin/bash
case "$1" in
  inspect) echo cid123;;
  events) b=$(( $(date +%s) * 1000000000 + 500000000 ))
    echo "$((b+1)) die cid123 1"; echo "$((b+2)) oom cid123 "; echo "$((b+3)) die cid123 137"; echo "$((b+4)) die cid123 134"
    echo "$((b+5)) die cid123 0"; echo "$((b+6)) die othercid 1"; echo "$((b+7)) die cid123 143"; echo "1000 die cid123 9";;
esac
D
chmod +x "$TMP/bin/docker"
run() { PATH="$TMP/bin:$PATH" bash -c "ACTIVE_CONTAINER=x; LAST_EVENT_FILE='$TMP/last'; echo \$(( \$(date +%s) * 1000000000 )) > \$LAST_EVENT_FILE; . '$TMP/rc.sh'; recovered_crash; echo rc=\$?"; }
OUT="$(run)"
[ "$(echo "$OUT" | grep -c '^exit_code 1$')" = 1 ] && ok "a non-zero exit is reported" || bad "exit 1 not reported once: $OUT"
[ "$(echo "$OUT" | grep -c '^oom 137$')" = 1 ] && ok "an OOM kill is reported once (the die 137 that goes with it is dropped)" || bad "oom: $OUT"
echo "$OUT" | grep -q '^exit_code 134$' && ok "a heap-OOM exit (134) is reported" || bad "134 missing: $OUT"
[ "$(echo "$OUT" | grep -c '^exit_code')" = 2 ] && ok "clean exits (0, 143), other containers and old events are ignored" || bad "extra lines: $OUT"
echo "$OUT" | grep -q 'rc=0' && ok "returns 0 when something crashed" || bad "rc: $OUT"
cat > "$TMP/bin/docker" <<'D'
#!/bin/bash
case "$1" in inspect) echo cid123;; events) :;; esac
D
OUT2="$(run)"; echo "$OUT2" | grep -q 'rc=1' && ok "returns 1 when nothing crashed" || bad "quiet case: $OUT2"
[ $FAIL = 0 ] && echo "all monitor_events tests passed" || exit 1

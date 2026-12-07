#!/bin/bash
# Real-git test: an upstream repo and a member's fork are cloned into SEPARATE folders under repos/<app>/ and
# never mix. Uses local bare repos behind a git "insteadOf" rewrite, so there is no network and no Docker.
# Run: bash test/unit/fork_source.test.sh
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
command -v git >/dev/null 2>&1 || { echo "SKIP: git not installed"; exit 0; }
TMP="$(mktemp -d)"; trap 'rm -rf "$TMP"' EXIT
FAIL=0
ok()   { echo "ok   $1"; }
bad()  { echo "FAIL $1"; FAIL=1; }
check(){ if [ "$2" = "$3" ]; then ok "$1"; else bad "$1 (expected [$3], got [$2])"; fi; }
G() { git -c user.email=t@t -c user.name=t -c init.defaultBranch=main "$@"; }

# upstream: main says UPSTREAM. fork: has the same main PLUS a branch "feature" that says FORK-FEATURE.
G init -q "$TMP/up-work" && echo UPSTREAM > "$TMP/up-work/who" && (cd "$TMP/up-work" && G add -A && G commit -qm up)
G clone -q --bare "$TMP/up-work" "$TMP/upstream.git"
G clone -q "$TMP/upstream.git" "$TMP/fork-work" && (cd "$TMP/fork-work" && G checkout -qb feature && echo FORK-FEATURE > who && G add -A && G commit -qm fork && G push -q origin feature)
G clone -q --bare "$TMP/fork-work" "$TMP/fork.git"
cat > "$TMP/gitconfig" <<EOF
[url "file://$TMP/upstream.git"]
    insteadOf = https://github.com/acme/web.git
[url "file://$TMP/fork.git"]
    insteadOf = https://github.com/eve/web.git
[safe]
    directory = *
EOF
export GIT_CONFIG_GLOBAL="$TMP/gitconfig" REPOS_DIR="$TMP/repos"; unset BACKEND_URL SENTINEL_API_KEY
# the default folder is still "source"
( cd "$ROOT/scripts" && env -u SOURCE_SUBDIR bash ./clone_pull.sh web https://github.com/acme/web.git HEAD dep-1 main >"$TMP/last.log" 2>&1 ); check "upstream clone exits 0" "$?" "0"
check "upstream lives in repos/web/source" "$(cat "$TMP/repos/web/source/who")" "UPSTREAM"

# the fork goes to its own folder, on its own branch
( cd "$ROOT/scripts" && SOURCE_SUBDIR=source-fork-eve bash ./clone_pull.sh web https://github.com/eve/web.git HEAD dep-2 feature >"$TMP/last.log" 2>&1 ); check "fork clone exits 0" "$?" "0"
check "fork lives in repos/web/source-fork-eve" "$(cat "$TMP/repos/web/source-fork-eve/who")" "FORK-FEATURE"
check "upstream checkout was not touched by the fork" "$(cat "$TMP/repos/web/source/who")" "UPSTREAM"
check "the fork folder points at the fork" "$(git -C "$TMP/repos/web/source-fork-eve" remote get-url origin | sed 's#.*/##')" "fork.git"
check "the upstream folder points at the upstream" "$(git -C "$TMP/repos/web/source" remote get-url origin | sed 's#.*/##')" "upstream.git"

# a new push to the fork is pulled into the fork folder only
(cd "$TMP/fork-work" && echo FORK-V2 > who && G commit -qam v2 && G push -q "$TMP/fork.git" feature)
( cd "$ROOT/scripts" && SOURCE_SUBDIR=source-fork-eve bash ./clone_pull.sh web https://github.com/eve/web.git HEAD dep-3 feature >"$TMP/last.log" 2>&1 ); check "fork update exits 0" "$?" "0"
check "fork folder has the new commit" "$(cat "$TMP/repos/web/source-fork-eve/who")" "FORK-V2"
check "upstream still untouched" "$(cat "$TMP/repos/web/source/who")" "UPSTREAM"

# pipeline.sh refuses a folder name that is not source / source-<slug> (it becomes a path)
( cd "$ROOT/scripts" && SOURCE_SUBDIR='../../etc' REPOS_DIR="$TMP/repos" bash ./pipeline.sh web dep-9 https://github.com/acme/web.git HEAD 4100 3000 /health "" main >"$TMP/last.log" 2>&1 ); check "pipeline refuses a path-like SOURCE_SUBDIR" "$?" "1"
case "$(cat "$TMP/last.log")" in *"invalid SOURCE_SUBDIR"*) ok "and says why";; *) bad "no clear message: $(tail -2 "$TMP/last.log")";; esac
( cd "$ROOT/scripts" && SOURCE_SUBDIR='source-A/b' REPOS_DIR="$TMP/repos" bash ./pipeline.sh web dep-9 https://github.com/acme/web.git HEAD 4100 3000 /health "" main >"$TMP/last.log" 2>&1 ); check "pipeline refuses an upper-case or slashed folder name" "$?" "1"

[ "$FAIL" = 0 ] && echo "all fork_source tests passed" || { echo "fork_source tests FAILED"; tail -15 "$TMP/last.log"; exit 1; }

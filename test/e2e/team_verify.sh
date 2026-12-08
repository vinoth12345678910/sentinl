#!/bin/bash
# Strict pass/fail run of the SMALL-TEAM journey: an owner and two developers against the live Sentinel (:3100) and the real
# GitHub repo vinoth12345678910/Team. Usage: team_verify.sh T0 T1 ...   exit 0 only when every check passed
SP=/private/tmp/claude-501/s/951314466720/scratchpad; CLI="node /Users/vinothanandgani/Dev/sentinl/cli/bin/sentinel.js"
APP=Team; REPO=https://github.com/vinoth12345678910/Team; FULL=vinoth12345678910/Team; PW='correct-horse-staple-9'
PASS=0; FAIL=0; FAILED=()
ok()  { PASS=$((PASS+1)); echo "  PASS  $1"; }
no()  { FAIL=$((FAIL+1)); FAILED+=("$1"); echo "  FAIL  $1   <- $2"; }
chk() { if eval "$2"; then ok "$1"; else no "$1" "$3"; fi; }
hdr() { echo; echo "=== $1"; }
jq_() { python3 -c "import sys,json;d=json.load(sys.stdin);print(eval(sys.argv[1]))" "$1" 2>/dev/null; }
otok() { python3 -c "import json;print(json.load(open('/Users/vinothanandgani/.sentinel/config.json'))['token'])"; }
# user tokens: login once, cache for 8 minutes
utok() { local u=$1 f=$SP/tok.$1; if [ -f $f ] && [ $(( $(date +%s) - $(stat -f %m $f) )) -lt 480 ]; then cat $f; else
  curl -s -m 15 -X POST -H 'content-type: application/json' -d "{\"username\":\"$u\",\"password\":\"$PW\"}" http://localhost:3100/auth/login | jq_ "d['accessToken']" | tee $f; fi; }
# sx USER METHOD PATH [json]   (USER = owner | dev1 | dev2 | anon)  -> body on stdout, status in $SP/sx.code
sx() { local who=$1 m=$2 p=$3 d=$4 code t H
  req() { if [ "$who" = anon ]; then H=(); else H=(-H "Authorization: Bearer $t"); fi
    if [ -n "$d" ]; then curl -s -m 40 -o $SP/sx.out -w '%{http_code}' -X $m "${H[@]}" -H 'content-type: application/json' -d "$d" "http://localhost:3100$p"; else curl -s -m 40 -o $SP/sx.out -w '%{http_code}' -X $m "${H[@]}" "http://localhost:3100$p"; fi; }
  if [ "$who" = owner ]; then t=$(otok); elif [ "$who" != anon ]; then t=$(utok $who); fi
  code=$(req)
  if [ "$code" = 401 ] && [ "$who" = owner ]; then (cd /Users/vinothanandgani/Dev/sentinl && $CLI apps >/dev/null 2>&1); t=$(otok); code=$(req); fi
  if [ "$code" = 401 ] && [ "$who" != anon ] && [ "$who" != owner ]; then rm -f $SP/tok.$who; t=$(utok $who); code=$(req); fi
  if [ "$code" = 429 ]; then sleep 25; code=$(req); fi
  echo "$code" > $SP/sx.code; cat $SP/sx.out; }
code() { cat $SP/sx.code; }
WHS=$(docker exec sentinel python3 -c "import json;print(json.load(open('/data/data/secrets.json'))['GITHUB_WEBHOOK_SECRET'])" 2>/dev/null); export WHS
wh() { node $SP/wh_team.js "$@"; }   # ref after [flags]
ndeps() { sx owner GET /apps/$APP/deployments | jq_ "len(d)"; }
newest() { sx owner GET /apps/$APP/deployments | jq_ "sorted(d,key=lambda x:x['created_at'])[-1]['$1']"; }
TERMINAL='^(SUCCESS|FAILED.*|ROLLED_BACK|REJECTED|AWAITING_APPROVAL)$'
wait_new() { local t=0 s n; while [ $t -lt "$2" ]; do n=$(ndeps); if [ "${n:-0}" -gt "$1" ]; then s=$(newest state); echo "$s" | grep -qE "$TERMINAL" && { echo "$s"; return 0; }; fi; sleep 4; t=$((t+4)); done; echo TIMEOUT; return 1; }
wait_state() { local t=0 s; while [ $t -lt "$2" ]; do s=$(sx owner GET /deployments/$1 | jq_ "d['state']"); echo "$s" | grep -qE '^(SUCCESS|FAILED.*|ROLLED_BACK|REJECTED)$' && { echo "$s"; return 0; }; sleep 4; t=$((t+4)); done; echo TIMEOUT; return 1; }
port() { sx owner GET /apps/$APP | jq_ "d['host_port']"; }
cfg()  { curl -s -m 6 http://localhost:$1/config; }
cid()  { docker inspect -f '{{.Id}}' $APP 2>/dev/null | cut -c1-12; }
uid()  { sx owner GET /members | jq_ "next((m['id'] for m in d if m['username']=='$1'),None)"; }
regcode() { # username password [invite] -> HTTP status of a sign-up attempt (JSON built with printf: no quoting surprises)
  local body; if [ -n "$3" ]; then body=$(printf '{"username":"%s","email":"%s@example.test","password":"%s","invite":"%s"}' "$1" "$1" "$2" "$3"); else body=$(printf '{"username":"%s","email":"%s@example.test","password":"%s"}' "$1" "$1" "$2"); fi
  curl -s -m 15 -o /dev/null -w '%{http_code}' -X POST -H 'content-type: application/json' -d "$body" http://localhost:3100/auth/register; }
mkuser() { # username role -> registers through an invite made by the owner
  local u=$1 r=$2 inv
  inv=$(sx owner POST /invites "{\"role\":\"$r\",\"note\":\"team test\"}" | jq_ "d['token']")
  curl -s -m 15 -X POST -H 'content-type: application/json' -d "{\"username\":\"$u\",\"email\":\"$u@example.test\",\"password\":\"$PW\",\"invite\":\"$inv\"}" http://localhost:3100/auth/register >/dev/null; rm -f $SP/tok.$u; }

phaseT0() {
hdr "T0  Start clean: no team app, no test users, solo mode"
sx owner DELETE /apps/$APP >/dev/null
for u in dev1 dev2 dev3; do id=$(uid $u); [ -n "$id" ] && [ "$id" != None ] && sx owner DELETE /members/$id >/dev/null; rm -f $SP/tok.$u; done
sx owner PATCH /orgs/me '{"mode":"solo"}' >/dev/null
chk "T0 clean: no team app, no dev users, organization in solo mode" '[ "$(sx owner GET /apps/$APP >/dev/null; code)" = 404 ] && [ "$(uid dev1)" = None ] && [ "$(sx owner GET /orgs/me | jq_ "d[\"mode\"]")" = solo ]' "not clean"
}

phaseT1() {
hdr "T1  Team mode and invites"
sx owner PATCH /orgs/me '{"mode":"team"}' >/dev/null; chk "T1 the owner switches to team mode" '[ "$(code)" = 200 ] && [ "$(sx owner GET /orgs/me | jq_ "d[\"mode\"]")" = team ]' "mode"
chk "T1 sign-up without an invite is refused (403)" '[ "$(regcode stranger $PW)" = 403 ]' "open sign-up"
chk "T1 an invalid invite token is refused (403)" '[ "$(regcode stranger $PW not-a-token)" = 403 ]' "bad invite accepted"
INV=$(sx owner POST /invites '{"role":"developer","note":"dev1"}' | jq_ "d['token']")
chk "T1 the owner can create a developer invite and sees its status" '[ -n "$INV" ] && [ "$INV" != None ] && sx owner GET /invites | grep -q developer' "invite"
R=$(curl -s -m 15 -X POST -H 'content-type: application/json' -d "{\"username\":\"dev1\",\"email\":\"dev1@example.test\",\"password\":\"$PW\",\"invite\":\"$INV\"}" http://localhost:3100/auth/register)
chk "T1 dev1 registers with the invite and is a DEVELOPER" 'echo "$R" | jq_ "d[\"user\"][\"role\"]" | grep -q developer' "$R"
chk "T1 the same invite cannot be used twice (403)" '[ "$(regcode dev1b $PW $INV)" = 403 ]' "invite reused"
mkuser dev2 developer; chk "T1 dev2 registers too" '[ "$(uid dev2)" != None ]' "dev2"
REV=$(sx owner POST /invites '{"role":"developer"}'); RID=$(echo "$REV" | jq_ "d['id']"); RTK=$(echo "$REV" | jq_ "d['token']"); sx owner DELETE /invites/$RID >/dev/null
chk "T1 a revoked invite no longer works (403)" '[ "$(regcode dev9 $PW $RTK)" = 403 ]' "revoked invite works"
chk "T1 a developer cannot create invites (403)" 'sx dev1 POST /invites "{\"role\":\"developer\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T1 a developer cannot change the organization mode (403)" 'sx dev1 PATCH /orgs/me "{\"mode\":\"solo\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T1 a developer cannot change another member (403)" 'sx dev1 PATCH /members/$(uid dev2) "{\"role\":\"owner\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T1 a developer cannot make himself owner" 'sx dev1 PATCH /members/$(uid dev1) "{\"role\":\"owner\"}" >/dev/null; [ "$(code)" -ge 400 ] && [ "$(sx dev1 GET /orgs/me | jq_ "d[\"user\"][\"role\"]")" = developer ]' "escalated"
}

phaseT2() {
hdr "T2  The owner imports the team app; secrets are scoped"
out=$(cd /Users/vinothanandgani/Dev/sentinl && $CLI deploy $REPO --name $APP 2>&1 | tail -3)
chk "T2 the owner imports the repo: SUCCESS" 'echo "$out" | grep -q "State: SUCCESS"' "$out"
P=$(port); chk "T2 production serves /health and /config" '[ "$(curl -s -m 5 -o /dev/null -w %{http_code} http://localhost:$P/health)" = 200 ] && cfg $P | grep -q production_only_present' "port=$P"
chk "T2 no production secret exists yet" '[ "$(cfg $P | jq_ "d[\"production_only_present\"]")" = "[]" ]' "$(cfg $P)"
sx owner PUT /apps/$APP/protection '{"require_approval":true,"production_branch":"main"}' >/dev/null; chk "T2 the owner protects production (approval required, branch main)" '[ "$(code)" = 200 ] && [ "$(sx owner GET /apps/$APP/protection | jq_ "d[\"require_approval\"]")" = True ]' "protection"
sx owner POST /apps/$APP/env '{"key":"PROD_DATABASE_URL","value":"prod-secret-1","scope":"production"}' >/dev/null
sx owner POST /apps/$APP/env '{"key":"PROD_PAYMENT_KEY","value":"prod-secret-2","scope":"production"}' >/dev/null
sx owner POST /apps/$APP/env '{"key":"PREVIEW_BANNER","value":"PREVIEW","scope":"preview"}' >/dev/null
chk "T2 three variables stored, none of the values readable through the API" 'L=$(sx owner GET /apps/$APP/env); echo "$L" | grep -q PROD_DATABASE_URL && ! echo "$L" | grep -qE "prod-secret"' "values visible"
N=$(ndeps); sx owner POST /apps/$APP/deploy '{}' >/dev/null; st=$(wait_new $N 240); P=$(port)
chk "T2 the owner redeploys production directly (an owner needs no approval)" '[ "$st" = SUCCESS ]' "state=$st"
chk "T2 production now has both production secrets (names)" '[ "$(cfg $P | jq_ "sorted(d[\"production_only_present\"]) == [\"PROD_DATABASE_URL\", \"PROD_PAYMENT_KEY\"]")" = True ]' "$(cfg $P)"
chk "T2 the production page shows banner null (the preview variable did not reach production)" '[ "$(cfg $P | jq_ "d[\"banner\"]")" = None ]' "$(cfg $P)"
}

phaseT3() {
hdr "T3  Who can see what"
chk "T3 dev1 cannot see the app before being given access (404)" 'sx dev1 GET /apps/$APP >/dev/null; [ "$(code)" = 404 ]' "code $(code)"
chk "T3 the app is not in dev1's list" '! sx dev1 GET /apps | grep -q "\"$APP\""' "listed"
sx owner PUT /apps/$APP/access "{\"user_ids\":[$(uid dev1),$(uid dev2)],\"branches\":{\"$(uid dev1)\":[\"dev/alice-*\"],\"$(uid dev2)\":[\"dev/bob-*\"]}}" >/dev/null; chk "T3 the owner gives both developers access with branch rules" '[ "$(code)" = 200 ]' "code $(code)"
chk "T3 the rules are stored (dev1: dev/alice-*, dev2: dev/bob-*)" 'A=$(sx owner GET /apps/$APP/access); echo "$A" | grep -q "dev/alice-\*" && echo "$A" | grep -q "dev/bob-\*"' "rules"
chk "T3 dev1 now sees the app" 'sx dev1 GET /apps/$APP >/dev/null; [ "$(code)" = 200 ]' "code $(code)"
chk "T3 dev1 never gets a secret value from the env list" 'L=$(sx dev1 GET /apps/$APP/env); ! echo "$L" | grep -qE "prod-secret"' "secret visible"
chk "T3 dev1 cannot set a PRODUCTION variable (403)" 'sx dev1 POST /apps/$APP/env "{\"key\":\"X_PROD\",\"value\":\"v\",\"scope\":\"production\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T3 dev1 cannot change the production protection" 'sx dev1 PUT /apps/$APP/protection "{\"require_approval\":false}" >/dev/null; [ "$(code)" -ge 400 ] && [ "$(sx owner GET /apps/$APP/protection | jq_ "d[\"require_approval\"]")" = True ]' "code $(code)"
chk "T3 dev1 cannot change the domain settings (403)" 'sx dev1 PUT /settings/domain "{\"base_domain\":\"evil.example.com\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T3 dev1 cannot give anybody access (403)" 'sx dev1 PUT /apps/$APP/access "{\"user_ids\":[$(uid dev1)]}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T3 dev1 cannot delete the app" 'sx dev1 DELETE /apps/$APP >/dev/null; [ "$(code)" -ge 400 ] && [ "$(sx owner GET /apps/$APP >/dev/null; code)" = 200 ]' "code $(code)"
}

phaseT4() {
hdr "T4  Developer previews: allowed branches only, and no production secrets"
C0=$(cid); N=$(ndeps)
sx dev1 POST /apps/$APP/deploy '{"branch":"dev/alice-search"}' >/dev/null; chk "T4 dev1 may deploy dev/alice-search (rule dev/alice-*)" '[ "$(code)" -ge 200 ] && [ "$(code)" -lt 300 ]' "code $(code)"
st=$(wait_new $N 240); chk "T4 the preview deployment finishes SUCCESS" '[ "$st" = SUCCESS ]' "state=$st"
PP=$(sx owner GET /apps/$APP | jq_ "d['previews']['dev/alice-search']['host_port']")
chk "T4 the preview is recorded with its own port" '[ -n "$PP" ] && [ "$PP" != None ] && [ "$PP" != "$(port)" ]' "pp=$PP"
chk "T4 THE SAFETY PROOF: the preview has no production secrets" '[ "$(cfg $PP | jq_ "d[\"production_only_present\"]")" = "[]" ]' "$(cfg $PP)"
chk "T4 the preview got the preview-scoped variable (banner PREVIEW)" '[ "$(cfg $PP | jq_ "d[\"banner\"]")" = PREVIEW ]' "$(cfg $PP)"
chk "T4 the preview runs the branch code (feature search)" 'cfg $PP | grep -q search' "$(cfg $PP)"
chk "T4 production was not touched (same container)" '[ "$(cid)" = "$C0" ]' "cid changed"
chk "T4 dev1 may NOT deploy a branch outside the rule (dev/bob-profile) (403)" 'sx dev1 POST /apps/$APP/deploy "{\"branch\":\"dev/bob-profile\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T4 dev1 may NOT deploy hotfix/x (403)" 'sx dev1 POST /apps/$APP/deploy "{\"branch\":\"hotfix/x\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T4 dev2 may NOT deploy dev/alice-search (403)" 'sx dev2 POST /apps/$APP/deploy "{\"branch\":\"dev/alice-search\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
N=$(ndeps); sx dev2 POST /apps/$APP/deploy '{"branch":"dev/bob-profile"}' >/dev/null; st=$(wait_new $N 240)
chk "T4 dev2 deploys dev/bob-profile: two previews coexist" '[ "$st" = SUCCESS ] && [ "$(sx owner GET /apps/$APP | jq_ "len(d[\"previews\"])")" = 2 ]' "state=$st"
chk "T4 the two previews use different ports" '[ "$(sx owner GET /apps/$APP | jq_ "len(set(p[\"host_port\"] for p in d[\"previews\"].values()))")" = 2 ]' "ports"
}

phaseT5() {
hdr "T5  Production needs the owner: request, approve, reject"
C0=$(cid); N=$(ndeps)
R=$(sx dev1 POST /apps/$APP/deploy '{"branch":"main"}'); chk "T5 dev1 asks for production: answered 202, waiting for approval" '[ "$(code)" = 202 ]' "code $(code): $R"
RID=$(echo "$R" | jq_ "d['deployment_id']")
sleep 3; chk "T5 production did NOT change while waiting" '[ "$(cid)" = "$C0" ]' "changed"
chk "T5 the request is listed with dev1 as the requester" 'sx owner GET /apps/$APP/requests | grep -q "dev1"' "$(sx owner GET /apps/$APP/requests | head -c 200)"
chk "T5 dev1 cannot approve his own request" 'sx dev1 POST /apps/$APP/deployments/$RID/approve "{}" >/dev/null; [ "$(code)" -ge 400 ]' "code $(code)"
chk "T5 dev2 cannot approve it either" 'sx dev2 POST /apps/$APP/deployments/$RID/approve "{}" >/dev/null; [ "$(code)" -ge 400 ]' "code $(code)"
chk "T5 the owner approves" 'sx owner POST /apps/$APP/deployments/$RID/approve "{}" >/dev/null; [ "$(code)" = 200 ]' "code $(code)"
st=$(wait_state $RID 240); chk "T5 the approved deployment finishes SUCCESS and production was replaced" '[ "$st" = SUCCESS ] && [ "$(cid)" != "$C0" ]' "state=$st"
C1=$(cid); R=$(sx dev2 POST /apps/$APP/deploy '{"branch":"main"}'); RID2=$(echo "$R" | jq_ "d['deployment_id']")
chk "T5 a second request (from dev2) is waiting" '[ "$(code)" = 202 ]' "code $(code)"
chk "T5 the owner rejects it with a reason" 'sx owner POST /apps/$APP/deployments/$RID2/reject "{\"reason\":\"not now\"}" >/dev/null; [ "$(code)" = 200 ]' "code $(code)"
chk "T5 rejected: state REJECTED and production unchanged" '[ "$(sx owner GET /deployments/$RID2 | jq_ "d[\"state\"]")" = REJECTED ] && [ "$(cid)" = "$C1" ]' "state"
chk "T5 a decided request cannot be approved later" 'sx owner POST /apps/$APP/deployments/$RID2/approve "{}" >/dev/null; [ "$(code)" -ge 400 ]' "code $(code)"
chk "T5 the activity trail names who approved and rejected" 'T=$(sx owner GET "/trail?limit=200"); echo "$T" | grep -q "deploy.approve" && echo "$T" | grep -q "deploy.reject"' "trail"
}

phaseT6() {
hdr "T6  Pushes from GitHub (signed webhooks) respect the team rules"
N=$(ndeps); C0=$(cid); SHA=$(git ls-remote https://github.com/$FULL refs/heads/main | cut -c1-40)
W6=$(wh refs/heads/main $SHA); chk "T6 a push to main (production) is accepted (2xx)" '[ "$W6" -ge 200 ] && [ "$W6" -lt 300 ]' "got $W6"
st=$(wait_new $N 90); chk "T6 it becomes an approval request (AWAITING_APPROVAL), it does not deploy" '[ "$st" = AWAITING_APPROVAL ]' "state=$st"
chk "T6 production is unchanged" '[ "$(cid)" = "$C0" ]' "changed"
RID=$(newest deployment_id); sx owner POST /apps/$APP/deployments/$RID/reject '{"reason":"test"}' >/dev/null
SHA2=$(git ls-remote https://github.com/$FULL refs/heads/dev/alice-search | cut -c1-40); N=$(ndeps)
wh refs/heads/dev/alice-search $SHA2 >/dev/null; st=$(wait_new $N 240); chk "T6 a push to a developer branch deploys a preview (SUCCESS)" '[ "$st" = SUCCESS ]' "state=$st"
chk "T6 a push from an unregistered repository with the same name is ignored (202)" '[ "$(wh refs/heads/main $SHA stranger)" = 202 ]' "got"
chk "T6 a wrong signature is refused (400)" '[ "$(wh refs/heads/main $SHA badsig)" = 400 ]' "got"
}

phaseT7() {
hdr "T7  Fork sources (the checks that need no second GitHub account)"
chk "T7 a malformed fork name is refused (400)" 'sx owner POST /apps/$APP/sources "{\"full_name\":\"not a repo\"}" >/dev/null; [ "$(code)" = 400 ]' "code $(code)"
sx owner POST /apps/$APP/sources '{"full_name":"dev-two/Team","kind":"fork"}' >/dev/null; chk "T7 the owner registers a fork source (dev-two/Team)" '[ "$(code)" = 200 ] || [ "$(code)" = 201 ]' "code $(code): $(head -c 160 $SP/sx.out)"
chk "T7 the fork appears in the sources list" 'sx owner GET /apps/$APP/sources | grep -q "dev-two/Team"' "not listed"
sx owner POST /apps/$APP/sources '{"full_name":"dev-two/Team","kind":"fork"}' >/dev/null
chk "T7 registering the same fork again does not create a duplicate" '[ "$(sx owner GET /apps/$APP/sources | jq_ "len([s for s in d if s[\"full_name\"]==\"dev-two/Team\"])")" = 1 ]' "duplicate"
chk "T7 a developer cannot connect a repository that is not provably his own fork (403)" 'sx dev1 POST /apps/$APP/sources "{\"full_name\":\"dev-one/Team\",\"kind\":\"fork\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T7 a push from an UNREGISTERED fork is ignored (202)" '[ "$(wh refs/heads/main 0123456789abcdef0123456789abcdef01234567 stranger)" = 202 ]' "got"
SID=$(sx owner GET /apps/$APP/sources | jq_ "[s['id'] for s in d if s['full_name']=='dev-two/Team'][0]")
sx owner DELETE /apps/$APP/sources/$SID >/dev/null; chk "T7 the owner removes the fork source" '! sx owner GET /apps/$APP/sources | grep -q "dev-two/Team"' "still listed"
}

phaseT8() {
hdr "T8  Taking access away takes effect at once"
sx owner PUT /apps/$APP/access "{\"user_ids\":[$(uid dev2)]}" >/dev/null
chk "T8 after removing dev1 from the app, dev1 gets 404" 'sx dev1 GET /apps/$APP >/dev/null; [ "$(code)" = 404 ]' "code $(code)"
chk "T8 dev1 cannot deploy it any more" 'sx dev1 POST /apps/$APP/deploy "{\"branch\":\"dev/alice-search\"}" >/dev/null; [ "$(code)" -ge 400 ]' "code $(code)"
chk "T8 dev2 still can see it" 'sx dev2 GET /apps/$APP >/dev/null; [ "$(code)" = 200 ]' "code $(code)"
sx owner PATCH /members/$(uid dev2) '{"role":"viewer"}' >/dev/null; rm -f $SP/tok.dev2
chk "T8 dev2 demoted to viewer: can look, cannot deploy (403)" 'sx dev2 GET /apps/$APP >/dev/null; [ "$(code)" = 200 ] && sx dev2 POST /apps/$APP/deploy "{\"branch\":\"dev/bob-profile\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
chk "T8 a viewer cannot change anything (env, 403)" 'sx dev2 POST /apps/$APP/env "{\"key\":\"A\",\"value\":\"b\",\"scope\":\"preview\"}" >/dev/null; [ "$(code)" = 403 ]' "code $(code)"
id=$(uid dev1); sx owner DELETE /members/$id >/dev/null; chk "T8 deleting dev1: his token stops working (401)" 'sx dev1 GET /orgs/me >/dev/null; [ "$(code)" = 401 ]' "code $(code)"
chk "T8 the only owner cannot be demoted (the organization always has an owner)" 'sx owner PATCH /members/$(uid Vinoth) "{\"role\":\"developer\"}" >/dev/null; [ "$(code)" -ge 400 ] && [ "$(sx owner GET /orgs/me | jq_ "d[\"user\"][\"role\"]")" = owner ]' "code $(code)"
}

phaseT9() {
hdr "T9  Previews are cleaned up, and team mode can be left again"
wh refs/heads/dev/alice-search 0000000000000000000000000000000000000000 deleted >/dev/null; sleep 8
chk "T9 deleting a branch removes only that preview" '[ "$(sx owner GET /apps/$APP | jq_ "len(d[\"previews\"])")" = 1 ] && ! docker ps -a --format "{{.Names}}" | grep -q "^$APP-pv-dev-alice-search"' "previews left"
chk "T9 production still serves" '[ "$(curl -s -m 5 -o /dev/null -w %{http_code} http://localhost:$(port)/health)" = 200 ]' "down"
sx owner DELETE /members/$(uid dev2) >/dev/null
sx owner PATCH /orgs/me '{"mode":"solo"}' >/dev/null; chk "T9 with no other members the owner can go back to solo" '[ "$(sx owner GET /orgs/me | jq_ "d[\"mode\"]")" = solo ]' "mode"
sx owner DELETE /apps/$APP >/dev/null; sleep 6
chk "T9 deleting the team app removes its containers and previews" '[ "$(docker ps -a --format "{{.Names}}" | grep -c "^$APP")" = 0 ] && [ "$(sx owner GET /apps/$APP >/dev/null; code)" = 404 ]' "left: $(docker ps -a --format '{{.Names}}' | grep ^$APP | tr '\n' ' ')"
chk "T9 the other apps (solo, Stress_test) are untouched" '[ "$(docker ps --filter name=solo -q | wc -l | tr -d " ")" = 1 ] && [ "$(docker ps --filter name=Stress_test -q | wc -l | tr -d " ")" = 1 ]' "others affected"
}

for p in "$@"; do phase$p; done
echo; echo "================ RESULT: $PASS passed, $FAIL failed ================"
for f in "${FAILED[@]}"; do echo "  FAILED: $f"; done
echo ALLDONE
[ $FAIL = 0 ]

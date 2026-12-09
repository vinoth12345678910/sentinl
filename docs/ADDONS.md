# Sentinel — The Seven Add-on Features

These are the extra features on top of the core platform. The core plan, per-person plans and status are in [`PLAN.md`](PLAN.md); the project snapshot is in [`PROJECT_UPDATE.md`](PROJECT_UPDATE.md).

**The story they tell:** Sentinel checks before deploy (CVE Gate, Env Drift, AI Review), proves recovery (Chaos Drill), and explains and contains what still goes wrong (Failure Playbooks, Quarantine, tamper-evident audit log).

## Rules for every add-on
- Behind an environment switch that defaults to today's behaviour (off).
- Fails open: a problem in the add-on never fails a deploy.
- Has a test before it is merged.
- Built on its own branch `feat/addon-<name>`, cut from `feat/sentinel-addons`.

## Overview (in the agreed build order)

| # | Add-on | Type | Owner | Effort | Switch | Status |
|---|---|---|---|---|---|---|
| 1 | Dependency CVE Gate | cyber | Vinoth | ~3 h | `GUARD_CVE=1` | built and tested; off by default |
| 2 | Quarantine / incident mode | cyber | Vinoth (backend), Anand (button) | ~2 h | always available, owner/admin only | built and tested |
| 3 | Tamper-evident audit log | cyber | Anand | ~2 h | `AUDIT_CHAIN=1` | skeleton only |
| 4 | Failure Playbooks | explain | Mirudull | ~3 h | on with the autopsy | built and tested (Mirudull); UI pending |
| 5 | Env Drift Check | prevent | Vinoth | ~2 h | `GUARD_ENV_DRIFT=1` | built and tested; off by default |
| 6 | Chaos Drill | prove | Vinoth (endpoint), Anand (button), uses Mirudull's autopsy | ~2 h | `CHAOS_DRILL=1` | backend built and tested; off by default |
| 7 | AI Review | prevent | Vinoth (~4 h), Anand (~1 h card) | ~5 h | `AI_REVIEW=1` + `ANTHROPIC_API_KEY` | backend built and tested (not run against the live Claude API); off by default |

Cut order if time runs short: **3, then 2, then 7, then 1.** Keep 4, 5 and 6, which carry the demo. Total is about 19 person-hours on top of the core.

---

## 1. Dependency CVE Gate (cyber, Vinoth, ~3 h)

**Problem:** A typical app pulls in hundreds of packages. Some versions have known security holes, and nobody checks.

**How it works**
1. The Pre-flight Guard reads `package-lock.json` (or pinned `requirements.txt`) and lists every `package@version`.
2. It sends the list in one batch to the public OSV vulnerability database (osv.dev).
3. For each hit it records the advisory ID, severity, and the fixed version.
4. Critical and high severity are reported as blocking findings. Medium and low are warnings.
5. In `block` mode a critical finding stops the deploy (`FAILED_AT_PREFLIGHT`). In `warn` mode it only logs.

**What users see:** a finding in the Guard report such as "`lodash@4.17.15`: GHSA-xxxx (high), fixed in 4.17.21".

**In the code:** a scanner module with the same report, the same `GUARD_MODE` switch and the same fail-open behaviour.

**Limits:** it only catches known vulnerabilities, not brand-new malicious packages. It needs outbound internet and sends only package names and versions. If OSV is unreachable it skips with a warning and never fails the deploy. Unpinned dependencies can't be checked exactly.

**Notes from the first build:** the OSV batch call returns only advisory IDs, so severity and fixed version need one extra lookup per advisory. A critical or high finding in a dev-only dependency is downgraded to a warning, so dev tooling never blocks a deploy.

**Files (done)**
- `src/services/dependencyScanner.js`, `scripts/preflight-cli.js` (runs it when `GUARD_CVE=1`), `src/routes/versions.js` (dry-run route, 7 s budget because of the app's 10 s request timeout), `.env.example`.
- Tests: `dependencyScanner.test.js`, `cve_stage.test.js` (through `preflight.sh` against a local fake OSV); also checked once against the real OSV.
- Still for Anand: show the advisories in `frontend/components/preflight/PreflightReport.js`. Each finding carries `package`, `version`, `severity` and `advisories[]` (`id`, `severity`, `fixed`); the report has a `dependencies` summary `{ checked, vulnerable, skipped }`.

---

## 2. Quarantine / incident mode (cyber, Vinoth backend, Anand button, ~2 h)

**Problem:** An app has been compromised (a crypto-miner, a backdoor). Deleting it destroys the evidence. Leaving it running lets the attacker keep going.

**How it works**, when the owner presses "Quarantine":
1. **Save evidence first:** `docker logs`, `docker diff` (files changed since the image was built), `docker top` (running processes), `docker inspect` and a stats snapshot, written to `repos/<app>/quarantine/<timestamp>/`.
2. **Contain:** disconnect the container from its network and `docker pause` it, so nothing goes in or out and memory is preserved.
3. **Stop automation fighting you:** turn off its restart policy, and mark the app so `monitor.sh` skips it (otherwise the monitor would "recover" the attacker's app).
4. Record an audit-log entry and send an alert.
5. "Release" undoes it, or you delete the app after reviewing the evidence.

**What users see:** a red "Quarantined" banner, a downloadable evidence bundle, and a Release button.

**Limits:** it is not full forensics (no memory dump). The monitor change touches `monitor.sh`, which Mirudull also edits, so agree on it first.

**Notes from the build**
- The marker file `repos/<app>/quarantined.txt` is written first. While it exists: `monitor.sh` idles, `start-monitors.sh` starts no monitor, and `pipeline.sh` and `rollback.sh` refuse to run (a deploy would replace the evidence).
- Everything in the evidence bundle is secret-masked (environment values in `docker inspect`, log lines, process arguments), and files are owner-only (`0600`/`0700`).
- Each evidence item is best effort and containment still happens if one fails. If nothing could be frozen the API answers HTTP 500 with `contained: false`, and the marker stays so automation keeps away.
- Release restarts the container: after a network disconnect and reconnect its published ports must be bound again (verified with a real container).
- API: `POST /apps/:repo/quarantine` (body `{ reason? }`), `POST .../release`, `GET /apps/:repo/quarantine`, `GET .../evidence` (`.tar.gz`). Owner or admin only; others get 404.

**Files (done)**
- `src/services/quarantineService.js`, `src/routes/quarantine.js` (mounted in `src/app.js`), `scripts/monitor.sh`, `scripts/start-monitors.sh`, `scripts/pipeline.sh`, `scripts/rollback.sh`.
- Tests: `quarantine_guards.test.sh`, `quarantine_service.test.js`, `quarantine_api.test.js`, `quarantine_e2e.test.js` (real container).
- Still for Anand: `frontend/components/security/QuarantineButton.js`. The alert is a hook only: it calls `alertService.sendQuarantineAlert` if Anand's service defines it.
- The `monitor.sh` change is small (one skip block); tell Mirudull before merging.

---

## 3. Tamper-evident audit log (cyber, Anand, ~2 h)

**Problem:** After an incident, an attacker or insider can edit or delete audit rows to cover their tracks.

**How it works**
1. Each audit entry stores a hash: `HMAC(secret, previous_hash + this entry's contents)`. Entries form a chain.
2. A "Verify integrity" button re-computes the chain from the first entry and reports the first entry that doesn't match, for example "entry #123 was altered".
3. Existing rows get chained at migration time. Anything before that can't be proven.

**What users see:** on the admin audit page, a green "Log intact" or a red "Tampered at entry #123".

**Limits:** use a server-side secret key for the HMAC, so someone with only database access can't rebuild the chain. Someone with both the database and the key still could, so for stronger proof admins should copy the latest hash somewhere external. Say this honestly in the pitch.

**Files**
- New skeletons: `src/services/auditChain.js`, `frontend/components/security/AuditIntegrity.js`.
- Existing files to edit later: `src/services/auditLogService.js` (store the hash on insert), `src/db.js` (migration for the hash columns), `src/routes/auditLog.js` (verify endpoint), `frontend/pages/admin/audit.js` (show the result).

---

## 4. Failure Playbooks (Mirudull, ~3 h)

**Problem:** After a crash, users get raw logs and have to guess the fix.

**How it works:** a function `diagnose(autopsy)` matches the crash facts and log tail against a list of rules and returns the likely cause, the fix, and an action button. Example rules:

| Signal | Diagnosis | Fix action |
|---|---|---|
| Exit code 137 or OOM flag | Out of memory (limit is 512 MB) | Show peak memory, suggest a higher limit |
| `EADDRINUSE`, or the log says "listening on 8080" while Sentinel expects 3000 | Port mismatch | "Set container port to 8080" button |
| `ECONNREFUSED …:5432` / `3306` / `6379` | Database unreachable or not configured | Link to the env page |
| `process.env.X is undefined`, `KeyError: 'X'` | Missing env var `X` | Opens env page with `X` pre-filled |
| `Cannot find module` | Missing dependency or wrong build | Check the build and lockfile |
| `EACCES`, permission denied | App runs as uid 1000 and cannot write there | Use `/tmp` or fix permissions |

**What users see:** on the autopsy page, "Likely cause: port mismatch. Your app listens on 8080 but Sentinel expects 3000. [Fix port]".

**Limits:** these are heuristics, so label them "likely". Test each rule against real log samples.

**Files**
- New skeletons: `src/services/failurePlaybooks.js`, `frontend/components/autopsy/FixSuggestions.js`.
- Existing files to edit later: `src/services/flightRecorder.js` (call `diagnose` when saving an autopsy), `frontend/components/autopsy/AutopsyTimeline.js` (render the suggestions).

---

## 5. Env Drift Check (Vinoth, ~2 h)

**Problem:** The most common first-deploy failure: it works on your laptop because `.env` is there, and crashes on the server because the variable was never set.

**How it works**
1. The Guard scans the source for environment reads: `process.env.X`, `process.env["X"]`, `const { A, B } = process.env` (JS), `os.environ`, `os.getenv` (Python), `os.Getenv` (Go).
2. It separates required variables (read with no default) from optional ones (`|| "default"`, `??`, `.get(x, default)`).
3. It compares the names against the variables set for the app. Names only; the values are never read. Well-known ones (`NODE_ENV`, `PORT`, `PATH`) are ignored.
4. Required but missing variables become warnings.

**What users see:** "`DATABASE_URL` is read at `src/db.js:3` but not set. [Add variable]".

**Limits:** dynamic reads like `process.env[name]` can't be resolved, and frameworks that inject variables can cause false alarms. It is advisory only.

**Notes from the build**
- The variable names come from `repos/<app>/.env.deployment` (the file the webhook writes just before each deploy, which is what the container gets) in the pipeline, and straight from the database (names only, nothing decrypted) in the dry-run route. Variables set by Dockerfile `ENV` lines count as set.
- Test files and folders (`test/`, `*.test.js`, `test_*.py`, `*_test.go`, ...), `node_modules` and build output are skipped. Symlinks are not followed.
- A read is **optional** when the code gives it a default (`|| 'x'`, `??`, `.get(x, default)`) or treats absence as normal: `if (process.env.X)`, `!process.env.X`, `process.env.X ? a : b`, `process.env.X !== '0'`, or `const x = process.env.X; if (!x) ...` (also in Python and Go). This cut false alarms on Sentinel's own code from 6 to 0. It is a heuristic and stays advisory.
- A name read with a default in one place but without one in another counts as required. Go's `os.Getenv` has no default mechanism, so it is treated as required; `os.LookupEnv` is optional.
- Advisory only: it adds warnings and never changes `blocking` or `passed`, even in `block` mode.
- The report gains `env_drift: { reads, missing: [names], skipped }`; each warning is `{ rule: 'missing-env-var', file, line, message, name }`.

**Files (done)**
- `src/services/envDriftScanner.js`, `scripts/preflight-cli.js`, `scripts/preflight.sh` (exports the env file path), `src/routes/versions.js` (dry-run route), `.env.example`.
- Tests: `envDriftScanner.test.js` (18 cases), `env_drift_stage.test.js` (through `preflight.sh`), plus a dry-run route case in `versions_api.test.js`.
- Still for Anand: the "[Add variable]" link in `frontend/components/preflight/PreflightReport.js` (use `warning.name` to prefill the env page).

---

## 6. Chaos Drill (Vinoth endpoint, Anand button, Mirudull's autopsy, ~2 h)

**Problem:** Users have to trust that recovery works. Nobody tests it until the real crash.

**How it works**
1. A "Test my recovery" button calls `POST /apps/:repo/chaos`, which kills the app container (`docker kill`).
2. Mirudull's crash detection notices and builds an autopsy, marked `drill: true`.
3. The app recovers by auto-rollback or restart.
4. The UI shows a live timeline: killed → detected after N s → recovered after M s, with the measured recovery time.

**Safety rules:** owner or admin only, a confirm dialog, a rate limit (for example once per 10 minutes), never during a deploy, and drill alerts are labelled "DRILL" so they don't page anyone.

**Limits:** the app is genuinely down for the recovery time, so the dialog must say so. It depends on Mirudull's detection being built first.

**Notes from the build**
- **Docker does not restart a container that was killed with `docker kill`** (checked on this Docker: it stays `exited` even with `--restart unless-stopped`). So recovery cannot come from Docker. Today it comes from `monitor.sh` (a rollback after 5 failed checks, about 2.5 minutes) and, later, Mirudull's crash handler.
- The drill therefore **measures** the platform: `killed` -> `down` (first failed health check) -> `recovered` (health is back). If nothing recovers the app within `CHAOS_RECOVERY_TIMEOUT_SECONDS` (default 240), the drill **starts the container itself** so it never leaves the app dead, and reports `not_recovered` with `restored_by_sentinel: true`. That outcome is itself the useful finding: "your app does not recover on its own".
- The record says whether the app came back on the **same image or after a rollback** (`image_before`, `image_after`, `rolled_back`). A recovery by `monitor.sh` reverts to the previous version, so the UI dialog must say so.
- `detection_seconds` is when the drill first saw the app down. The platform's own detection time will come from the autopsy (`autopsy_id` is reserved for the Flight Recorder to fill in).
- Safety: the server-wide switch `CHAOS_DRILL=1`; owner or admin only; the API requires `{ "confirm": true }`; refused when the app is quarantined, a deploy or rollback is in progress (stale ones are ignored), another drill is running (409) or the cooldown has not passed (429, `CHAOS_COOLDOWN_SECONDS`, default 600).
- API: `POST /apps/:repo/chaos` (202, returns `poll` URL), `GET /apps/:repo/chaos/:drillId` (poll it). Statuses: `killed`, `down`, `recovered`, `not_recovered`, `abandoned`. Records live in `repos/<app>/chaos/<drillId>.json`.
- **Integrated with the Flight Recorder** (Mirudull's `handleCrash` calls `chaosService.activeDrill()`): a crash during a drill is recorded with `drill: true`, reason `exit_code` and `oom_killed: false` (`docker kill` exits 137, which is not an out-of-memory kill), gets **no** Failure Playbook suggestions and **no** AI root-cause call (the crash was intentional), and the drill record's `autopsy_id` points at its autopsy (`chaosService.linkAutopsy`). Recovery is then done by the Flight Recorder's own rollback, so after a drill the app is normally on its **previous version**: the confirm dialog must say so.

**Files (done)**
- `src/services/chaosService.js`, `src/routes/chaos.js` (mounted in `src/app.js`), `.env.example`.
- Tests: `chaos_service.test.js` (fake docker, scripted platform), `chaos_api.test.js`, `chaos_e2e.test.js` (real container: kill, platform restart, and the safety-net restore).
- Still for Anand: `frontend/components/chaos/ChaosDrillButton.js`, and labelling drill alerts "DRILL" in `alertService`.
- Test of the hand-off: `chaos_flight_recorder.test.js`.

---

## 7. AI Review (Vinoth ~4 h; Anand ~1 h for the card)

**Problem:** Deterministic rules can't judge code. They won't notice an SQL query built from user input or a missing auth check.

**How it works**
1. After the Guard passes (no secrets found), Sentinel takes the changed files since the last deployed commit (a size-capped diff, for example 30 KB).
2. It masks any secret-looking text and skips files like `.env`.
3. It sends them to Claude with a fixed prompt and asks for strict JSON: `{ severity, file, line, issue, fix }`.
4. The result goes into the report as `ai_review`, shown as a card with an "AI-generated, please verify" note.
5. Results are cached per commit hash, so retries don't cost twice.

**Switches:** `AI_REVIEW=1`, an `ANTHROPIC_API_KEY` on the server, and a model setting (a smaller model for cost, a larger one for quality). Off by default.

**Safety rules**
- Advisory only: it never blocks a deploy.
- Fail open: an API error or timeout only shows "AI review unavailable".
- Prompt injection: repo contents are untrusted and might contain text aimed at the model. So the AI has no tools, the output is shown as plain text (never HTML), and nothing acts on it automatically.
- Privacy: code leaves your server, so it is opt-in and the pitch should say so.

**Bonus:** the same call can explain crashes on the autopsy ("crashed because `DATABASE_URL` was missing after commit `abc123`").

**Notes from the build**
- **New dependency:** `@anthropic-ai/sdk` (with 7 small transitive packages) was added to `package.json` and the lockfile, as you chose. It is only `require()`d when a review actually runs, so deploys that leave AI Review off never load it. `npm ci --dry-run` passes with the new lockfile.
- **What is sent:** the unified diff of the files changed since the last successful deployment's commit (found from the deployment records); on a first deploy, the tracked source files. Capped at 30 files, 8 KB per file and 30 KB in total (`AI_REVIEW_MAX_BYTES`), code files first. Secret-looking text is masked first; `.env*`, keys, lockfiles, minified files, source maps, SVG and binaries are never sent. Nothing is sent when the Guard found a blocking issue, and a redeploy of the commit that is already live sends nothing.
- **Model and request:** default `claude-opus-5-5` (`AI_REVIEW_MODEL`), effort `medium`, structured output (`output_config.format` with a JSON schema), no tools, no thinking or sampling parameters (not accepted by this model). The server-side refusal **fallback** is on by default, as Anthropic recommends for this model (`AI_REVIEW_FALLBACKS=0` turns it off); if the API rejects the fallback beta (HTTP 400) the request is retried once without it. A review is bounded by `AI_REVIEW_TIMEOUT_SECONDS` (60) with one retry.
- **Untrusted input and output:** repository text sits inside `<file>` tags (a file cannot close the tag), the system prompt says never to follow instructions found there, and the model has no tools. The answer is validated: severities coerced, text trimmed to 600 characters and stripped of control characters, at most 15 findings sorted by severity, and **findings about files that were not sent are dropped**. The UI must still render everything as plain text.
- **Result:** `report.ai_review = { status: 'ok'|'skipped'|'unavailable', reason?, model, commit, summary, findings: [{ severity, file, line, issue, fix }], files_reviewed, files_omitted, truncated, dropped_findings, cached, usage }`. Cached in `repos/<app>/ai_review/<commit>.json` per commit and model; only successful reviews are cached. It never changes `blocking`, `warnings` or `passed`, and any error is reported as `unavailable` without details.
- **Cost (an estimate, not measured):** a full-size review is roughly 8-10K input tokens plus the model's output, so on the order of a few cents to 15 cents per new commit on Claude Opus 5.5. A smaller model (`AI_REVIEW_MODEL`) is cheaper.
- **Not verified:** I have no API key here, so the real Claude API was never called. The request is built by the real SDK and checked against a local fake of the API (path, auth, version, beta header, body), and follows Anthropic's documented format, but the first live review should be tried on a throwaway app.
- AI Review runs in the pipeline only. The dry-run route (`POST /apps/:repo/preflight`) does not call it (the app has a 10 s request timeout); read the result from the deployment's report.

**Files (done)**
- `src/services/aiReview.js`, `scripts/preflight-cli.js`, `scripts/preflight.sh` (exports the app folder and deployment id), `.env.example`, `package.json` and `package-lock.json`.
- Tests: `aiReview.test.js` (real git repositories and a fake client), `ai_review_stage.test.js` (through `preflight.sh` with the **real SDK** against a local fake API).
- Still for Anand: `frontend/components/preflight/AiReviewCard.js`, rendering `report.ai_review` as plain text with an "AI-generated, please verify" note.

---

## Environment switches (`AUDIT_CHAIN=1` and `GUARD_ENV_DRIFT=1` on by default; others off by default)

| Variable | Add-on | Purpose |
|---|---|---|
| `GUARD_CVE=1` | 1 | Check dependencies against OSV |
| `OSV_API_URL` | 1 | Override the OSV endpoint (mirror or test server) |
| `AUDIT_CHAIN=1` | 3 | Hash-chain new audit entries |
| `AUDIT_CHAIN_KEY` | 3 | Server-side HMAC key for the chain |
| `GUARD_ENV_DRIFT=1` | 5 | Warn about environment variables the code needs but the app lacks |
| `CHAOS_DRILL=1` | 6 | Enable the chaos drill endpoint |
| `AI_REVIEW=1` | 7 | Enable AI review |
| `ANTHROPIC_API_KEY` | 7 | Server-side key for the Claude API |
| `AI_REVIEW_MODEL` | 7 | Model used for the AI Review (default `claude-opus-5-5`) |
| `AI_ROOT_CAUSE` | 4 (bonus) | Mirudull's optional Claude explanation on a crash autopsy (default off) |
| `AI_ROOT_CAUSE_MODEL` | 4 (bonus) | Model for that explanation (default `claude-haiku-4-5-20251001`). Separate from `AI_REVIEW_MODEL` so the two features never share a setting |

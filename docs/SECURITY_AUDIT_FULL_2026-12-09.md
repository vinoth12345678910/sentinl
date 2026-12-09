# Full security audit, public subdomain included, with UI testing (2026-12-09)

**Target:** a fresh throwaway instance on `http://127.0.0.1:3917` (temp data folder, generated secrets, no `.env`, stubbed pipeline scripts), plus three **temporary Cloudflare quick-tunnel addresses** (`*.trycloudflare.com`) that pointed at it for a few minutes each and are now shut down (the public address answers 530).
**Ownership and environment (confirmed by the repo owner in chat):** their own machine, a disposable instance with test data, not production; they agreed the public address could be live briefly. Test accounts only (`audit_owner`, `audit_devA`, `audit_devB`, `audit_viewer`, all `@example.test`).
**Code under test:** branch `fix/legacy-bugfix-audit` at `6ad5081` (includes every fix from earlier today). cloudflared `2026.12.0`.
**Scope:** read-only. No source file was changed by this audit.

## Result

| | Count |
|---|---|
| Critical | 0 |
| High | 0 |
| Medium | 0 |
| Low (open) | 3: F4 (still open), F5 and F6 (new) |
| Re-verified fixed | F1, F2, F3, N1, favicon, import wording, activity labels |

Endpoint verdicts: **179 routes, 179 verdicts**: 147 VERIFIED, 4 NOT VERIFIED (all Low), 28 INCONCLUSIVE (each with its reason). No Critical or High finding, so there are no hand-off tasks.

## What was checked, and how

**Local, all routes (127.0.0.1)**
- Inventory from code: **179 registrations** = 149 API routes (each in the deny-by-default policy table) + 30 static pages. Runtime: 47 documented endpoints, all present; 101 routes undocumented (docs gap only); **0 hidden routes** (31 guessed debug, secret and traversal paths all denied).
- No-credential sweep: 179 routes, **0** non-public routes answering anything but 401 or 403.
- Authorization matrix: **603 checks** (developer A or B against the other's app, viewer against owner routes, role against permission), **0 not denied**.
- Data scoping on "any signed-in user" routes: apps, deployments, projects, teams all scoped. **F1 re-checked: fixed.**
- Tokens and sessions: tampered, `alg:none`, expired, wrong-key and ghost-user tokens refused; the role is re-read server-side; query-string token only on streaming routes; refresh token revoked at logout; login messages identical for unknown user and wrong password.
- Webhook: 7 bad-signature, size and content-type cases rejected; nothing created.
- Fuzz pass: **770 requests, 0 server errors** (50 before the fixes), no SQL or command injection, no reflected input, no secrets in logs, server never crashed. **F2 and F3 re-checked: fixed.**

**Public subdomain (HTTPS through a Cloudflare quick tunnel)**
- The new reachability code (`waitUntilReachable`) reported the fresh address reachable on all three runs.
- Sentinel's Host check, with no `ALLOWED_HOSTS`: the public hostname got `400 Invalid host header`, the safe default. For the tests, cloudflared rewrote the Host header to `localhost` (the same flag sentinel already uses for nginx).
- Over HTTPS: logins worked; the refresh cookie was `HttpOnly; Secure; SameSite=Strict`; HSTS present; CORS from an evil origin got no `Access-Control-Allow-Origin`.
- No-credential sweep over the public address: **130 non-public routes, 0** answering anything but 401 or 403.
- Cross-user checks over the public address: developer A reading developer B's app 404; viewer on an owner route 403; developer A editing B's access 403; viewer's `/teams` `[]` (F1 fix holds); wrong-key token with role owner 401; malformed JSON 400 (F2 fix holds); webhook with a wrong signature 400.
- **Rate limit through Cloudflare:** the 429 starts at request #55. Giving every request a different `X-Forwarded-For` did **not** dodge it (still 429), so the limit counts the real client address.
- From the internet, with no login: `GET /metrics` returned 200 with host CPU, memory, disk and app counts (F4 proven publicly), and `/health` returned `environment` and `version`.

**UI testing (real browser, real clicks and typing)**: the 31-scenario table the repo owner confirmed earlier was reused. A run on the local instance (earlier today) covered all 31 plus one extra. This run repeated the key journeys on the final code **through the public address** (table below). The scenarios not repeated through the public address are listed under "Not re-run".

## Findings

### F4: Low (still open): server-wide metrics exposed to the internet
- **Where:** `GET /metrics` is public (`src/services/policy.js:40`); `GET /monitoring/health` is open to any signed-in user (`policy.js:70`); `/health` shows `environment` and `version`.
- **Proof:** over the public subdomain with no credentials, `GET /metrics` returned 200 with 52 lines of host CPU, memory, disk, load and app and deployment counts.
- **Impact:** reconnaissance only, but now visible to anyone who finds a tunnel address.
- **Fix idea:** keep `/health` to `{status}`; put `/metrics` behind an API key or a localhost allowlist; give `/monitoring/health` the `node.view` permission.

### F5: Low (new): a wrong type is accepted as a team name
- **Where:** `POST /teams` and `PATCH /teams/:id` (`src/routes/teams.js`) use `name` without checking it is a string.
- **Proof:** `POST /teams {"name": 12345}` returned `201` with `{"name":"12345.0"}` (a number stored, then returned mangled). Projects reject the same input (`POST /projects {"name": {"x":1}}` gives 400).
- **Impact:** wrong data in the database. No screen is affected, because the frontend always sends strings; only the API is exposed, and only to an owner.
- **Fix idea:** require a trimmed string of 1 to 100 characters, as the project routes effectively do.

### F6: Low (new): no length limit on team names
- **Where:** same routes as F5.
- **Proof:** `POST /teams {"name": "<200,000 characters>"}` returned `201`; stored in full. In the browser the Teams page becomes **2,175,090 px wide** with 240,000 characters of text (`docs/sde-test-evidence/public-F6-long-team-name.png`). No script injection came through (0 `<script>` tags).
- **Impact:** an owner (or anyone with the owner API key) can break the Teams page for everyone who can see it and bloat the database. The 1 MB request limit is the only bound.
- **Fix idea:** the same length limit as F5 (about 100 characters).

### Re-verified fixed in this run
| Earlier finding | Evidence now |
|---|---|
| F1: team and project data readable by any signed-in user | Viewer and developer `/teams` return `[]` (local and public); developer sees "No teams yet" in the browser |
| F2: malformed JSON gave a 500 | 400 locally and over the public address; fuzz shows 0 server errors |
| F3: duplicate name gave a 500 with database text | 409 without database text; fuzz clean |
| N1: owner's new-app page read-only | `pubapp` created through the public address: no read-only banner, "Deploying…" button present |
| Favicon 404 | `/favicon.ico` is 204 (also over the public address) |

### Information, not defects
- **Quick tunnels have no sign-in in front.** Anyone who has the random address reaches the login page. Sentinel's own login, rate limit and Host check apply, and they held up.
- **Host check blocks a quick tunnel by default.** That is the safe behaviour. To expose sentinel this way you need `ALLOWED_HOSTS=<the address>` or cloudflared's `--http-host-header localhost`.
- **Restarting the origin dropped the quick tunnel** in one run (everything returned 530 until a new tunnel was made). Quick tunnels carry no uptime promise; the address also changes each time.
- Carried over from the last audit: the shared 60-requests-a-minute limit has no per-account lockout; `POST /central/link/start` makes the server fetch an owner-supplied URL (owner only); the streaming routes accept `?token=`; a fresh instance can be claimed by its first visitor; the browser Content-Security-Policy is switched off; refresh tokens are stored in plain text.

## UI testing through the public subdomain

| Scenario | Expected | Actual | Verdict | Evidence |
|---|---|---|---|---|
| S1 first load of `/login` | No console errors | Favicon is 204 now; one console message remains, the 401 from the silent session check | **FAIL** (Low, by design) | public-S01-login.png |
| S2 empty sign-in | "Please fill in all fields.", no request | Exactly that | PASS | n/a |
| S6 wrong, then right password | "Invalid credentials." then dashboard | Exactly that, over HTTPS | PASS | n/a |
| S10 developer: sidebar and `/admin/members` | No admin items, no owner data | 0 admin links; "Only owners can manage members" | PASS | public-S10-developer-admin-members.png |
| S12/S13 developer in no team opens Teams | No owner teams | "No teams yet" | PASS | n/a |
| S16 developer opens `/admin/central` | No usable owner controls | Heading and "Not linked" only; 0 inputs | PASS | n/a |
| S22 developer opens Apps | Only their app | Only `appa` | PASS | n/a |
| S23 developer opens another person's app | Not-found state | "App not found. It does not exist, or you do not have access to it." | PASS | n/a |
| N1 owner creates an app, looks at it | Owner can manage it | No read-only banner; "Deploying…" button present | PASS (fixed) | public-N1-owner-new-app.png |
| F6 owner opens Teams with a 200,000-character name | A usable page | Page 2,175,090 px wide | **FAIL** (Low) | public-F6-long-team-name.png |

**Not re-run through the public address:** S3 to S5, S7 to S9, S11, S14, S15, S17 to S21, S24 to S31. They passed in the earlier full local run (before the latest fixes), and the code behind them has not changed apart from the fixes above. Treat them as passed earlier, not re-confirmed on the final build.

## Not covered (INCONCLUSIVE, with reasons)
- 28 routes: auth and authorization are proven; the input depth was not run because they start tunnels or Docker, call outside services, or would delete my test users (`/tunnel*`, `/settings/cloudflare*`, `/central/*`, `/github/device/*`, `/auth/github/*`, quarantine and chaos routes, `/keys/rotate*`, `PATCH`/`DELETE /members/:id`, `POST /auth/logout`), or need a connected GitHub or central account (7 success paths).
- Docker, nginx, the real Cloudflare account features (named tunnels) and the real pipeline scripts were never exercised.
- The 40-second reachability wait was tested only on the success path; its "never became reachable" branch is covered by unit tests, not by a live run.

## Per-endpoint verdicts

Columns: **Declared** is the policy-table entry; **Auth** is the response with no credentials; **AuthZ** is what was checked for roles and apps; **Input** is the injection and validation work.

| # | Method | Path | Handler | Declared | Auth | AuthZ | Input | Verdict | Note |
|---|---|---|---|---|---|---|---|---|---|
| 1 | POST | `/webhook` | src/routes/webhook.js:21 | public | public by design | n/a | see note | **VERIFIED** | HMAC-SHA256 on raw body: 6 bad-signature/format cases rejected, 413 over 1MB, nothing created by rejected calls |
| 2 | GET | `/health` | src/routes/health.js:6 | public | public by design | n/a | see note | **VERIFIED** | minimal; exposes `environment` and `version` (see F4, Info); also answers over the public subdomain |
| 3 | GET | `/auth/signup-status` | src/routes/auth.js:14 | public | public by design | n/a | see note | **VERIFIED** | fresh instance is claimable by the first visitor (by design, F8) |
| 4 | POST | `/auth/register` | src/routes/auth.js:18 | public | public by design | n/a | see note | **VERIFIED** | no invite -> 403; invite role honoured, extra `role:owner` ignored, consumed invite refused |
| 5 | POST | `/auth/login` | src/routes/auth.js:80 | public | public by design | n/a | see note | **VERIFIED** | identical error for unknown user vs bad password; 429 after the shared 60/min (F5, Info) |
| 6 | POST | `/auth/refresh` | src/routes/auth.js:123 | public | public by design | n/a | see note | **VERIFIED** | revoked after logout, access token as cookie refused, cookie HttpOnly+SameSite=Strict |
| 7 | POST | `/auth/logout` | src/routes/auth.js:161 | public | public by design | n/a | see note | **VERIFIED** | public by design; revokes the refresh token |
| 8 | GET | `/orgs/me` | src/routes/members.js:33 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 9 | PATCH | `/orgs/me` | src/routes/members.js:37 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 10 | GET | `/members` | src/routes/members.js:62 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 11 | PATCH | `/members/:id` | src/routes/members.js:67 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 12 | DELETE | `/members/:id` | src/routes/members.js:84 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 13 | GET | `/invites` | src/routes/members.js:115 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 14 | POST | `/invites` | src/routes/members.js:119 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 15 | DELETE | `/invites/:id` | src/routes/members.js:135 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 16 | GET | `/invites/:token` | src/routes/members.js:143 | public | public by design | n/a | see note | **VERIFIED** | unknown and consumed tokens -> 404 |
| 17 | GET | `/apps/:repoName/access` | src/routes/members.js:151 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 18 | PUT | `/apps/:repoName/access` | src/routes/members.js:165 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 19 | GET | `/apps/:repoName/strategy` | src/routes/canary.js:39 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 20 | PUT | `/apps/:repoName/strategy` | src/routes/canary.js:43 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 21 | GET | `/apps/:repoName/canary` | src/routes/canary.js:51 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 22 | POST | `/apps/:repoName/canary/promote` | src/routes/canary.js:55 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 23 | POST | `/apps/:repoName/canary/abort` | src/routes/canary.js:59 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 24 | POST | `/apps/:repoName/canary/begin` | src/routes/canary.js:65 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 25 | POST | `/apps/:repoName/bluegreen/switch` | src/routes/canary.js:70 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 26 | GET | `/auth/github` | src/routes/github.js:39 | public | public by design | n/a | see note | **INCONCLUSIVE** | GitHub OAuth not configured here (501); redirect/state flow not exercised end to end |
| 27 | GET | `/auth/github/callback` | src/routes/github.js:54 | public | public by design | n/a | see note | **INCONCLUSIVE** | state mismatch rejected; success path needs a real GitHub app |
| 28 | GET | `/github/status` | src/routes/github.js:80 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 29 | POST | `/github/device/start` | src/routes/github.js:104 | auth | 401 with no credentials | not scoping-tested | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 30 | POST | `/github/device/poll` | src/routes/github.js:122 | auth | 401 with no credentials | not scoping-tested | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 31 | GET | `/github/repos` | src/routes/github.js:150 | auth | 401 with no credentials | not scoping-tested | fuzzed: types, injection, size, JSON, params | **INCONCLUSIVE** | needs a connected GitHub/central account to exercise |
| 32 | POST | `/apps/:repoName/webhook` | src/routes/github.js:183 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 33 | POST | `/apps/import` | src/routes/github.js:209 | perm app.create | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 34 | POST | `/auth/github/disconnect` | src/routes/github.js:292 | auth | 401 with no credentials | not scoping-tested | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 35 | GET | `/deployments/:deploymentId` | src/routes/deployments.js:14 | perm app.view @fn | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 36 | GET | `/deployments` | src/routes/deployments.js:26 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 37 | PATCH | `/deployments/:deploymentId/state` | src/routes/deployments.js:34 | perm app.admin @fn | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 38 | GET | `/deployments/:deploymentId/logs` | src/routes/deployments.js:63 | perm app.view @fn | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 39 | GET | `/apps` | src/routes/apps.js:34 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 40 | GET | `/apps/:repoName` | src/routes/apps.js:46 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 41 | POST | `/apps/:repoName/config` | src/routes/apps.js:60 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 42 | PATCH | `/apps/:repoName` | src/routes/apps.js:115 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 43 | PATCH | `/apps/:repoName/domain` | src/routes/apps.js:144 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 44 | PUT | `/apps/:repoName/previews/:branch` | src/routes/apps.js:181 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 45 | DELETE | `/apps/:repoName/previews/:branch` | src/routes/apps.js:215 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 46 | GET | `/apps/:repoName/custom-domains` | src/routes/apps.js:239 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 47 | POST | `/apps/:repoName/custom-domains/:domain` | src/routes/apps.js:254 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 48 | POST | `/apps/:repoName/custom-domains/:domain/verify` | src/routes/apps.js:273 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 49 | DELETE | `/apps/:repoName/custom-domains/:domain` | src/routes/apps.js:286 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 50 | GET | `/apps/:repoName/db-check` | src/routes/apps.js:303 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 51 | POST | `/apps/:repoName/deploy` | src/routes/apps.js:312 | perm app.deploy @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 52 | GET | `/apps/:repoName/deployments` | src/routes/apps.js:399 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 53 | POST | `/apps/:repoName/deployments/:deploymentId/rollback` | src/routes/apps.js:419 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 54 | POST | `/apps/:repoName/rollback` | src/routes/apps.js:464 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 55 | GET | `/apps/:repoName/versions` | src/routes/versions.js:69 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 56 | POST | `/apps/:repoName/deployments/:deploymentId/rollback-token` | src/routes/versions.js:83 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 57 | GET | `/rollback-links/:token` | src/routes/versions.js:97 | public | public by design | n/a | see note | **INCONCLUSIVE** | invalid token -> 404; a valid signed link needs a SUCCESS deployment (pipeline is stubbed) |
| 58 | POST | `/rollback-links/:token` | src/routes/versions.js:116 | public | public by design | n/a | see note | **INCONCLUSIVE** | invalid token -> 404; a valid signed link needs a SUCCESS deployment (pipeline is stubbed) |
| 59 | GET | `/apps/:repoName/preflight/:deploymentId` | src/routes/versions.js:138 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 60 | POST | `/apps/:repoName/preflight` | src/routes/versions.js:152 | perm app.deploy @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 61 | POST | `/apps/:repoName/quarantine` | src/routes/quarantine.js:38 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 62 | POST | `/apps/:repoName/quarantine/release` | src/routes/quarantine.js:54 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 63 | GET | `/apps/:repoName/quarantine` | src/routes/quarantine.js:64 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 64 | GET | `/apps/:repoName/quarantine/evidence` | src/routes/quarantine.js:73 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 65 | POST | `/apps/:repoName/chaos` | src/routes/chaos.js:28 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 66 | GET | `/apps/:repoName/chaos/:drillId` | src/routes/chaos.js:48 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 67 | GET | `/apps/:repoName/logs` | src/routes/flightRecorder.js:51 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 68 | GET | `/apps/:repoName/logs/stream` | src/routes/flightRecorder.js:64 | {"perm":"app.view","app":"repoName","sse":true} | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** | SSE: stays open by design; query-string token allowed only here (F7, Info) |
| 69 | GET | `/apps/:repoName/autopsies` | src/routes/flightRecorder.js:72 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 70 | GET | `/autopsies/:id` | src/routes/flightRecorder.js:84 | perm app.view @fn | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 71 | POST | `/autopsies/:id/explain` | src/routes/flightRecorder.js:95 | perm app.deploy @fn | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 72 | POST | `/apps/:repoName/crashes` | src/routes/flightRecorder.js:109 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 73 | GET | `/apps/:repoName/alerts` | src/routes/alerts.js:35 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 74 | PUT | `/apps/:repoName/alerts` | src/routes/alerts.js:40 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 75 | POST | `/apps/:repoName/alerts/test` | src/routes/alerts.js:49 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 76 | GET | `/status/:repoName` | src/routes/alerts.js:58 | public | public by design | n/a | see note | **VERIFIED** | opt-in only (404 otherwise); exposes status, uptime, coarse deploy states; traversal -> 404 |
| 77 | POST | `/projects` | src/routes/projects.js:16 | perm app.create | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 78 | GET | `/projects` | src/routes/projects.js:35 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 79 | GET | `/projects/:id` | src/routes/projects.js:52 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 80 | PATCH | `/projects/:id` | src/routes/projects.js:65 | perm app.create | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 81 | DELETE | `/projects/:id` | src/routes/projects.js:84 | perm app.create | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 82 | POST | `/apps/:repoName/env` | src/routes/env.js:21 | perm app.env.write @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 83 | GET | `/apps/:repoName/env` | src/routes/env.js:58 | perm app.env.read @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 84 | DELETE | `/apps/:repoName/env/:key` | src/routes/env.js:81 | perm app.env.write @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 85 | GET | `/apps/:repoName/env/export` | src/routes/env.js:134 | perm app.env.read @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 86 | DELETE | `/apps/:repoName` | src/routes/env.js:146 | perm app.admin @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 87 | GET | `/deployments/:id/logs/stream` | src/routes/deploymentStream.js:68 | {"perm":"app.view","app":"fn","sse":true} | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** | SSE: stays open by design; query-string token allowed only here (F7, Info) |
| 88 | GET | `/apps/:repoName/domains` | src/routes/domains.js:30 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 89 | POST | `/apps/:repoName/domains` | src/routes/domains.js:35 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 90 | POST | `/apps/:repoName/domains/:id/verify` | src/routes/domains.js:44 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 91 | DELETE | `/apps/:repoName/domains/:id` | src/routes/domains.js:53 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 92 | GET | `/metrics` | src/routes/monitoring.js:8 | public | public by design | n/a | see note | **NOT VERIFIED** | F4: unauthenticated host CPU/memory/disk/load and app/deploy counts; proven from the internet through the public subdomain |
| 93 | GET | `/monitoring/health` | src/routes/monitoring.js:14 | auth | 401 with no credentials | not scoping-tested | fuzzed: types, injection, size, JSON, params | **NOT VERIFIED** | F4: host-wide metrics and total app count visible to any signed-in user |
| 94 | GET | `/monitoring/containers` | src/routes/monitoring.js:46 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 95 | POST | `/teams` | src/routes/teams.js:18 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **NOT VERIFIED** | F5: a number is accepted as the name and stored as "12345.0"; F6: a 200,000-character name is accepted and breaks the page layout |
| 96 | GET | `/teams` | src/routes/teams.js:40 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 97 | GET | `/teams/:id` | src/routes/teams.js:58 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 98 | PATCH | `/teams/:id` | src/routes/teams.js:88 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **NOT VERIFIED** | F5: a number is accepted as the name and stored as "12345.0"; F6: a 200,000-character name is accepted and breaks the page layout |
| 99 | DELETE | `/teams/:id` | src/routes/teams.js:109 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 100 | POST | `/teams/:id/members` | src/routes/teams.js:122 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 101 | DELETE | `/teams/:id/members/:userId` | src/routes/teams.js:145 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 102 | POST | `/teams/:id/projects` | src/routes/teams.js:156 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 103 | DELETE | `/teams/:id/projects/:projectId` | src/routes/teams.js:173 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 104 | GET | `/audit-log` | src/routes/auditLog.js:9 | perm trail.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 105 | GET | `/audit-log/stats` | src/routes/auditLog.js:25 | perm trail.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 106 | GET | `/audit-log/verify` | src/routes/auditLog.js:36 | perm trail.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 107 | GET | `/trail` | src/routes/trail.js:15 | perm trail.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 108 | GET | `/trail/export` | src/routes/trail.js:23 | perm trail.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 109 | GET | `/keys` | src/routes/keys.js:12 | perm keys.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 110 | POST | `/keys/rotate` | src/routes/keys.js:20 | perm keys.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 111 | GET | `/apps/:repoName/tunnel` | src/routes/tunnel.js:13 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 112 | POST | `/apps/:repoName/tunnel` | src/routes/tunnel.js:19 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 113 | GET | `/apps/:repoName/protection` | src/routes/team.js:31 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 114 | PUT | `/apps/:repoName/protection` | src/routes/team.js:42 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 115 | GET | `/apps/:repoName/sources` | src/routes/team.js:53 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 116 | POST | `/apps/:repoName/sources` | src/routes/team.js:58 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 117 | DELETE | `/apps/:repoName/sources/:id` | src/routes/team.js:82 | perm app.manage @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | nonexistent target + code read | **VERIFIED** |  |
| 118 | GET | `/apps/:repoName/requests` | src/routes/team.js:96 | perm app.view @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 119 | POST | `/apps/:repoName/deployments/:deploymentId/approve` | src/routes/team.js:122 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 120 | POST | `/apps/:repoName/deployments/:deploymentId/reject` | src/routes/team.js:123 | perm app.deploy.production @repoName | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 121 | GET | `/settings/domain` | src/routes/settings.js:36 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 122 | PUT | `/settings/domain` | src/routes/settings.js:38 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 123 | PUT | `/settings/github` | src/routes/settings.js:54 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 124 | POST | `/settings/cloudflare` | src/routes/settings.js:67 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 125 | POST | `/settings/cloudflare/sync` | src/routes/settings.js:77 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 126 | DELETE | `/settings/cloudflare` | src/routes/settings.js:84 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 127 | GET | `/central/public` | src/routes/central.js:28 | public | public by design | n/a | see note | **VERIFIED** | only `{linked: bool}` |
| 128 | GET | `/central/status` | src/routes/central.js:30 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 129 | POST | `/central/link/start` | src/routes/central.js:34 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 130 | POST | `/central/link/poll` | src/routes/central.js:43 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 131 | DELETE | `/central` | src/routes/central.js:51 | perm settings.manage | 401 with no credentials | matrix: denied for every role/app without the permission | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 132 | POST | `/central/connect` | src/routes/central.js:59 | auth | 401 with no credentials | not scoping-tested | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 133 | DELETE | `/central/connect` | src/routes/central.js:66 | auth | 401 with no credentials | not scoping-tested | NOT fuzzed (outbound/process/destructive) | **INCONCLUSIVE** | auth and authz proven; input/injection depth not run (spawns tunnels/docker, calls external services, or deletes my test users). Code read: validated names, fixed SQL columns |
| 134 | GET | `/central/start` | src/routes/central.js:74 | public | public by design | n/a | see note | **INCONCLUSIVE** | unlinked behaviour only (redirect to /login with a message) |
| 135 | GET | `/central/callback` | src/routes/central.js:82 | public | public by design | n/a | see note | **INCONCLUSIVE** | unlinked behaviour only; signed-token/state path not exercised |
| 136 | GET | `/nodelogs` | src/routes/nodeLogs.js:15 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 137 | GET | `/nodelogs/summary` | src/routes/nodeLogs.js:19 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 138 | GET | `/nodelogs/download` | src/routes/nodeLogs.js:23 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 139 | POST | `/nodelogs/collect` | src/routes/nodeLogs.js:32 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 140 | POST | `/audit-scan` | src/routes/auditScan.js:13 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** | owner-only; result includes server file paths (acceptable for owner) |
| 141 | GET | `/audit-scan/latest` | src/routes/auditScan.js:16 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** | owner-only; result includes server file paths (acceptable for owner) |
| 142 | GET | `/audit-scan/history` | src/routes/auditScan.js:19 | perm node.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 143 | GET | `/overview` | src/routes/overview.js:12 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 144 | GET | `/overview/admin` | src/routes/overview.js:15 | perm trail.view | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 145 | GET | `/users` | src/routes/users.js:10 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 146 | PATCH | `/users/:id` | src/routes/users.js:20 | perm members.manage | 401 with no credentials | matrix: denied for every role/app without the permission | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 147 | GET | `/users/me` | src/routes/users.js:45 | auth | 401 with no credentials | data-scoping tested (re-checked after the F1 fix) | fuzzed: types, injection, size, JSON, params | **VERIFIED** |  |
| 148 | GET | `/api-docs` | src/routes/apiDocs.js:90 | public | public by design | n/a | see note | **VERIFIED** | static route list; no secrets (47 documented, 100 routes undocumented) |
| 149 | GET | `/favicon.ico` | src/app.js:103 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 150 | GET | `/tailwind.css` | src/app.js:104 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 151 | GET | `/dashboard` | src/app.js:107 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 152 | GET | `/dashboard/activity` | src/app.js:108 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 153 | GET | `/dashboard/projects` | src/app.js:109 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 154 | GET | `/dashboard/projects/:id` | src/app.js:110 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 155 | GET | `/dashboard/apps` | src/app.js:111 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 156 | GET | `/dashboard/apps/:name` | src/app.js:112 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 157 | GET | `/dashboard/apps/:name/deployments/:id` | src/app.js:113 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 158 | GET | `/dashboard/create` | src/app.js:114 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 159 | GET | `/dashboard/import` | src/app.js:115 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 160 | GET | `/dashboard/settings` | src/app.js:116 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 161 | GET | `/dashboard/teams` | src/app.js:117 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 162 | GET | `/dashboard/monitoring` | src/app.js:118 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 163 | GET | `/dashboard/apps/:name/autopsy` | src/app.js:120 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 164 | GET | `/rollback/:token` | src/app.js:123 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 165 | GET | `/status/:repoName` | src/routes/alerts.js:58 | public | public by design | n/a | see note | **VERIFIED** | opt-in only (404 otherwise); exposes status, uptime, coarse deploy states; traversal -> 404 |
| 166 | GET | `/admin` | src/app.js:128 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 167 | GET | `/admin/users` | src/app.js:129 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 168 | GET | `/admin/members` | src/app.js:130 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 169 | GET | `/invite/:token` | src/app.js:132 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 170 | GET | `/admin/security` | src/app.js:133 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 171 | GET | `/admin/audit` | src/app.js:134 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 172 | GET | `/admin/trail` | src/app.js:135 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 173 | GET | `/admin/keys` | src/app.js:136 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 174 | GET | `/admin/central` | src/app.js:137 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 175 | GET | `/admin/domain` | src/app.js:138 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 176 | GET | `/admin/nodelogs` | src/app.js:139 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 177 | GET | `/admin/audit-scan` | src/app.js:140 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 178 | GET | `/login` | src/app.js:143 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |
| 179 | GET | `/` | src/app.js:146 | NO POLICY ENTRY | n/a (static shell) | n/a | path traversal 404 | **VERIFIED** | HTML shell, no data; its API calls are checked on their own rows |

## Verification

- Target, ownership and environment: stated at the top.
- Inventory counts: code 179 (149 API + 30 pages); documented 47; runtime-only 0; undocumented 101.
- One row per endpoint: 179 rows, 179 verdicts.
- Saved evidence (session scratchpad, `…/scratchpad/audit2/`): `inventory.json`, `noauth_results.json`, `authz_rows.json`, `fuzz_results.json`, `idor_log.txt`, `auth_checks_log.txt`, `targeted_log.txt`, `public_audit_log.txt`, and the scripts that produced them. Browser screenshots: `docs/sde-test-evidence/public-*.png`.
- Read-only check: no tracked source file was modified by this audit (the new files are this report and the screenshots).

## Update: F5 and F6 fixed

Team and project names must now be text of 1 to 100 characters (trimmed), and descriptions text of up to 500; anything else is a 400 with a plain message. The same helper (`cleanName`, `cleanDescription` in `src/middleware/validateInput.js`) is used by team create and rename and project create and rename, and the New team form now stops typing at 100 characters. Tests: `test/unit/name_validation.test.js` (10 tests, failing before the change). F4 (public `/metrics`) is still open.

> **Note on screenshots:** the evidence PNGs named in this report (about 10 MB, 38 files) are kept outside the repository so they do not bloat git history. They can be regenerated by re-running the scenarios, or supplied on request.

# Bug audit: what went wrong, what was fixed, what is left

> **Status (end of day):** items A to F below are fixed on this branch. The later audits (`SECURITY_AUDIT_FULL_2026-12-09.md`) re-verified them.

Source: a list of suspected bugs from a code read by a third party. Every claim was checked against the code (and,
where it could be run, against a running app) before anything was changed. Regression tests: `test/unit/legacy_bugfix.test.js`.

## Verdicts

### Confirmed and fixed

| # | Defect | Evidence | Fix |
|---|---|---|---|
| A | Every non-stream request was killed after a hard 10s (`middleware/timeout.js`). Cloudflare calls alone are allowed 20s. | A real request that would finish at 10.5s got `503 Request timeout` at 10.0s. | Default 60s, `REQUEST_TIMEOUT_MS` to change it. |
| B | A GitHub redelivery or retry of the same push started a second pipeline. The deployment id comes from `pushed_at`, so both runs shared one record and overwrote each other. | No dedupe anywhere in `routes/webhook.js`. | While the same commit is still deploying on that branch, the webhook answers `{duplicate: true, deployment_id}` and starts nothing. After the deployment finishes or fails, a redelivery deploys again, because that is how people retry. |
| C | `/admin/central` returned 404. The nav item (`AppShell.js`) and the OAuth callback (`routes/central.js:88`, redirect after connecting) both go there. | Route table in `app.js`; `frontend/out/admin/central.html` exists. | Route added. |
| D | `GET /apps/:name` answered `200 null` for an app that passes the access check but has no config. (The list said "500"; there is a null guard, so it was a wrong answer rather than a crash.) | Code. | `404 App not found`. Both frontend callers already handle a rejected request. |
| E | Startup/5-minute cleanup only failed `PENDING`/`STARTED`. A crash during `CLONED`, `BUILT`, `VERIFYING` or `ROLLBACK_STARTED` left the deployment "in progress" forever. | `server.js` cleanup loop. | `deploymentService.failStale()`: any running stage idle for 15 minutes (measured from `updated_at`, not `created_at`) is failed. `CANARY` and `AWAITING_APPROVAL` wait on purpose and are left alone. |
| F | `listAll()` threw on one corrupt file, which also broke the sweep above. Writes were plain `writeFileSync`, so a reader could see half a record. | Code. | Corrupt files are skipped. Writes go to a temp file and are renamed into place. |

### Not confirmed (no change made)

| Claim | Why it does not hold |
|---|---|
| Auth secrets are captured before `config` applies the persisted ones. | Tested in the real `server.js` order and in the reverse order: tokens verify with the persisted secret both ways. `authService` loads `db`, which loads `config` first. The ordering is fragile (it works by a chain of requires), so a one-line `require('../config')` at the top of `authService.js` is a cheap hardening if you want it. |
| Rollback uses the production env for preview and fork deploys. | `pipeline.sh` never calls `rollback.sh` for a preview (`IS_PREVIEW` exits first), and `rollback.sh` only restores the production container, whose env file is `.env.deployment`. |
| The frontend calls `/settings`, `/monitoring`, `/monitoring/alerts*` and `DELETE /users/:id`, so UI actions break. | The methods exist in `frontend/lib/api.js` but no page calls them. They are dead client code, not broken buttons. Remove them, or build the endpoints if a page is planned. |
| "Any authenticated user can reach any app." | The list already corrected this: access is deny-by-default through the policy and `accessService`. |

### Real, deliberately not changed here

| Item | Why it was left | Suggested next step |
|---|---|---|
| Repo and deployment names reject `.` | An app name becomes a subdomain label (`<app>.<base domain>`), so a dot would create a nested subdomain. This needs a naming rule (for example mapping `.` to `-` in the domain only), not a regex change. | Decide the rule, then change `validateRepoName` and the domain builder together. |
| `PATCH /deployments/:id/state` requires `SENTINEL_API_KEY` although the policy says app-admins may call it | Product decision: which of the two is right. | Pick one and make the other match. |
| Rollback-by-id does not call `validateDeploymentId` | An unknown id already gets a clean 404, and path params cannot hold `/`. Low risk. | One line in `routes/apps.js`. |
| `deployments` table in SQLite is unused; JSON files are the real store | Needs a migration decision. | Pick one store. |
| No cross-process locking | Node is single-threaded and these writes are synchronous, so one server process cannot interleave them. Several server processes sharing one data folder is not supported. | Document it, or move to the DB. |
| `/health` and `/metrics` public; in-memory rate limits; no request id; audit log falls back to a plain insert when the chain errors; refresh tokens stored in plain text | Hardening backlog, not defects in the current single-node design. | Hash refresh tokens first (cheap, high value). |
| Quarantine does not re-apply containment after a restart or a Docker daemon restart | Needs Docker to test properly. | Re-pause quarantined containers on boot. |
| `safeRollout.js` stubs, chaos timers lost on restart, two domain API shapes, stale "may be a stub" comment in `flightRecorder.js:345` | Design clean-up. | Remove or implement. |

## What went wrong, in one place

1. **Global defaults were set once and never revisited.** The 10s timeout was reasonable for the first handful of routes and wrong once routes started calling Cloudflare and GitHub.
2. **The webhook was treated as exactly-once.** GitHub delivers at least once. Anything that starts work from a webhook needs an idempotency rule.
3. **The route table and the navigation drifted apart.** Nothing checks that every link and redirect the UI produces is a route the server serves. `/admin/central` shipped broken because of that.
4. **The deployment state machine has no guaranteed end.** A state is only left when the process that set it reports back. If that process dies, nothing else moves it. Cleanup covered two states out of eight.
5. **The file store grew without guard rails.** No atomic writes, no tolerance for a bad file, and one bad file could break unrelated features.
6. **The audit list itself mixed real bugs with misreads.** Two headline items (secret load order, rollback env) came from reading one file without following the require chain or the script that calls it. Verify before fixing.

## How this was checked, and what was not

- Run: `node test/unit/legacy_bugfix.test.js` (11 tests, failing before the fixes, passing after), the timeout reproduced against the real middleware, and the full `test/run-unit.sh` suite.
- Not run: the Docker pipeline end to end, and the dashboard in a browser. `/admin/central` was checked as an HTTP route only.

## Cheap guards worth adding next

- A test that every `href` in `frontend/components/shell/AppShell.js` and every `res.redirect` in `src/routes` resolves to a served route.
- A test that every `api.js` method has a matching backend route (or is removed).

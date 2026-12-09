# SDE test run: the dashboard, used like a person (2026-12-09)

> **Status (end of day):** N1 and the smaller UI issues below are **fixed** and re-checked in `SECURITY_AUDIT_FULL_2026-12-09.md`. S1 (the 401 from the silent session check) is by design and remains.

**Target:** `http://127.0.0.1:3917`, a fresh throwaway local instance (temp data folder, generated secrets, stubbed pipeline scripts, no `.env`). Local only, test accounts only (`uiowner`, `uidevA`, `uidevB`, `uivic`, all `@example.test`), no production data.
**Branch under test:** `fix/legacy-bugfix-audit`, with the frontend as built in `frontend/out/`.
**How:** a real Chromium (devtools browser), one isolated session per person. Every action was a real click, keypress or typed text. Scripts were used only to *read* the page (text, console, layout, focus order). Seeding the UI has no screen for (adding team members, a second developer's app, the viewer/second-developer accounts) was done through the API, as setup only.
**Expected behaviour:** written and confirmed by the repo owner before the run (31 scenarios). One extra scenario (N1) was added during the run.

## Result

| | Count |
|---|---|
| PASS | 30 |
| FAIL | 2 (S1, N1), each re-run from a clean state and reproduced |
| INCONCLUSIVE | 0 |

Screenshots: `docs/sde-test-evidence/` (one or more PNG per scenario, named by id).

| ID | Scenario | Expected | Actual | Verdict | Evidence |
|---|---|---|---|---|---|
| S1 | Open `/login` on a fresh instance | Sign in tab active, Create account available, no console errors | Page correct, sign-up open. Console: `POST /auth/refresh` 401 on every signed-out load (reproduced), and `/favicon.ico` 404 on the first load | **FAIL** (Low) | S01-login.png |
| S2 | Sign in with empty fields | "Please fill in all fields.", no request | Exactly that; no `/auth/login` request | PASS | S02-empty-signin.png |
| S3 | Create first account | Signed in, `/dashboard`, role Owner | Landed on `/sentinel/dashboard`, "Owner", full Admin section | PASS | S03-owner-dashboard.png |
| S4 | Mismatched confirm password | "Passwords do not match." | Exactly that | PASS | S04-password-mismatch.png |
| S5 | 7-character password | Clear, specific length message | "Password must be at least 8 characters" (form hint says 6, see Observations) | PASS | S05-short-password.png |
| S6 | Wrong then right password | "Invalid credentials." then dashboard | As expected | PASS | S06-wrong-password.png |
| S7 | Create account after an owner exists | "Sign-up is by invitation…" | Exact text | PASS | S07-signup-closed.png |
| S8 | Owner invites a developer; they join | Account created as Developer | Created as Developer, dashboard, no Admin section | PASS | S08a/b/c |
| S9 | Reuse the invite link | Clear invalid/used state, no form | "This invite is invalid, already used or has expired…" | PASS | S09-used-invite.png |
| S10 | Developer: sidebar and `/admin/members` | No admin items; no owner data | No Admin section; "Only owners can manage members" | PASS | S10-developer-admin-members.png |
| S11 | Owner opens Teams (two teams) | Both with member counts | team-a (1), team-b (1) | PASS | S11-owner-teams.png |
| S12 | Viewer in no team opens Teams | "No teams yet" | "No teams yet", no owner teams | PASS | S12-viewer-teams.png |
| S13 | Developer in team A only | Only team A | Only team-a | PASS | S13-developer-teams.png |
| S14 | Non-owner clicks New team | Clear permission message, nothing created | Toast "Your role (developer) cannot do this"; owner's list unchanged | PASS (see Observations) | S14-developer-new-team-refused.png |
| S15 | Owner opens `/admin/central` (nav, typed URL, refresh) | Page loads each time | Loads all three ways; console only an a11y hint | PASS | S15a/b |
| S16 | Developer opens `/admin/central` | No usable owner controls | Heading and "Not linked" only; no field, no Link button | PASS (see Observations) | S16-developer-central.png |
| S17 | Owner creates a duplicate team name | Friendly "already exists" | "Team already exists", no duplicate | PASS | S17-duplicate-team.png |
| S18 | Owner, no apps: dashboard | Helpful empty state, no console errors | "No apps yet" + "Import from GitHub"; clean console on reload | PASS | S03-owner-dashboard.png |
| S19 | Import form: empty, then bad URL | A message each time | "Give the app a name." / "repo_url must be a link like https://github.com/owner/repo" | PASS | S19-bad-repo-url.png |
| S20 | Import a valid app | Appears with a status; page opens | `uiapp` created, page opens, "deploying" (but see N1) | PASS | S20-imported-app.png |
| S21 | Import the same app again | "App already registered" | Exact text | PASS | none (text checked) |
| S22 | Developer A and viewer open Apps | A sees only `appa`; viewer none | A: `appa` only; viewer: "0 apps" | PASS | S22-*.png |
| S23 | Open `/dashboard/apps/ghost` | Clear not-found state | "App not found. It does not exist, or you do not have access to it." | PASS | S23-missing-app.png |
| S24 | Settings page per role | Loads, no console errors | Role-specific text; no console errors (owner, viewer) | PASS | S24-viewer-settings.png |
| S25 | Double-click Sign in | One request | One `POST /auth/login` (reqid 188) | PASS | network list |
| S26 | Refresh while signed in | Still signed in, renders | Signed in, 3 apps, no console errors | PASS | n/a |
| S27 | Sign out, then Back | Login or signed-out view, no private data | Ends on the login screen, no data | PASS | S27-back-after-logout.png |
| S28 | Keyboard only on login | Logical order, visible focus, Enter submits | Logo, Back, Sign in, Create account, username, password, each with a focus ring; Enter signed in | PASS | S28-keyboard-signin.png |
| S29 | 375 px screen | Usable, no horizontal scroll, nav reachable | No overflow; sidebar opens by tap, Apps/Teams/Settings visible | PASS | S29-*.png |
| S30 | Slow network (Slow 3G) | "Signing in…" and disabled | Button "Signing in… [disabled]" | PASS | S30-slow-network-signing-in.png |
| S31 | `/dashboard` while signed out | Redirect to login | Lands on `/sentinel/login` | PASS | n/a |
| N1 (added) | Owner creates an app, then looks at it | Owner can manage it | **Read-only page**: banner "You can look at this app but not change it.", Deploy strategy radio buttons disabled, Settings menu cut down (no Environment, Forks, Danger zone), until a refresh | **FAIL** (Medium) | N1-owner-readonly-after-create.png |

## Failures, with repro

### N1 (Medium, reproduced 2 of 2): the owner's page for a new app is read-only until refresh

1. Sign in as the owner (`uiowner`).
2. Go to **Apps → Manual setup** (`/dashboard/create`).
3. App name `uiapptwo`, URL `https://github.com/ui-org/uiapptwo`, click **Create and deploy**.
4. The app page opens. **Observe:** the banner "You can look at this app but not change it.", the Settings tab shows "You can see the strategy but not change it." with disabled radio buttons and no Environment, Forks or Danger zone sections.
5. Refresh the page. **Observe:** the full owner controls appear.

Likely cause (not confirmed in code): the page uses a permissions list loaded before the app existed, and it isn't refreshed after the import. The server accepts the owner's actions; only the screen is wrong.

### S1 (Low, reproduced): console error on every signed-out page load

1. Open `/sentinel/login` in a clean browser session.
2. Open the console. **Observe:** `Failed to load resource: 401` from `POST /auth/refresh` (the silent "am I signed in?" check). On the very first load of a new browser, `GET /favicon.ico` also returns 404 (no favicon is served).

## Observations (not failures against the written expectations)

- Activity feed labels show raw route text with a mangled first letter: `pOST /auth/login`, `pOST /auth/register` (and `denied`/`failed` beside them).
- The Create account form says "At least 6 characters" and checks 6 in the browser, but the server needs 8. Users hit the server message after submitting.
- "New team" is offered to developers and viewers (and twice to a viewer in the empty state), then refused with a toast.
- With sign-up closed, the Create account form is still shown; you are told only after filling it in.
- The import message shows the internal field name `repo_url`.
- The Central account page has the tab title "Sentinel" and an empty breadcrumb, and a developer sees a half-empty page without an "owners only" message.
- Google Fonts are loaded from `fonts.googleapis.com` on the login page of a self-hosted tool.
- The "Import from GitHub" page leads to "Connect GitHub", whose route returns 501 when no GitHub OAuth app is configured. I did not click it.

## Not covered

- Pages not walked: Projects, Monitoring, the admin pages other than Members and Central account, deployments and logs views, rollback links, status pages in a browser.
- GitHub connect, central account linking and any real deployment (the pipeline is stubbed, so apps stay "pending/deploying").
- Real devices and other browsers; only a desktop Chromium and an emulated 375 px viewport.
- "Slow 3G" was emulated by the browser, not a real slow link.

## Verification

- Expected-behaviour table written and confirmed before the run: yes (31 rows, confirmed in chat).
- Every scenario has an observed result; screenshots are in `docs/sde-test-evidence/`.
- Each FAIL (S1, N1) was re-run from a clean state and reproduced.
- Read-only: no source file changed (the new files are this report and the evidence PNGs).

> **Note on screenshots:** the evidence PNGs named in this report (about 10 MB, 38 files) are kept outside the repository so they do not bloat git history. They can be regenerated by re-running the scenarios, or supplied on request.

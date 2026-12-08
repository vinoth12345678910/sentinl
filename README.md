# Sentinel

**Sentinel** is a small, self-hosted deployment platform for one server. Paste a GitHub link and it clones, builds the app in Docker, gives it a live URL, streams logs, watches it, and rolls it back when it breaks. It is built for students and small teams who want a platform's safety net without a per-seat bill or a Kubernetes cluster.

- **Small on purpose:** about 8,000 lines of Node.js and shell, 10 npm dependencies, and about 41 MB of memory when idle (measured on a Mac; Docker and your apps are the real cost).
- **No database server, no queue, no cluster.** State is one SQLite file plus plain JSON/text files. Express serves the API and the built dashboard.
- **Single server.** There is no multi-node mode and no autoscaling.

## What it does

```
GitHub push (main)
  → POST /webhook (HMAC-verified)
  → pipeline.sh:  clone → Pre-flight Guard → build → deploy → verify → monitor
                                                  └─ failed health check → rollback
```

| Feature | What it gives you |
|---|---|
| **GitHub webhook + import** | Push to `main` deploys. Import a repo from the dashboard. |
| **Docker pipeline** | Build limits (timeout, free-disk guard), non-root container, 512 MB / 1 CPU by default, all capabilities dropped. |
| **Health verification + auto-rollback** | 3 consecutive passes required; a failure rolls back to the previous image. |
| **Continuous monitor** | Health check every 60 s; auto-rollback after a configurable number of failures (default 5, capped at 3 rollbacks). |
| **Live logs** | Deployment logs and the running app's logs, streamed to the dashboard. Secrets are redacted. |
| **Flight Recorder** | On a crash: an autopsy with the reason, exit code, out-of-memory flag, last logs, CPU/memory before the crash, and what changed since the last good commit. |
| **Failure Playbooks** | The autopsy turns into a "likely cause" and a fix button (port mismatch, missing variable, database unreachable, out of memory, …). |
| **Alerts** | Slack and Discord messages for crashes, rollbacks, failed deploys and quarantines, with an autopsy link and a signed 24-hour one-click rollback link. |
| **Canary deployment** | Per app, pick Standard or Canary. A canary starts the new version next to the running one, sends it 10% → 50% → 100% of the traffic through nginx, and aborts by itself (old version keeps serving) if the new version fails its health checks. Promotion replaces the running version with no downtime. |
| **Versions** | A list of previous versions and a one-click rollback to any of them whose image still exists. |
| **Roles, members and invites** | One organization with Owner, Developer and Viewer roles, invite links, per-app access, and one access table that every route must be listed in (unlisted routes are refused). Role changes and removals take effect at once. |
| **Public status page** | Optional, off by default: whether the app is up and a short incident list. No logs, variables or commits are ever shown. |

### Safety add-ons

The first three are on by default (set the variable yourself to opt out). A crash inside a check never fails your deploy; only a real finding does, in `block` mode.

| Switch | Add-on |
|---|---|
| `GUARD_MODE=block\|warn\|off` | **Pre-flight Guard:** leaked secrets and risky Dockerfile lines before the build. `block` (default) stops the deploy with `FAILED_AT_PREFLIGHT`; `warn` only logs findings. |
| `GUARD_CVE=1` | **CVE Gate:** known-vulnerable dependencies, checked against osv.dev (only package names and versions leave the server). |
| `GUARD_ENV_DRIFT=1` | **Env Drift:** warns about environment variables the code reads that are not set. |
| `SAFE_ROLLOUT=1` (default) | **Safe Rollout:** the new version starts on a spare port and replaces the live one only if it passes health checks. `SAFE_ROLLOUT=0` turns it off. |
| `CHAOS_DRILL=1` | **Chaos Drill:** kills the app on purpose and measures recovery. |
| Quarantine (always available) | Freezes a compromised app, cuts its network and saves evidence first. |
| `AUDIT_CHAIN=1` (default) | **Tamper-evident audit log:** a hash chain that detects edited or removed entries. The key is generated into `data/secrets.json`. |
| `AI_REVIEW=1`, `AI_ROOT_CAUSE=1` | **AI Review / root cause** with Claude. Your code or crash data leaves the server, so these are opt-in. Not yet run against the live Claude API. |

## Install

You need Docker and Node.js 18+ on the server (a laptop works for a trial).

```bash
npm install -g sentinel-cloud
sentinel up                   # builds the image the first time, starts Sentinel, asks you to create the Owner account
```

Open the address it prints. From there:

1. **Connect GitHub:** Settings, Connect GitHub (a short code; works behind a router). One-time: an owner saves the GitHub OAuth app's Client ID.
2. **Deploy:** pick a repository from the list, or `sentinel deploy https://github.com/you/repo`.
3. **Give it a domain:** Admin, Domain (or `sentinel domain cloudflare yourdomain.com`). Every app then gets `<app>.yourdomain.com` with HTTPS, and pushes deploy by themselves.
4. **Invite your team:** Admin, Members. Developers deploy previews from their branches or forks; an owner approves production.

Everything Sentinel keeps (database, keys, repositories, logs) is in one Docker volume, `sentinel-data`; `sentinel down` keeps it and `sentinel up` brings it all back. Secrets are generated on the first start. Prefer Compose? `docker compose up -d --build`. Sentinel starts and stops containers through the Docker socket of the machine it runs on, so install it on a server whose users you trust.

**Limits of the Docker install:** canary and blue-green deploys need nginx and its traffic split, so they need Sentinel running directly on the host (see Setup below); the Cloudflare tunnel, previews, rollbacks, alerts and everything else work in Docker.

## Solo or team

One install, two ways to work. Sentinel starts **solo**: every deploy goes straight through. Inviting a second person turns it into a **team** (Admin, Members shows and switches it).

| | Owner (founder, product manager) | Developer | Viewer |
|---|---|---|---|
| Deploy a **preview** from a branch | yes | yes, on apps they can reach, limited to the branches the owner allows (for example `dana/*`) | no |
| Deploy, roll back or promote **production** | yes | no: **asks for approval** | no |
| Environment variables | production, preview and shared | **preview only** | never sees values |
| Approve or reject production requests | yes | no | no |

- **Production branch:** `main` or `master` unless an app names its own. Every other branch is a preview with its own container and port; production is never touched by a preview.
- **Approval:** with "Require approval" on (the default in a team), a push to the production branch, or a developer's deploy of it, waits as **awaiting approval** until an owner approves it.
- **Forks:** a member connects their own fork (App, Settings, Forks) and adds a webhook in it. Each pushed branch becomes a preview named after them (`dana-feature`), built from the fork in its own folder with **only preview variables**. A push from a repository that is not connected is ignored.
- **Variables** carry a scope: `production`, `preview` or `all`. A fork build gets only `preview`. Existing variables keep the scope `all`.

## GitHub

1. **Once, an owner:** create an OAuth app on GitHub (Settings, Developer settings, OAuth Apps), tick **Enable Device Flow**, and paste its Client ID in Sentinel (Settings, GitHub, or `sentinel github client-id <id>`).
2. **Everyone:** Settings, **Connect GitHub** (or `sentinel github login`). GitHub shows a short code; type it at github.com/login/device. No public address and no callback are needed, so it works behind a router.
3. **Import** a repository from the list (your own, shared with you, and your organizations'; forks included) or paste a link. The app uses the repository's own default branch, keeps the variables you entered, and the **push webhook is registered for you** once GitHub can reach the server (a connected domain does that).
4. **Private repositories** are cloned with your GitHub account; the token reaches git through its environment only (never in a URL, a file or a log). A repository nobody can read fails with a clear reason: "connect GitHub with an account that can read it".

Sentinel builds from the repository's **Dockerfile**, so there are no separate build or start commands.

## Your own domain

Buy a domain, connect it once, and every app gets its own address: `my-app.mycompany.com`. Previews of other branches get `branch--my-app.mycompany.com`, and the dashboard is `sentinel.mycompany.com`.

**With Cloudflare (recommended).** Put the domain on Cloudflare (or buy it there), create an API token with *Account: Cloudflare Tunnel: Edit* and *Zone: DNS: Edit*, then either use **Admin, Domain** or:

```bash
sentinel domain cloudflare mycompany.com      # asks for the token
sentinel domain                               # shows the status
```

Sentinel creates one tunnel for the server and one wildcard DNS record, starts `cloudflared`, and keeps the routes up to date after every deploy. No ports to open and no certificates to issue (Cloudflare serves HTTPS). It never overwrites a DNS record it did not create. Needs `cloudflared` installed (already in the Docker image).

**With nginx.** Point `*.mycompany.com` at the server's IP, install nginx and certbot, and run `sentinel domain set mycompany.com`.

**Your own domain for one app** (`shop.example.com`): `sentinel domain add my-app shop.example.com` prints a TXT record that proves the domain is yours; publish it, run `sentinel domain verify my-app shop.example.com`, and point the domain at the tunnel. Nothing is routed before it is verified, and a domain belongs to one app only.

## Honest limits

- **One server only.** Rollback goes to retained images (the active and previous ones are always kept).
- **Safe Rollout is verify-then-replace,** not a zero-downtime traffic switch: there is a short replace window.
- **Canary needs nginx and a domain,** because it splits traffic with nginx weights. It judges the new version by **health probes** and whether it is still running, **not by real user requests** (nginx access logs are not analysed). Without nginx or a domain, deployments stay standard.
- **Access is per person, with three roles.** Owner, Developer and Viewer; "Admin" is folded into Owner for now, and there are no team-based grants yet. Invites are links you copy yourself (no email). Containers still share one server, so run Sentinel for a team that trusts its members, not for strangers' code.
- **The audit chain** cannot see deletion of the very newest rows unless you saved the latest hash elsewhere, and someone holding both the database and the key could rebuild it.
- **The status page has no uptime percentage:** Sentinel does not keep health-check history, so it reports incidents instead.
- **CVE Gate** finds known vulnerabilities only.

## Setup on the host (without Docker)

Use this for canary and blue-green deploys (they need nginx), or if you prefer PM2. Requirements: Node.js 18+, Docker, git, and a GitHub repository. PM2 is recommended in production.

```bash
npm install
chmod +x scripts/*.sh
cp .env.example .env        # then edit it
mkdir -p repos
npm run build:frontend      # builds the dashboard into frontend/out
npm run dev                 # or: npm run prod  (PM2)
```

Create the first Owner by setting `ADMIN_USERNAME` and `ADMIN_PASSWORD` in `.env` before the first start, or just open the login page and create the first account: the very first user becomes the Owner. After that, add people from **Admin → Members → Invite someone**.

Main settings (see `.env.example` for every switch):

| Variable | Default | Description |
|---|---|---|
| `PORT` | `3000` | Server port |
| `GITHUB_WEBHOOK_SECRET` | — (required) | Secret used to verify GitHub webhooks |
| `SENTINEL_API_KEY` | — (required) | Admin API key; also signs rollback links |
| `REPOS_BASE_PATH` | `./repos` | Where cloned repos and app state live (must exist) |
| `DATA_PATH` | `./data` | SQLite database folder |
| `BASE_URL` | `BACKEND_URL` | Public URL used in alert links. Include `/sentinel` if nginx serves the dashboard there |
| `ALERT_WEBHOOK_URL` | — | Legacy raw webhook for failed deploys (https). Per-app Slack/Discord is set in the dashboard |
| `ADMIN_USERNAME`, `ADMIN_PASSWORD` | — | Seeds the first Owner |
| `ORG_NAME` | `My Organization` | Name of the organization (can be renamed in Admin → Members) |
| `OPEN_SIGNUP` | off | `1` lets anyone sign up as a Viewer. Default: the first user is the Owner and everyone else needs an invite |

Behind nginx, the dashboard is served under `/sentinel` and nginx strips that prefix (see `nginx.conf`). In development (`NODE_ENV` not `production`) the server strips it itself.

## Using it

1. Open the dashboard, sign in, and import a GitHub repository.
2. Open the app. The tabs are: Overview, Deployments, **Versions**, **Live logs**, **Autopsies**, **Pre-flight**, **Alerts**, **Security** (quarantine and chaos drill), Environment, Domains and Settings.
3. In **Alerts**, paste a Slack or Discord webhook URL and press "Send test alert".
4. Admins: **Admin → Audit** shows the audit log and, with `AUDIT_CHAIN=1`, a "Log intact / Tampered" check.

### API (main routes)

All authenticated routes accept `Authorization: Bearer <token>` or `x-api-key`.

| Method | Path | Notes |
|---|---|---|
| `POST` | `/webhook` | GitHub webhook (HMAC) |
| `GET` | `/apps`, `/apps/:app` | App list and config |
| `GET` | `/apps/:app/versions` | Versions with `active`, `previous`, `image_available` |
| `POST` | `/apps/:app/deployments/:id/rollback` | Roll back to a version |
| `POST` | `/apps/:app/deployments/:id/rollback-token` | Signed 24 h rollback link |
| `GET`/`POST` | `/rollback-links/:token` | Public. `GET` only describes; `POST` performs the rollback |
| `GET` | `/apps/:app/logs`, `/apps/:app/logs/stream` | Running app's logs (SSE stream) |
| `GET` | `/apps/:app/autopsies`, `/autopsies/:id` | Crash autopsies |
| `GET`/`POST` | `/apps/:app/preflight[/:deploymentId]` | Guard report / dry run |
| `GET`/`PUT` | `/apps/:app/alerts` | Alert settings (webhook URLs are masked) |
| `POST` | `/apps/:app/alerts/test` | Send a test alert |
| `GET` | `/status/:app` | Public status data (404 unless the app opted in) |
| `POST`/`GET` | `/apps/:app/quarantine[/release\|/evidence]` | Incident response |
| `POST`/`GET` | `/apps/:app/chaos[/:drillId]` | Chaos drill (`CHAOS_DRILL=1`) |
| `GET` | `/audit-log`, `/audit-log/verify` | Admin only |
| `GET` | `/health` | Sentinel health |

## Testing

```bash
bash test/run-unit.sh        # all unit, flow and end-to-end suites
bash test/qa-smoke.sh        # container hardening checks
cd frontend && npm test      # builds the dashboard and verifies the output
```

The Docker-based suites skip themselves when Docker is missing (skipped, not passed).

## Releasing to a server

```bash
bash scripts/release.sh                 # builds the dashboard and writes dist/sentinel-<version>.tar.gz (+ .sha256)
scp dist/sentinel-*.tar.gz you@server:/opt/
# on the server: extract, then
npm ci --omit=dev && cp .env.example .env   # edit .env
npm run prod
```

The archive holds the built dashboard but never `.env`, `node_modules`, `repos/`, `data/` or `.git`.

## Project layout

| Path | Purpose |
|---|---|
| `server.js`, `src/` | API, services, routes, SQLite |
| `scripts/` | Pipeline shell scripts (`pipeline.sh`, `build.sh`, `deploy.sh`, `verify.sh`, `rollback.sh`, `monitor.sh`, …) |
| `frontend/` | Next.js dashboard, exported as static files and served by Express |
| `test/` | Unit, flow and end-to-end tests |
| `docs/` | Plan, add-on specs, judge Q&A, history (`HISTORY.md`) |

## License

MIT

## Canary and blue-green in Docker

The Docker image carries its own nginx (running as the unprivileged user, state in `/data/nginx`). The Cloudflare tunnel sends every
app hostname to it, so canary and blue-green deploys work in the Docker install exactly as on a host install. Apps deployed before this existed get their nginx block automatically the next time Sentinel starts (existing blocks are never touched). Without a tunnel,
publish it with `sentinel up --http-port 80` and point your DNS at the server.

## One Sentinel account for all your servers

Run the central account service from the same image: `sentinel central up --public-url https://account.example.com` (port 4100, its own
volume, no Docker socket; `--no-signup` once your people have accounts). Put it behind HTTPS. Then, on each Sentinel server:

```bash
sentinel link --central https://account.example.com   # shows a code; approve it while signed in to your account
```

After that the login page offers **Sign in with your Sentinel account**, and the account page lists all your servers with an Open
button. A central account can only sign in to a server after a signed-in local user connected it (Admin, Central account): the
account's email is never used to guess who someone is. The central service never sees passwords, secrets, code or logs, and every
server keeps working on its own if it is down. `sentinel unlink` removes the link.


### Your owner view: who uses and stars your repository

If you run the central account service for your own users, you can open a page that only you can see:
`sentinel central up --public-url https://account.example.com --admin-email you@example.com --github-repo you/sentinl`
(set `CP_GITHUB_TOKEN` in your environment first if the repository is private or GitHub's rate limit blocks you; the token is passed
to the container from your environment, never on the command line). Sign in with that e-mail and press **Owner view**:
servers that people linked (name, address, version, apps, last seen, online now), accounts, versions in use, and the repository's stars,
forks and watchers with who they are. It shows only what people chose to give the service by creating an account or linking a server,
plus public GitHub facts: nothing is collected silently from installs.

## Desktop app

`desktop/` is an Electron app that keeps a list of your Sentinel servers (this computer only) and opens each in its own isolated
window. It ships in the npm package: `sentinel desktop` shows where it is and how to start it (`npm install && npm start` in that folder). It has not been packaged into installers yet.

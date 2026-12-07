# `sentinel-cloud` CLI

One-command CLI for **Sentinel** — start your self-hosted mini-cloud in Docker (with persistent volumes) and deploy any GitHub repository straight from your terminal.

## Quickstart

```bash
# 0. Install (needs Docker and Node.js 18+)
npm install -g sentinel-cloud

# 1. Start Sentinel in Docker: builds the image from the source inside this package the first time,
#    generates its own secrets, keeps everything in one volume, and offers to create the Owner account
sentinel up

# 2. Sign up (first user becomes Owner) or log in
sentinel signup
# or: sentinel login http://localhost:3000

# 3. Deploy any GitHub repo and get an instant public HTTPS URL
sentinel deploy https://github.com/you/your-repo
```

## Day-to-day commands

```bash
sentinel apps                                      # list reachable apps
sentinel deploy my-app --branch v2-good            # redeploy a branch
sentinel logs my-app -f                            # stream redacted timestamped logs
sentinel env my-app set DATABASE_URL=postgres://.. # set encrypted env var
sentinel tunnel my-app on --token eyJ... --public-url https://app.example.com
sentinel autopsies my-app                          # view crash autopsies & playbooks
sentinel rollback my-app                           # roll back to previous version
sentinel github login                              # connect your GitHub account with a short code
sentinel domain cloudflare mycompany.com           # automatic <app>.mycompany.com addresses with HTTPS
sentinel down                                      # stop the container (your data is kept)
```

## Local dev install (from this repo)

```bash
npm link ./cli
sentinel --help
```

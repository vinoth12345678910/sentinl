#!/bin/bash
# Runs every unit/flow test. Docker-based suites skip themselves when Docker or nginx:alpine is missing.
# Run: bash test/run-unit.sh
cd "$(dirname "$0")/.." || exit 1
FAILED=()
run() { echo "=== $* ==="; "$@" || FAILED+=("$*"); }

run node test/unit/logRedaction.test.js
run node test/unit/preflightGuard.test.js
run node test/unit/dependencyScanner.test.js
run node test/unit/cve_stage.test.js
run node test/unit/envDriftScanner.test.js
run node test/unit/env_drift_stage.test.js
run node test/unit/aiReview.test.js
run node test/unit/ai_review_stage.test.js
run node test/unit/safeRollout.test.js
run node test/unit/quarantine_service.test.js
run node test/unit/quarantine_api.test.js
run node test/unit/chaos_service.test.js
run node test/unit/chaos_flight_recorder.test.js
run node test/unit/chaos_api.test.js
run node test/unit/versions_api.test.js
run node test/unit/flightRecorder.test.js
run node test/unit/failurePlaybooks.test.js
run node test/unit/cli.test.js
run node test/unit/alerts.test.js
run node test/unit/encryption.test.js
run node test/unit/auditChain.test.js
run node test/unit/crash_alert_e2e.test.js
run node test/unit/rbac_policy.test.js
run node test/unit/rbac_api.test.js
run node test/unit/teams_scope.test.js
run node test/unit/error_responses.test.js
run node test/unit/name_validation.test.js
run node test/unit/canary_traffic.test.js
run node test/unit/canary_service.test.js
run node test/unit/canary_api.test.js
run node test/unit/bluegreen.test.js
run bash test/unit/canary_scripts.test.sh
run node test/unit/trail_api.test.js
run node test/unit/keys_api.test.js
run node test/unit/tunnel_api.test.js
run node test/unit/tunnel_reachable.test.js
run node test/unit/nodelogs.test.js
run node test/unit/audit_scan.test.js
run node test/unit/overview.test.js
run bash test/unit/run_opts.test.sh
run bash test/unit/pipeline_flow.test.sh
run bash test/unit/quarantine_guards.test.sh
run bash test/unit/preflight_stage.test.sh
run bash test/unit/build.test.sh
run bash test/unit/release.test.sh
run bash test/unit/deploy_e2e.test.sh
run node test/unit/defaults.test.js
run node test/unit/team_model.test.js
run node test/unit/domains_cloudflare.test.js
run node test/unit/github_flow.test.js
run node test/unit/central_account.test.js
run node desktop/test/instances.test.js
run node test/unit/nginx_reconcile.test.js
run bash test/unit/api_key_for_scripts.test.sh
run bash test/unit/monitor_events.test.sh
run bash test/unit/git_token_fallback.test.sh
run bash test/unit/package.test.sh
run bash test/unit/fork_source.test.sh
run node test/unit/preview_isolation.test.js
run bash test/unit/preview_isolation.test.sh
run node test/unit/quarantine_e2e.test.js
run node test/unit/chaos_e2e.test.js
run node test/unit/legacy_bugfix.test.js

echo
if [ "${#FAILED[@]}" -eq 0 ]; then echo "ALL SUITES PASSED"; exit 0; fi
echo "FAILED SUITES:"; printf '  %s\n' "${FAILED[@]}"; exit 1

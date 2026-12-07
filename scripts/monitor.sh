#!/bin/bash
set -euo pipefail
. ./common.sh

REPO_NAME="${1:-}"
HEALTH_URL="${2:-}"

validate_args "REPO_NAME" "$REPO_NAME" "HEALTH_URL" "$HEALTH_URL"

log_info "Starting monitor for $REPO_NAME at $HEALTH_URL"

REPO_DIR="$REPOS_DIR/$REPO_NAME"
MONITOR_DIR="$REPO_DIR/monitor"
PREVIOUS_IMAGE_FILE="$REPO_DIR/previous_image.txt"
HOST_PORT_FILE="$REPO_DIR/host_port.txt"
CONTAINER_PORT_FILE="$REPO_DIR/container_port.txt"

ACTIVE_CONTAINER_FILE="$REPO_DIR/active_container.txt"
FAILURE_COUNT_FILE="$MONITOR_DIR/failure_count.txt"
HEALTHY_STREAK_FILE="$MONITOR_DIR/healthy_streak.txt"
LAST_EVENT_FILE="$MONITOR_DIR/last_event_nano.txt"
HEALTHY_POLLS_TO_FORGET=20     # about 10 minutes healthy: earlier rollbacks stop counting against the limit of 3
ROLLBACK_COUNT_FILE="$MONITOR_DIR/rollback_count.txt"

mkdir -p "$MONITOR_DIR"

[ -f "$FAILURE_COUNT_FILE" ] || echo "0" > "$FAILURE_COUNT_FILE"
[ -f "$ROLLBACK_COUNT_FILE" ] || echo "0" > "$ROLLBACK_COUNT_FILE"
[ -f "$HEALTHY_STREAK_FILE" ] || echo "0" > "$HEALTHY_STREAK_FILE"

# Crashes that Docker already recovered from (restart policy) are gone from `docker inspect` a moment later, so they are read
# from Docker's event stream instead: "die" with a non-zero exit code, or "oom", of THIS container (same id: a container replaced
# by a deploy has another id and is ignored). Prints "oom 137" or "exit_code <code>" when something crashed since the last look.
recovered_crash() {
    local cid nano last_nano since out
    cid=$(docker inspect --format '{{.Id}}' "$ACTIVE_CONTAINER" 2>/dev/null || true)
    [ -n "$cid" ] || return 1
    nano=$(( $(date +%s) * 1000000000 ))
    if [ -f "$LAST_EVENT_FILE" ]; then last_nano=$(cat "$LAST_EVENT_FILE"); else last_nano=$nano; fi
    [[ "$last_nano" =~ ^[0-9]+$ ]] || last_nano=$nano
    since=$(( last_nano / 1000000000 ))
    out=$(docker events --since "$since" --until "$(( $(date +%s) + 1 ))" --filter "container=$ACTIVE_CONTAINER" --filter event=die --filter event=oom \
          --format '{{.TimeNano}} {{.Action}} {{.Actor.ID}} {{index .Actor.Attributes "exitCode"}}' 2>/dev/null || true)
    echo "$(( $(date +%s) * 1000000000 + 999999999 ))" > "$LAST_EVENT_FILE"
    # one line per crash, so every crash gets its own autopsy. An OOM kill produces an "oom" event AND a "die" with 137: count it once.
    local oom=0 any=1 deaths=""
    while read -r t action id code; do
        [ -n "${t:-}" ] || continue
        [ "$t" -gt "$last_nano" ] 2>/dev/null || continue
        [ "$id" = "$cid" ] || continue
        if [ "$action" = "oom" ]; then oom=$((oom + 1)); echo "oom 137"; any=0; continue; fi
        if [ "$action" = "die" ] && [ "${code:-0}" != "0" ] && [ "${code:-0}" != "143" ]; then
            if [ "$code" = "137" ] && [ "$oom" -gt 0 ]; then oom=$((oom - 1)); continue; fi
            echo "exit_code $code"; any=0
        fi
    done <<< "$out"
    return $any
}

report_crash() {
    local reason="$1" exit_code="$2" oom_killed="$3" recovered="${4:-false}"
    load_api_key || true   # the server may have created the key after this monitor started
    if [ -n "${BACKEND_URL:-}" ] && [ -n "${SENTINEL_API_KEY:-}" ]; then
        local payload="{\"reason\":\"$reason\",\"exit_code\":$exit_code,\"oom_killed\":$oom_killed,\"recovered\":$recovered}"
        local code
        code=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 --max-time 10 \
            -X POST "$BACKEND_URL/apps/$REPO_NAME/crashes" \
            -H "Content-Type: application/json" \
            -H "x-api-key: $SENTINEL_API_KEY" \
            -d "$payload" 2>/dev/null || echo "000")
        if [ "$code" = "201" ]; then
            log_info "Reported crash ($reason) to Flight Recorder"
            return 0
        fi
        log_warn "Flight Recorder crash report returned HTTP $code — falling back to direct rollback"
    fi
    return 1
}

while true
do
    if [ -f "$REPO_DIR/quarantined.txt" ] || [ ! -f "$ACTIVE_CONTAINER_FILE" ]; then
        sleep 30
        continue
    fi

    ACTIVE_CONTAINER=$(cat "$ACTIVE_CONTAINER_FILE" 2>/dev/null || echo "")
    if [ -z "$ACTIVE_CONTAINER" ] || [[ "$ACTIVE_CONTAINER" == *-candidate ]]; then
        sleep 30
        continue
    fi

    CRASH_REASON=""
    CRASH_EXIT_CODE="null"
    CRASH_OOM="false"

    # Check container state first (OOM, restart loop, or exited) before waiting on 5 HTTP checks.
    INSPECT=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}} {{.State.Status}} {{.RestartCount}}' "$ACTIVE_CONTAINER" 2>/dev/null || true)
    if [ -n "$INSPECT" ]; then
        read -r C_RUNNING C_OOM C_EXIT C_STATUS C_RESTARTS <<< "$INSPECT"
        [[ "${C_EXIT:-}" =~ ^[0-9]+$ ]] || C_EXIT="null"
        [[ "${C_RESTARTS:-}" =~ ^[0-9]+$ ]] || C_RESTARTS="0"
        if [ "$C_OOM" = "true" ] || [ "$C_EXIT" = "137" ]; then
            CRASH_REASON="oom"
            CRASH_EXIT_CODE="$C_EXIT"
            CRASH_OOM="true"
        elif [ "$C_STATUS" = "restarting" ] || [ "$C_RESTARTS" -ge 3 ]; then
            CRASH_REASON="restart_loop"
            CRASH_EXIT_CODE="$C_EXIT"
        elif [ "$C_RUNNING" = "false" ]; then
            CRASH_REASON="exit_code"
            CRASH_EXIT_CODE="$C_EXIT"
        fi
    fi

    if [ -z "$CRASH_REASON" ]; then
        STATUS_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 --max-time 10 "$HEALTH_URL" 2>/dev/null || echo "000")
        FAILURE_COUNT=$(cat "$FAILURE_COUNT_FILE")
        if [ "$STATUS_CODE" = "200" ]; then
            echo "0" > "$FAILURE_COUNT_FILE"
            STREAK=$(( $(cat "$HEALTHY_STREAK_FILE" 2>/dev/null || echo 0) + 1 ))
            if [ "$STREAK" -ge "$HEALTHY_POLLS_TO_FORGET" ] && [ "$(cat "$ROLLBACK_COUNT_FILE" 2>/dev/null || echo 0)" != "0" ]; then
                log_info "Healthy for a while: rollback counter reset"
                echo "0" > "$ROLLBACK_COUNT_FILE"; STREAK=0
            fi
            echo "$STREAK" > "$HEALTHY_STREAK_FILE"
            # healthy NOW, but did it crash and get restarted by Docker since the last look? Record it (no rollback)
            if RECOVERED=$(recovered_crash); then
                N=0
                while read -r R_REASON R_CODE; do
                    [ -n "${R_REASON:-}" ] || continue
                    N=$((N + 1)); [ "$N" -le 10 ] || break
                    log_warn "Crash since the last check ($R_REASON, exit $R_CODE): Docker restarted the app; recording it"
                    if [ "$R_REASON" = "oom" ]; then report_crash "oom" "$R_CODE" "true" "true" || true; else report_crash "exit_code" "$R_CODE" "false" "true" || true; fi
                done <<< "$RECOVERED"
            fi
        else
            echo "0" > "$HEALTHY_STREAK_FILE"
            FAILURE_COUNT=$((FAILURE_COUNT + 1))
            echo "$FAILURE_COUNT" > "$FAILURE_COUNT_FILE"
            if [ "$FAILURE_COUNT" -ge 5 ]; then
                CRASH_REASON="health_fail"
                CRASH_EXIT_CODE="0"
            fi
        fi
    fi

    if [ -n "$CRASH_REASON" ]; then
        ROLLBACK_COUNT=$(cat "$ROLLBACK_COUNT_FILE")
        if [ "$ROLLBACK_COUNT" -ge 3 ]; then
            log_error "Max rollbacks reached ($ROLLBACK_COUNT) — stopping monitor"
            exit 1
        fi

        ROLLBACK_COUNT=$((ROLLBACK_COUNT + 1))
        echo "$ROLLBACK_COUNT" > "$ROLLBACK_COUNT_FILE"

        if ! report_crash "$CRASH_REASON" "$CRASH_EXIT_CODE" "$CRASH_OOM"; then
            if [ ! -f "$PREVIOUS_IMAGE_FILE" ]; then
                log_error "No previous image to rollback to — stopping monitor"
                exit 1
            fi
            HOST_PORT=$(cat "$HOST_PORT_FILE" 2>/dev/null || echo "3000")
            CONTAINER_PORT=$(cat "$CONTAINER_PORT_FILE" 2>/dev/null || echo "3000")
            ./rollback.sh "$REPO_NAME" "monitor-triggered" "$HEALTH_URL" "$HOST_PORT" "$CONTAINER_PORT" || log_error "Rollback triggered by monitor failed"
        fi
        echo "0" > "$FAILURE_COUNT_FILE"
    fi

    sleep 30
done

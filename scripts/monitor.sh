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
ROLLBACK_LOG="$MONITOR_DIR/rollback_log.txt"      # epoch seconds of each rollback the monitor made
CRASH_LOG="$MONITOR_DIR/crash_log.txt"            # epoch seconds of each crash seen in Docker events
POLL_SECONDS="${MONITOR_POLL_SECONDS:-30}"
LOOP_CRASHES=3; LOOP_WINDOW=300                   # 3 crashes within 5 minutes = a crash loop (a count since the container was created is NOT a loop)
MAX_ROLLBACKS=3; ROLLBACK_WINDOW=1800             # at most 3 automatic rollbacks per 30 minutes, then wait: never stop for good
LAST_EVENT_FILE="$MONITOR_DIR/last_event_nano.txt"
ROLLBACK_COUNT_FILE="$MONITOR_DIR/rollback_count.txt"

mkdir -p "$MONITOR_DIR"

[ -f "$FAILURE_COUNT_FILE" ] || echo "0" > "$FAILURE_COUNT_FILE"
[ -f "$ROLLBACK_COUNT_FILE" ] || echo "0" > "$ROLLBACK_COUNT_FILE"

# Crashes that Docker already recovered from (restart policy) are gone from `docker inspect` a moment later, so they are read
# from Docker's event stream instead: "die" with a non-zero exit code, or "oom", of THIS container (same id: a container replaced
# by a deploy has another id and is ignored). Prints "oom 137" or "exit_code <code>" when something crashed since the last look.
recovered_crash() {
    local cid nano last_nano since out until_s
    cid=$(docker inspect --format '{{.Id}}' "$ACTIVE_CONTAINER" 2>/dev/null || true)
    [ -n "$cid" ] || return 1
    nano=$(( $(date +%s) * 1000000000 ))
    if [ -f "$LAST_EVENT_FILE" ]; then last_nano=$(cat "$LAST_EVENT_FILE"); else last_nano=$nano; fi
    [[ "$last_nano" =~ ^[0-9]+$ ]] || last_nano=$nano
    since=$(( last_nano / 1000000000 ))
    until_s=$(( $(date +%s) + 1 ))
    out=$(docker events --since "$since" --until "$until_s" --filter "container=$ACTIVE_CONTAINER" --filter event=die --filter event=oom \
          --format '{{.TimeNano}} {{.Action}} {{.Actor.ID}} {{index .Actor.Attributes "exitCode"}}' 2>/dev/null || true)
    # the bookmark is exactly where this look ended: no gap (a crash right after it is seen next time) and no repeat
    echo "$(( until_s * 1000000000 ))" > "$LAST_EVENT_FILE"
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

# How many lines of a log file of epoch seconds are newer than <window> seconds. Older lines are dropped from the file.
recent_count() {
    local file="$1" window="$2" cutoff n
    [ -f "$file" ] || { echo 0; return; }
    cutoff=$(( $(date +%s) - window ))
    awk -v c="$cutoff" '$1 > c' "$file" > "$file.tmp" 2>/dev/null && mv "$file.tmp" "$file"
    n=$(wc -l < "$file" | tr -d ' ')
    echo "${n:-0}"
}

while true
do
    if [ -f "$REPO_DIR/quarantined.txt" ] || [ ! -f "$ACTIVE_CONTAINER_FILE" ]; then
        sleep "$POLL_SECONDS"
        continue
    fi

    ACTIVE_CONTAINER=$(cat "$ACTIVE_CONTAINER_FILE" 2>/dev/null || echo "")
    if [ -z "$ACTIVE_CONTAINER" ] || [[ "$ACTIVE_CONTAINER" == *-candidate ]]; then
        sleep "$POLL_SECONDS"
        continue
    fi

    # A deploy is replacing the container right now: wait. (The old container's "die" events are ignored later by their container
    # id, which no longer matches; nothing has to be dropped, so a crash of the NEW container is never lost.)
    if [ -f "$REPO_DIR/.deploy.lock" ]; then
        sleep "$POLL_SECONDS"
        continue
    fi

    CRASH_REASON=""
    CRASH_EXIT_CODE="null"
    CRASH_OOM="false"

    # 1. Crashes since the last look, from Docker's own events (a container that Docker restarted is healthy again by now,
    #    and its exit code is gone from `docker inspect`).
    NEW_CRASHES=$(recovered_crash || true)
    if [ -n "$NEW_CRASHES" ]; then
        NOW=$(date +%s)
        while read -r R_REASON R_CODE; do [ -n "${R_REASON:-}" ] && echo "$NOW" >> "$CRASH_LOG"; done <<< "$NEW_CRASHES"
    fi
    RECENT_CRASHES=$(recent_count "$CRASH_LOG" "$LOOP_WINDOW")

    # 2. The container itself: restarting right now, or three crashes in five minutes, or stopped
    INSPECT=$(docker inspect --format '{{.State.Running}} {{.State.OOMKilled}} {{.State.ExitCode}} {{.State.Status}}' "$ACTIVE_CONTAINER" 2>/dev/null || true)
    if [ -n "$INSPECT" ]; then
        read -r C_RUNNING C_OOM C_EXIT C_STATUS <<< "$INSPECT"
        [[ "${C_EXIT:-}" =~ ^[0-9]+$ ]] || C_EXIT="null"
        if [ "$C_STATUS" = "restarting" ] || [ "$RECENT_CRASHES" -ge "$LOOP_CRASHES" ]; then
            CRASH_REASON="restart_loop"; CRASH_EXIT_CODE="$C_EXIT"
        elif [ "$C_RUNNING" = "false" ] && { [ "$C_OOM" = "true" ] || [ "$C_EXIT" = "137" ]; }; then
            CRASH_REASON="oom"; CRASH_EXIT_CODE="$C_EXIT"; CRASH_OOM="true"
        elif [ "$C_RUNNING" = "false" ]; then
            CRASH_REASON="exit_code"; CRASH_EXIT_CODE="$C_EXIT"
        fi
    fi

    # 3. Health
    if [ -z "$CRASH_REASON" ]; then
        STATUS_CODE=$(curl -s -o /dev/null -w "%{http_code}" --connect-timeout 5 --max-time 10 "$HEALTH_URL" 2>/dev/null || echo "000")
        FAILURE_COUNT=$(cat "$FAILURE_COUNT_FILE")
        if [ "$STATUS_CODE" = "200" ]; then
            echo "0" > "$FAILURE_COUNT_FILE"
        else
            FAILURE_COUNT=$((FAILURE_COUNT + 1))
            echo "$FAILURE_COUNT" > "$FAILURE_COUNT_FILE"
            if [ "$FAILURE_COUNT" -ge 5 ]; then
                CRASH_REASON="health_fail"
                CRASH_EXIT_CODE="0"
            fi
        fi
    fi

    # 4. Isolated crashes that Docker already recovered from: record each (autopsy + alert), do not roll back
    if [ -z "$CRASH_REASON" ] && [ -n "$NEW_CRASHES" ]; then
        N=0
        while read -r R_REASON R_CODE; do
            [ -n "${R_REASON:-}" ] || continue
            N=$((N + 1)); [ "$N" -le 10 ] || break
            log_warn "Crash since the last check ($R_REASON, exit $R_CODE): Docker restarted the app; recording it"
            if [ "$R_REASON" = "oom" ]; then report_crash "oom" "$R_CODE" "true" "true" || true; else report_crash "exit_code" "$R_CODE" "false" "true" || true; fi
        done <<< "$NEW_CRASHES"
    fi

    # 5. Something that needs the running version replaced
    if [ -n "$CRASH_REASON" ]; then
        if [ "$(recent_count "$ROLLBACK_LOG" "$ROLLBACK_WINDOW")" -ge "$MAX_ROLLBACKS" ]; then
            log_error "$MAX_ROLLBACKS automatic rollbacks in the last $((ROLLBACK_WINDOW / 60)) minutes: not rolling back again for now ($CRASH_REASON). Fix the app or roll back by hand."
            sleep "$POLL_SECONDS"
            continue
        fi
        date +%s >> "$ROLLBACK_LOG"
        echo "$(( $(cat "$ROLLBACK_COUNT_FILE" 2>/dev/null || echo 0) + 1 ))" > "$ROLLBACK_COUNT_FILE"   # lifetime total, for information

        if ! report_crash "$CRASH_REASON" "$CRASH_EXIT_CODE" "$CRASH_OOM"; then
            if [ ! -f "$PREVIOUS_IMAGE_FILE" ]; then
                log_error "No previous image to rollback to — waiting"
                sleep "$POLL_SECONDS"
                continue
            fi
            HOST_PORT=$(cat "$HOST_PORT_FILE" 2>/dev/null || echo "3000")
            CONTAINER_PORT=$(cat "$CONTAINER_PORT_FILE" 2>/dev/null || echo "3000")
            ./rollback.sh "$REPO_NAME" "monitor-triggered" "$HEALTH_URL" "$HOST_PORT" "$CONTAINER_PORT" || log_error "Rollback triggered by monitor failed"
        fi
        echo "0" > "$FAILURE_COUNT_FILE"
        : > "$CRASH_LOG"
        # the rollback replaces the container: give it time to finish. Events of the replaced container are ignored by their id;
        # crashes of the new one are kept and read at the next look.
        sleep "${ROLLBACK_SETTLE_SECONDS:-45}"
        echo "0" > "$FAILURE_COUNT_FILE"
    fi

    sleep "$POLL_SECONDS"
done

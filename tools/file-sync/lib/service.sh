#!/usr/bin/env bash
# The two entry points the service uses.
# Sourced by file-sync; never executed.

# Which configuration and which servers are in play: the first thing to check
# when a target seems to be ignored (a stale config, or a copy in another folder).
list_words() { local word; for word in "$@"; do printf '%s ' "$word"; done; }

pass_header() {
    log "configuration: $SYNC_CONFIG"
    log "targets:    $(list_words ${T_NAME[@]+"${T_NAME[@]}"})"
    log "folders:    $(list_words ${PATH_ITEMS[@]+"${PATH_ITEMS[@]}"})"
}

run_once() {
    log "file-sync $SYNC_VERSION: one pass"
    pass_header
    run_pass
}

# Runs until the service is stopped. A failed pass is logged and retried on the
# next tick: a server that is down for a minute must not end the service.
run_forever() {
    log "file-sync $SYNC_VERSION started (interval ${INTERVAL}s, mode $MODE, pid $$)"
    pass_header
    trap 'log "Stopping (signal received)."; exit 0' INT TERM
    while :; do
        run_pass || true
        if (( INTERVAL == 0 )); then
            log "INTERVAL=0: one pass only, exiting."
            exit 0
        fi
        # 9>&- keeps the lock descriptor out of the sleeping child.
        sleep "$INTERVAL" 9>&- &
        wait $! || true
    done
}

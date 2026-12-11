#!/usr/bin/env bash
# The two entry points the service uses.
# Sourced by file-sync; never executed.

run_once() {
    log "file-sync $SYNC_VERSION: one pass"
    run_pass
}

# Runs until the service is stopped. A failed pass is logged and retried on the
# next tick: a server that is down for a minute must not end the service.
run_forever() {
    log "file-sync $SYNC_VERSION started (interval ${INTERVAL}s, mode $MODE, pid $$)"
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

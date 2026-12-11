#!/usr/bin/env bash
# Logging, small helpers and the process lock.
# Sourced by file-sync; this file is not a standalone command.

now_ts() { date '+%F %T'; }

write_log() {
    local level=$1
    shift
    printf '[%s] %-5s %s\n' "$(now_ts)" "$level" "$*" >&2
    [[ -n ${LOG_FILE:-} ]] || return 0
    rotate_log
    printf '[%s] %-5s %s\n' "$(now_ts)" "$level" "$*" >>"$LOG_FILE" 2>/dev/null || true
}

rotate_log() {
    local size
    [[ -f $LOG_FILE ]] || return 0
    size=$(stat -c %s "$LOG_FILE" 2>/dev/null || printf 0)
    (( size >= MAX_LOG_BYTES )) || return 0
    mv -f -- "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true
}

log()  { write_log INFO "$*"; }
warn() { write_log WARN "$*"; }
err()  { write_log ERROR "$*"; RUN_ERRORS=$((RUN_ERRORS + 1)); }

die() { printf '[%s] ERROR %s\n' "$(now_ts)" "$*" >&2; exit 1; }

# Configuration errors exit 2 so the service does not crash-loop.
cfg_die() { printf '[%s] ERROR %s\n' "$(now_ts)" "$*" >&2; exit 2; }

log_init() {
    [[ -n ${LOG_FILE:-} ]] || return 0
    mkdir -p -- "$(dirname -- "$LOG_FILE")" 2>/dev/null || die "Cannot create the log directory: ${LOG_FILE%/*}"
}

# "5M" → 5242880
parse_size() {
    local value=$1 number suffix
    [[ $value =~ ^([0-9]+)([KkMmGg]?)$ ]] || return 1
    number=${BASH_REMATCH[1]}
    suffix=${BASH_REMATCH[2]}
    case ${suffix^^} in
        K) number=$((number * 1024)) ;;
        M) number=$((number * 1024 * 1024)) ;;
        G) number=$((number * 1024 * 1024 * 1024)) ;;
    esac
    printf '%s' "$number"
}

human_size() {
    local bytes=$1
    if (( bytes >= 1073741824 )); then
        awk -v b="$bytes" 'BEGIN { printf "%.1f GiB", b / 1073741824 }'
    elif (( bytes >= 1048576 )); then
        awk -v b="$bytes" 'BEGIN { printf "%.1f MiB", b / 1048576 }'
    elif (( bytes >= 1024 )); then
        awk -v b="$bytes" 'BEGIN { printf "%.1f KiB", b / 1024 }'
    else
        printf '%s B' "$bytes"
    fi
}

is_positive_int() { [[ $1 =~ ^[0-9]+$ ]]; }

# Only one pass per configuration at a time. The service skips a tick when the
# previous pass is still running; a manual "once" waits a moment for it instead.
# The lock name carries the configuration path, so two configurations may run
# side by side (for example a test and the service).
acquire_lock() {
    local wait=${1:-0} tag="default"
    if [[ -n ${SYNC_CONFIG:-} ]]; then
        tag=$(printf '%s' "$SYNC_CONFIG" | cksum | tr ' ' '-')
    fi
    local lock=${LOCK_FILE:-${XDG_RUNTIME_DIR:-/tmp}/file-sync.$(id -u).$tag.lock}
    mkdir -p -- "${lock%/*}" 2>/dev/null || true
    exec 9>"$lock" || die "Cannot open the lock file: $lock"
    if (( wait > 0 )); then
        if ! flock -w "$wait" 9; then
            warn "Another pass is still running after ${wait}s ($SYNC_CONFIG); nothing was done."
            exit 1
        fi
        return 0
    fi
    if ! flock -n 9; then
        log "The previous pass is still running; skipped this round."
        exit 0
    fi
}

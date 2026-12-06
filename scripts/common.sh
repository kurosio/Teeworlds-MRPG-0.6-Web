#!/usr/bin/env bash
# Common logging, validation and privilege helpers.
# Sourced by tools.sh; this file is not a standalone command.

print_header() {
    echo
    echo "============================================================"
    echo " $1"
    echo "============================================================"
}

log() {
    echo "[INFO] $(date '+%F %T') $*"
}

warn() {
    echo "[WARN] $*" >&2
}

die() {
    echo "[ERROR] $*" >&2
    exit 1
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "Command not found: $1"
}

run_sudo() {
    if [[ $EUID -eq 0 ]]; then
        "$@"
    else
        sudo "$@"
    fi
}

validate_boolean_flag() {
    local name="$1"
    local value="$2"

    case "$value" in
        0|1) ;;
        *) die "$name must be 0 or 1, got: $value" ;;
    esac
}

has_systemd() {
    [[ "$TOOLS_NO_SYSTEMD" != "1" ]] || return 1
    command -v systemctl >/dev/null 2>&1 || return 1
    [[ -d "$SYSTEMD_RUNTIME_DIR" ]] || return 1
    return 0
}

# systemd opens StandardOutput=/StandardError=append: itself, before it runs
# any command of the unit, and refuses to start the service when the target
# directory is missing ("Failed to set up standard output ... 209/STDOUT").
# No command in the unit can create it in time, so every path that starts the
# service creates it first.
ensure_tools_log_dir() {
    local dir="${TOOLS_LOG_FILE%/*}"
    [[ "$dir" != "$TOOLS_LOG_FILE" ]] || dir="."
    if [[ -d "$dir" ]]; then
        return 0
    fi
    if ! run_sudo mkdir -p "$dir"; then
        warn "Cannot create the log directory: $dir"
        return 1
    fi
    if [[ $EUID -eq 0 && -n "$TOOLS_UID" && "$TOOLS_UID" != "0" ]]; then
        run_sudo chown "$TOOLS_UID:$TOOLS_GID" "$dir" 2>/dev/null || true
    fi
    log "Created the log directory: $dir"
}

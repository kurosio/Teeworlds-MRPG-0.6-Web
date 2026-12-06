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

ensure_dir_exists() {
    local dir="$1"
    [[ -d "$dir" ]] || mkdir -p "$dir"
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
        *)
            die "$name must be 0 or 1, got: $value"
            ;;
    esac
}

has_systemd() {
    [[ "$TOOLS_NO_SYSTEMD" != "1" ]] || return 1
    command -v systemctl >/dev/null 2>&1 || return 1
    [[ -d "$SYSTEMD_RUNTIME_DIR" ]] || return 1
    return 0
}

# systemd opens StandardOutput=/StandardError=append: itself, before the first
# ExecStartPre of the unit, and refuses to start the service when the target
# directory is missing ("Failed to set up standard output ... 209/STDOUT").
# No command in the unit can create it in time, so every path that starts the
# service creates the directory first; the installer dies loudly if it cannot.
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

# Older installations carry a unit whose StandardOutput=/StandardError=append:
# path points at a directory that no longer exists (for example the previous
# default /root/mmorpg/mmoteeworlds). Restarting such a unit fails before any
# command of the unit runs, so 'start'/'restart'/'install' create the missing
# directory the installed unit asks for. The next install rewrites the path.
ensure_unit_log_dir() {
    local unit="$TOOLS_SERVICE_UNIT_PATH" line path dir
    [[ -f "$unit" ]] || return 0
    while IFS= read -r line; do
        case "$line" in
            StandardOutput=append:*|StandardError=append:*) ;;
            *) continue ;;
        esac
        path="${line#*append:}"
        path="${path#\"}"; path="${path%\"}"
        [[ "$path" == /* ]] || continue
        dir="${path%/*}"
        [[ -n "$dir" && "$dir" != "$path" ]] || continue
        [[ -d "$dir" ]] && continue
        if run_sudo mkdir -p "$dir"; then
            warn "Created the log directory of the installed unit: $dir — run '$0 install' to move it to the default path."
        else
            warn "Cannot create the log directory of the installed unit: $dir"
            return 1
        fi
    done < <(run_sudo cat "$unit" 2>/dev/null || true)
    return 0
}


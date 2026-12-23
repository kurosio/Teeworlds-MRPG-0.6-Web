#!/usr/bin/env bash
# Common logging, validation and privilege helpers.
# Sourced by tools.sh; this file is not a standalone command.

print_header() {
    echo
    echo "============================================================"
    echo " $1"
    echo "============================================================"
}

tools_message() {
    local level="$1"
    shift
    printf '[%s] %s %s\n' "$level" "$(date '+%F %T')" "$*"
}

log()  { tools_message INFO "$@"; }
warn() { tools_message WARN "$@" >&2; }
die()  { tools_message ERROR "$@" >&2; exit 1; }

require_commands() {
    local command
    local -a missing=()
    for command in "$@"; do
        command -v "$command" >/dev/null 2>&1 || missing+=("$command")
    done
    (( ${#missing[@]} == 0 )) || die "Required command(s) not found: ${missing[*]}"
}

run_sudo() {
    if [[ $EUID -eq 0 ]]; then
        "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo "$@"
    else
        warn "sudo is required to run: $*"
        return 127
    fi
}

run_as_user() {
    local user="$1"
    shift
    if [[ "$(id -un)" == "$user" ]]; then
        "$@"
    elif [[ $EUID -eq 0 ]] && command -v runuser >/dev/null 2>&1; then
        runuser -u "$user" -- "$@"
    elif command -v sudo >/dev/null 2>&1; then
        sudo -u "$user" "$@"
    else
        warn "Cannot run as '$user': neither runuser nor sudo is available."
        return 127
    fi
}

tools_failure_with_diagnostics() {
    warn "$1"
    if declare -F tools_diagnostics >/dev/null 2>&1; then
        tools_diagnostics
    fi
    return 1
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

# systemd opens the log before ExecStart, so create its directory first.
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

# Update checks the existing log directory without changing host paths.
check_tools_log_dir() {
    local dir="${TOOLS_LOG_FILE%/*}" quoted_dir
    [[ "$dir" != "$TOOLS_LOG_FILE" ]] || dir="."
    [[ -d "$dir" ]] && return 0
    printf -v quoted_dir '%q' "$dir"
    warn "The systemd log directory is missing: $dir. Update leaves host paths untouched; restore it explicitly with: sudo mkdir -p -- $quoted_dir (then review ownership), or run '$0 install'."
    return 1
}

#!/usr/bin/env bash
# Install file-sync as a systemd service: configuration file, folders, autostart.
# Safe to re-run; an existing sync.conf is never overwritten.
#
#   sudo ./install.sh              create sync.conf (if missing), folders, service
#   sudo ./install.sh --no-start   set it up without starting it now
#   sudo ./install.sh --dry-run    print what would be done
#   sudo ./install.sh --uninstall  stop the service, keep sync.conf and data
set -Eeuo pipefail
export LC_ALL=C
umask 022

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SYNC_CONFIG=${SYNC_CONFIG:-$SELF_DIR/sync.conf}
SYNC_EXAMPLE="$SELF_DIR/sync.conf.example"
UNIT_NAME=${UNIT_NAME:-file-sync.service}
UNIT_PATH=${UNIT_PATH:-/etc/systemd/system/$UNIT_NAME}
SERVICE_USER=${SERVICE_USER:-root}
DO_START=1
DRY_RUN=0
UNINSTALL=0

# shellcheck source=lib/common.sh
source "$SELF_DIR/lib/common.sh"

usage() {
    cat <<EOF
file-sync installer

Usage: sudo $(basename "$0") [--no-start] [--dry-run] [--uninstall]

  --no-start    install and enable, do not start the service now
  --dry-run     print every change without doing it
  --uninstall   stop and remove the service (sync.conf and synchronized data stay)

The installer copies sync.conf.example to sync.conf on the first run, creates
the master folders from it, installs $UNIT_NAME with autostart and starts it.
Edit sync.conf, then run 'sudo ./install.sh' again to apply the changes.
EOF
}

for arg in "$@"; do
    case $arg in
        --no-start)     DO_START=0 ;;
        --dry-run)      DRY_RUN=1 ;;
        --uninstall)    UNINSTALL=1 ;;
        help|-h|--help) usage; exit 0 ;;
        *) usage >&2; die "Unknown option: $arg" ;;
    esac
done

run() {
    if (( DRY_RUN )); then
        printf '  + %s\n' "$*"
        return 0
    fi
    "$@"
}

ensure_root() {
    [[ $EUID -eq 0 ]] && return 0
    if (( DRY_RUN )); then
        warn "Not running as root: showing the plan only."
        return 0
    fi
    command -v sudo >/dev/null 2>&1 || die "Run this installer with sudo."
    log "Re-running with sudo..."
    exec sudo SYNC_CONFIG="$SYNC_CONFIG" SERVICE_USER="$SERVICE_USER" \
        UNIT_NAME="$UNIT_NAME" UNIT_PATH="$UNIT_PATH" bash "${BASH_SOURCE[0]}" "$@"
}

uninstall_service() {
    log "Removing $UNIT_NAME (the configuration and the synchronized data stay)"
    if command -v systemctl >/dev/null 2>&1; then
        run systemctl stop "$UNIT_NAME" || true
        run systemctl disable "$UNIT_NAME" || true
    fi
    run rm -f -- "$UNIT_PATH"
    if command -v systemctl >/dev/null 2>&1; then
        run systemctl daemon-reload || true
    fi
    log "Done. Reinstall any time with: sudo ./install.sh (sync.conf is kept)"
}

write_unit() {
    log "Installing $UNIT_PATH"
    local content
    content="[Unit]
Description=file-sync: mirror folders to remote servers
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$SELF_DIR
Environment=SYNC_CONFIG=$SYNC_CONFIG
ExecStart=$SELF_DIR/file-sync sync
Restart=always
RestartSec=10
TimeoutStopSec=20

[Install]
WantedBy=multi-user.target"

    if (( DRY_RUN )); then
        printf '  + write %s\n%s\n' "$UNIT_PATH" "$content"
    else
        printf '%s\n' "$content" >"$UNIT_PATH"
        chmod 644 "$UNIT_PATH"
    fi

    run systemctl daemon-reload
    run systemctl enable "$UNIT_NAME"
}

main() {
    ensure_root "$@"

    if (( UNINSTALL )); then
        uninstall_service
        exit 0
    fi

    command -v systemctl >/dev/null 2>&1 ||
        die "systemd is required for the autostart. Without systemd run './file-sync sync' in your process manager."

    if [[ ! -f $SYNC_CONFIG ]]; then
        log "Creating the configuration: $SYNC_CONFIG"
        run cp -- "$SYNC_EXAMPLE" "$SYNC_CONFIG"
        run chmod 600 "$SYNC_CONFIG"
    else
        log "Keeping the existing configuration: $SYNC_CONFIG"
    fi

    local root
    root=$(conf_value "$SYNC_CONFIG" ROOT)
    [[ -n $root ]] || die "ROOT is missing from $SYNC_CONFIG"
    [[ $root == /* ]] || die "ROOT must be an absolute path: $root"

    log "Master folder: $root"
    run mkdir -p -- "$root"
    local -a folders=()
    mapfile -t folders < <(conf_entries "$SYNC_CONFIG" PATH | cut -f1)
    local folder
    for folder in ${folders[@]+"${folders[@]}"}; do
        run mkdir -p -- "$root/$folder"
    done
    if (( ! ${#folders[@]} )); then
        warn "No PATH lines yet: add the folders to synchronize, then run this installer again."
    fi

    local log_file
    log_file=$(conf_value "$SYNC_CONFIG" LOG_FILE)
    if [[ -n $log_file ]]; then
        run mkdir -p -- "${log_file%/*}"
    fi

    write_unit

    if (( ! DO_START )); then
        log "Installed and enabled without starting."
    elif (( DRY_RUN )); then
        log "Would start $UNIT_NAME."
    else
        run systemctl restart "$UNIT_NAME"
        log "Started. Check it with: systemctl status $UNIT_NAME --no-pager"
    fi

    cat <<EOF

Next steps:
  1. Edit the folders and the servers:  ${EDITOR:-nano} $SYNC_CONFIG
  2. Prepare each remote server:        ./setup-server.sh --from-config
  3. Verify everything:                 ./file-sync doctor
  4. Apply configuration changes:       sudo ./install.sh && sudo systemctl restart $UNIT_NAME
EOF
}

main "$@"

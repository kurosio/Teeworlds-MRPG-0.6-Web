#!/usr/bin/env bash
# Install file-sync as a systemd service: configuration file, folders and
# autostart. Safe to re-run; an existing sync.conf is never overwritten.
#
#   sudo ./install.sh                 create sync.conf (if missing), folders, service
#   sudo ./install.sh --no-start      set it up but do not start it now
#   sudo ./install.sh --dry-run       print what would be done
#   sudo ./install.sh --uninstall     stop the service, keep sync.conf and data
set -Eeuo pipefail
export LC_ALL=C
umask 022

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SYNC_CONFIG="${SYNC_CONFIG:-$SELF_DIR/sync.conf}"
SYNC_EXAMPLE="$SELF_DIR/sync.conf.example"
UNIT_NAME="${UNIT_NAME:-file-sync.service}"
UNIT_PATH="${UNIT_PATH:-/etc/systemd/system/$UNIT_NAME}"
SERVICE_USER="${SERVICE_USER:-root}"
DO_START=1
DRY_RUN=0
UNINSTALL=0

log()  { printf '[ INFO] %s\n' "$*"; }
warn() { printf '[ WARN] %s\n' "$*" >&2; }
die()  { printf '[ERROR] %s\n' "$*" >&2; exit 1; }
run()  {
    if (( DRY_RUN )); then
        printf '  + %s\n' "$*"
        return 0
    fi
    "$@"
}

usage() {
    cat <<EOF
file-sync installer

Usage: sudo $(basename "$0") [--no-start] [--dry-run] [--uninstall]

  --no-start    install and enable, do not start the service now
  --dry-run     print every change without doing it
  --uninstall   stop and remove the service (sync.conf and synchronized data stay)

The installer copies sync.conf.example to sync.conf on the first run, creates
the master folders from it, installs $UNIT_NAME and enables the autostart.
Edit sync.conf and run 'sudo ./install.sh' again to apply the changes.
EOF
}

for arg in "$@"; do
    case $arg in
        --no-start)  DO_START=0 ;;
        --dry-run)   DRY_RUN=1 ;;
        --uninstall) UNINSTALL=1 ;;
        help|-h|--help) usage; exit 0 ;;
        *) usage >&2; die "Unknown option: $arg" ;;
    esac
done

# ── settings of sync.conf (shared reader, the file is never executed) ────────
# shellcheck source=lib/conf-read.sh
source "$SELF_DIR/lib/conf-read.sh"

CONFIG_ROOT=""
CONFIG_LOG=""
PATH_ITEMS=()

read_config() {
    CONFIG_ROOT=$(conf_value "$SYNC_CONFIG" ROOT)
    CONFIG_LOG=$(conf_value "$SYNC_CONFIG" LOG_FILE)
    mapfile -t PATH_ITEMS < <(conf_entries "$SYNC_CONFIG" PATH | cut -f1)
    return 0
}

ensure_root() {
    if [[ $EUID -eq 0 ]]; then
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
    local workdir exec_start
    workdir=$SELF_DIR
    exec_start="$SELF_DIR/file-sync sync"

    log "Installing $UNIT_PATH"
    local content
    content="[Unit]
Description=file-sync: mirror folders to remote servers
Wants=network-online.target
After=network-online.target

[Service]
Type=simple
User=$SERVICE_USER
WorkingDirectory=$workdir
Environment=SYNC_CONFIG=$SYNC_CONFIG
ExecStart=$exec_start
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
    if (( ! DRY_RUN )); then
        ensure_root "$@" || true
    fi

    if (( UNINSTALL )); then
        uninstall_service
        exit 0
    fi

    command -v systemctl >/dev/null 2>&1 ||
        die "systemd is required for the autostart. On a container without systemd run './file-sync sync' in your process manager instead."

    if [[ ! -f $SYNC_CONFIG ]]; then
        log "Creating the configuration: $SYNC_CONFIG"
        run cp -- "$SYNC_EXAMPLE" "$SYNC_CONFIG"
        run chmod 600 "$SYNC_CONFIG" || true
    else
        log "Keeping the existing configuration: $SYNC_CONFIG"
    fi

    read_config
    [[ -n $CONFIG_ROOT ]] || die "ROOT is missing from $SYNC_CONFIG"
    if [[ $CONFIG_ROOT != /* ]]; then
        die "ROOT must be an absolute path: $CONFIG_ROOT"
    fi
    log "Master folder: $CONFIG_ROOT"
    run mkdir -p -- "$CONFIG_ROOT"
    local folder
    for folder in ${PATH_ITEMS[@]+"${PATH_ITEMS[@]}"}; do
        run mkdir -p -- "$CONFIG_ROOT/$folder"
    done
    if (( ! ${#PATH_ITEMS[@]} )); then
        warn "No PATH lines yet: add the folders to synchronize, then run this installer again."
    fi
    if [[ -n $CONFIG_LOG ]]; then
        run mkdir -p -- "${CONFIG_LOG%/*}"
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
  4. Apply configuration changes:       sudo ./install.sh  (then: systemctl restart $UNIT_NAME)
EOF
}

main "$@"

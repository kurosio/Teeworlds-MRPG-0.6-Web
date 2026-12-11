#!/usr/bin/env bash
# Install file-sync as a systemd service.
#
# The configuration is written to the persistent data folder of the stack, next
# to .env and tools/discord/bridge.cfg, never into this Git checkout:
#
#   <data dir>/tools/file-sync/sync.conf     (install.sh creates it once)
#
# That keeps the checkout clean, so 'tools.sh update' keeps working.
#
#   sudo ./install.sh              create the config (if missing), enable the service
#   sudo ./install.sh --create-folders   also create the local PATH folders
#   sudo ./install.sh --no-start   set it up without starting it now
#   sudo ./install.sh --dry-run    print what would be done
#   sudo ./install.sh --uninstall  stop the service, keep the config and the data
set -Eeuo pipefail
export LC_ALL=C
umask 022

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SYNC_EXAMPLE="$SELF_DIR/sync.conf.example"
UNIT_NAME=${UNIT_NAME:-file-sync.service}
UNIT_PATH=${UNIT_PATH:-/etc/systemd/system/$UNIT_NAME}
SERVICE_USER=${SERVICE_USER:-root}
SERVICE_GROUP=${SERVICE_GROUP:-}
DO_START=1
DRY_RUN=0
UNINSTALL=0
CREATE_FOLDERS=0

# shellcheck source=lib/common.sh
source "$SELF_DIR/lib/common.sh"
SYNC_CONFIG=$(resolve_sync_config)

# The key this installation uses; setup-server.sh installs its public half.
KEY_FILE=${KEY_FILE:-$HOME/.ssh/file-sync}

usage() {
    cat <<EOF
file-sync installer

Usage: sudo $(basename "$0") [--create-folders] [--no-start] [--dry-run] [--uninstall]

  --create-folders  also create the local folders listed with PATH
  --no-start        install and enable, do not start the service now
  --dry-run         print every change without doing it
  --uninstall       stop and remove the service (the config and data stay)

The configuration is kept outside this checkout, in the stack's data folder:

  $SYNC_CONFIG

The installer copies sync.conf.example there on the first run (never overwriting
an existing file), installs $UNIT_NAME with autostart and starts it. Write
nothing into this checkout: 'tools.sh update' refuses to run on a dirty one.
EOF
}

for arg in "$@"; do
    case $arg in
        --create-folders) CREATE_FOLDERS=1 ;;
        --no-start)       DO_START=0 ;;
        --dry-run)        DRY_RUN=1 ;;
        --uninstall)      UNINSTALL=1 ;;
        help|-h|--help)   usage; exit 0 ;;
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
    # Keep every path the caller resolved: root has a different HOME, and a
    # re-resolved data dir would target another installation.
    exec sudo HOME="$HOME" KEY_FILE="$KEY_FILE" SYNC_CONFIG="$SYNC_CONFIG" SERVICE_USER="$SERVICE_USER" \
        SERVICE_GROUP="$SERVICE_GROUP" UNIT_NAME="$UNIT_NAME" UNIT_PATH="$UNIT_PATH" \
        TOOLS_DATA_DIR="${TOOLS_DATA_DIR:-}" TOOLS_CODE_DIR="${TOOLS_CODE_DIR:-}" \
        bash "${BASH_SOURCE[0]}" "$@"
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
    log "Done. The configuration is still at $SYNC_CONFIG"
}

# The data folder belongs to the service user, so it can read the 0600 config and
# write the retry state; neighbouring stack folders are not touched.
ensure_data_dir() {
    local dir=${SYNC_CONFIG%/*}
    local group=${SERVICE_GROUP:-$SERVICE_USER}
    log "Data folder: $dir (owner $SERVICE_USER:$group)"
    run mkdir -p -- "$dir"
    (( DRY_RUN )) && return 0
    chown "$SERVICE_USER:$group" "$dir" 2>/dev/null ||
        warn "Could not set the owner of $dir to $SERVICE_USER:$group"
    chmod 0750 "$dir" 2>/dev/null || true
}

# Copy the example to the data folder, with ROOT pointing at the data folder.
# An existing sync.conf is never overwritten.
create_config() {
    if [[ -f $SYNC_CONFIG ]]; then
        log "Keeping the existing configuration: $SYNC_CONFIG"
        return 0
    fi
    if [[ ! -f $SYNC_EXAMPLE ]]; then
        die "Missing $SYNC_EXAMPLE: run this installer from the tools/file-sync folder."
    fi
    log "Creating the configuration: $SYNC_CONFIG"
    local tmp
    tmp=$(mktemp) || die "Cannot create a temporary file"
    sed "s|@DATA@|$(data_dir)|g" "$SYNC_EXAMPLE" >"$tmp"
    run install -m 0600 -o "$SERVICE_USER" -g "${SERVICE_GROUP:-$SERVICE_USER}" "$tmp" "$SYNC_CONFIG"
    rm -f -- "$tmp"
}

# Pin the SSH key in the configuration, once, so the service and
# setup-server.sh never disagree; a KEY_FILE line the user wrote is kept.
pin_key_in_config() {
    local existing
    existing=$(conf_value "$SYNC_CONFIG" KEY_FILE 2>/dev/null || true)
    if [[ -n $existing ]]; then
        log "SSH key from the configuration: $existing"
        KEY_FILE=$existing
        return 0
    fi
    if (( DRY_RUN )); then
        printf '  + KEY_FILE = %s → %s\n' "$KEY_FILE" "$SYNC_CONFIG"
        return 0
    fi
    printf '\n# SSH key for every server (written by install.sh).\nKEY_FILE = %s\n' "$KEY_FILE" >>"$SYNC_CONFIG" ||
        warn "Could not record KEY_FILE in $SYNC_CONFIG"
    log "SSH key written to the configuration: $KEY_FILE"
}

# Older installs kept sync.conf inside the checkout, which is exactly what this
# change removes. Move it once, keep its settings, substitute a remaining @DATA@
# placeholder and leave a clear message.
migrate_old_config() {
    local old="$SELF_DIR/sync.conf"
    [[ -f $old ]] || return 0
    [[ -f $SYNC_CONFIG ]] && return 0
    log "Moving the old configuration out of the checkout: $old → $SYNC_CONFIG"
    local tmp
    tmp=$(mktemp) || die "Cannot create a temporary file"
    sed "s|@DATA@|$(data_dir)|g" "$old" >"$tmp"
    if (( DRY_RUN )); then
        printf '  + %s → %s\n' "$old" "$SYNC_CONFIG"
        printf '  + mv %s %s.migrated\n' "$old" "$old"
    else
        install -m 0600 -o "$SERVICE_USER" -g "${SERVICE_GROUP:-$SERVICE_USER}" "$tmp" "$SYNC_CONFIG" ||
            die "Cannot write $SYNC_CONFIG"
        mv -- "$old" "$old.migrated"
    fi
    rm -f -- "$tmp"
    warn "The old file was renamed to ${old##*/}.migrated — delete it once you are happy."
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
Environment=TOOLS_DATA_DIR=$(data_dir)
Environment=FILE_SYNC_KEY=$KEY_FILE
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

    ensure_data_dir
    migrate_old_config
    create_config
    pin_key_in_config

    # A dry run only planned the file, so its ROOT is not readable yet: report
    # what it would be instead of failing with "ROOT is missing".
    local root
    root=$(conf_value "$SYNC_CONFIG" ROOT)
    if [[ -z $root ]] && (( DRY_RUN )); then
        root=$(data_dir)
        log "Would read ROOT from the configuration it just planned ($root)."
    fi
    [[ -n $root ]] || die "ROOT is missing from $SYNC_CONFIG"
    [[ $root == /* ]] || die "ROOT must be an absolute path: $root"

    # Data inside the code checkout makes it dirty and blocks 'tools.sh update'.
    if [[ -d ${root%/*} ]] && warn_if_in_checkout "ROOT" "$root"; then
        :
    fi

    log "Synchronized folders live under: $root"
    run mkdir -p -- "$root"

    local -a folders=()
    mapfile -t folders < <(conf_entries "$SYNC_CONFIG" PATH | cut -f1)
    if (( ! ${#folders[@]} )); then
        warn "No PATH lines yet: add the folders to synchronize, then run this installer again."
    elif (( CREATE_FOLDERS )); then
        local folder
        for folder in "${folders[@]}"; do
            run mkdir -p -- "$root/$folder"
        done
    else
        log "Local folders are not created here (use --create-folders); a missing one is reported by 'file-sync doctor'."
    fi

    # The log path is the service user's to write; a failure here is reported by
    # 'file-sync doctor' and never stops the service (the journal keeps everything).
    local log_file
    log_file=$(conf_value "$SYNC_CONFIG" LOG_FILE)
    if [[ -n $log_file ]]; then
        run mkdir -p -- "${log_file%/*}"
        (( DRY_RUN )) || chown "$SERVICE_USER:${SERVICE_GROUP:-$SERVICE_USER}" "${log_file%/*}" 2>/dev/null ||
            warn "Could not hand ${log_file%/*} to $SERVICE_USER; 'file-sync doctor' reports it."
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

    # One short summary; the caller prints this block unchanged.
    cat <<EOF

The configuration is data, not code:
  $SYNC_CONFIG

Next steps:
  1. Edit the folders and the servers:  ${EDITOR:-nano} $SYNC_CONFIG
  2. Prepare each remote server:        sudo $SELF_DIR/setup-server.sh --from-config
  3. Verify everything:                 sudo $SELF_DIR/file-sync doctor
  4. After editing, apply it:           sudo $SELF_DIR/install.sh && sudo systemctl restart $UNIT_NAME
EOF
}

main "$@"

#!/usr/bin/env bash
# Read-only output: usage, config, status and the doctor.
# Sourced by file-sync; never executed.

print_usage() {
    cat <<EOF
file-sync $SYNC_VERSION — keep folders identical on this machine and on servers.

Usage: $(basename "$0") [--config FILE] [--dry-run] [--verbose] <command>

Commands:
  sync          keep synchronizing forever (the systemd service runs this)
  once          one pass, then exit
  status        configuration, targets, file counts and the last log lines
  doctor        check this host, the folders and every target
  test          run the offline regression tests
  config        effective settings
  help          this text

The machine that runs this command holds the master copy. Folders and servers
are listed in sync.conf next to this script; see sync.conf.example and README.md.
EOF
}

show_config() {
    printf 'Configuration: %s\n' "$SYNC_CONFIG"
    printf 'Data dir:      %s\n' "$(data_dir)"
    printf 'Utility data:  %s\n' "$(data_dir)/tools/file-sync"
    printf 'Utility (code): %s\n' "$SELF_DIR"
    printf 'ROOT:          %s\n' "$ROOT"
    printf 'MODE:          %s\n' "$MODE"
    printf 'DELETE:        %s\n' "$DELETE"$'\n'"PRUNE_DIRS:    $PRUNE_DIRS"$'\n'"CHECKSUM:      $CHECKSUM"
    printf 'INTERVAL:      %s s\n' "$INTERVAL"
    printf 'RETRIES:       %s x %s s\n' "$RETRIES" "$RETRY_DELAY"
    printf 'LOG_FILE:      %s\n' "${LOG_FILE:-stderr only (the journal)}"
    printf 'MAX_LOG_SIZE:  %s\n' "$MAX_LOG_SIZE"
    printf 'LOCK_FILE:     %s\n' "${LOCK_FILE:-the system temporary directory}"
    printf 'EXCLUDES:      %s\n' "${EXCLUDES[*]}"
    printf 'INCLUDES:      %s\n' "${INCLUDES[*]:-everything}"
    printf 'SSH_OPTIONS:   %s\n' "${SSH_OPTIONS[*]}"

    printf '\nFolders (relative to ROOT):\n'
    local folder
    for folder in "${PATH_ITEMS[@]}"; do
        printf '  %-28s %s\n' "$folder" "$(resolve_folder "$folder")"
    done

    printf '\nTargets:\n'
    local idx
    for idx in "${!T_NAME[@]}"; do
        local tuning=""
        [[ -n ${T_TIMEOUT[idx]:-} ]] && tuning+=" timeout ${T_TIMEOUT[idx]}s"
        [[ -n ${T_RETRIES[idx]:-} ]] && tuning+=" retries ${T_RETRIES[idx]}"
        [[ -n ${T_RETRY_DELAY[idx]:-} ]] && tuning+=" delay ${T_RETRY_DELAY[idx]}s"
        printf '  %-12s %-34s parent %s%s\n' "${T_NAME[idx]}" "$(target_label "$idx")" "${T_PARENT[idx]}" "$tuning"
    done
}

# Count the files of one folder on one node; fails when it cannot be read.
count_files() {
    local idx=$1 folder=$2 tmp
    tmp=$(mktemp) || return 1
    if build_manifest "$idx" "$(target_folder "${T_PARENT[idx]}" "$folder")" "$tmp" 2>/dev/null; then
        manifest_count "$tmp"
        rm -f -- "$tmp"
        return 0
    fi
    rm -f -- "$tmp"
    return 1
}

count_files_local() {
    local folder=$1 tmp
    tmp=$(mktemp) || return 1
    manifest_local "$(resolve_folder "$folder")" "$tmp" || { rm -f -- "$tmp"; return 1; }
    manifest_count "$tmp"
    rm -f -- "$tmp"
}

show_status() {
    printf 'Configuration: %s  (details: %s config)\n' "$SYNC_CONFIG" "$(basename "$0")"

    printf '\nMaster folders:\n'
    local folder count
    for folder in "${PATH_ITEMS[@]}"; do
        if [[ -d $(resolve_folder "$folder") ]] && count=$(count_files_local "$folder"); then
            printf '  %-28s %s file(s)\n' "$folder" "$count"
        else
            printf '  %-28s MISSING (%s)\n' "$folder" "$(resolve_folder "$folder")"
        fi
    done

    printf '\nTargets:\n'
    local idx state
    for idx in "${!T_NAME[@]}"; do
        if target_ssh "$idx"; then
            if ssh_probe "$idx" true >/dev/null 2>&1; then
                state=reachable
            else
                state=UNREACHABLE
            fi
        elif [[ -d ${T_PARENT[idx]} ]]; then
            state=ok
        else
            state="folder not created yet"
        fi
        printf '  %-12s %-20s' "${T_NAME[idx]}" "$state"
        if [[ $state == reachable || $state == ok ]]; then
            for folder in "${PATH_ITEMS[@]}"; do
                if count=$(count_files "$idx" "$folder"); then
                    printf ' %s=%s' "$folder" "$count"
                else
                    printf ' %s=?' "$folder"
                fi
            done
        fi
        printf '\n'
    done

    local pending
    pending=$(state_list)
    if [[ -n $pending ]]; then
        printf '\nWaiting for a retry:\n'
        while IFS=$'\t' read -r _target dir failures next note; do
            [[ -n $_target ]] || continue
            printf '  %-12s %-28s failure %s, retry at %s%s\n' \
                "$_target" "$dir" "$failures" \
                "$(date -d "@$next" '+%F %T' 2>/dev/null || printf '%s' "$next")" \
                "${note:+ — $note}"
        done <<<"$pending"
    fi

    printf '\nService:\n'
    if command -v systemctl >/dev/null 2>&1; then
        local unit_active unit_enabled
        unit_active=$(systemctl is-active file-sync.service 2>/dev/null || true)
        unit_enabled=$(systemctl is-enabled file-sync.service 2>/dev/null || true)
        printf '  unit:     %s (%s)\n' "${unit_active:-unknown}" "${unit_enabled:-unknown}"
    else
        printf '  unit:     systemd is not available on this host\n'
    fi
    if [[ -n $LOG_FILE && -f $LOG_FILE ]]; then
        printf '\nLast log lines (%s):\n' "$LOG_FILE"
        tail -n 15 -- "$LOG_FILE" | sed 's/^/  /'
    fi
}

run_doctor() {
    local failures=0
    doctor_ok()   { printf '[ OK ] %s\n' "$*"; }
    doctor_bad()  { printf '[FAIL] %s\n' "$*"; failures=$((failures + 1)); }
    doctor_note() { printf '[INFO] %s\n' "$*"; }

    printf '══════ file-sync doctor ══════\n\nHost:\n'
    local cmd
    for cmd in find tar mktemp flock stat awk sed sort sha256sum xargs sh; do
        if command -v "$cmd" >/dev/null 2>&1; then
            doctor_ok "command: $cmd"
        else
            doctor_bad "command missing: $cmd"
        fi
    done
    if find . -maxdepth 0 -printf '' >/dev/null 2>&1; then
        doctor_ok "find supports -printf (GNU findutils)"
    else
        doctor_bad "find does not support -printf (BusyBox find is not enough)"
    fi
    if [[ -n $LOG_FILE ]]; then
        if mkdir -p -- "${LOG_FILE%/*}" 2>/dev/null && [[ -w ${LOG_FILE%/*} ]]; then
            doctor_ok "log directory: ${LOG_FILE%/*}"
        else
            doctor_bad "log directory is not writable: ${LOG_FILE%/*}"
        fi
    else
        doctor_note "LOG_FILE is empty: output goes to the journal (journalctl -u file-sync)"
    fi

    printf '\nConfiguration:\n'
    if [[ -d $(data_dir)/tools ]]; then
        doctor_ok "utility data folder, prepared by tools.sh: $(data_dir)/tools"
    else
        doctor_note "no utility data folder yet: 'sudo ./tools.sh prepare' (or this installer) creates it"
    fi
    if [[ -f $SYNC_CONFIG ]]; then
        doctor_ok "configuration: $SYNC_CONFIG"
    else
        doctor_bad "configuration missing: $SYNC_CONFIG — run sudo ./install.sh"
    fi
    if [[ ! -f $SYNC_CONFIG ]] && [[ -f $SELF_DIR/sync.conf ]]; then
        doctor_bad "an old sync.conf is still inside the checkout: $SELF_DIR/sync.conf — run sudo ./install.sh to move it out"
    fi
    if warn_if_in_checkout "ROOT" "$ROOT" 2>/dev/null; then
        doctor_ok "ROOT is outside the Git checkout: $ROOT"
    else
        doctor_bad "ROOT is inside the Git checkout, so 'tools.sh update' will refuse to run: $ROOT — set ROOT = $(data_dir) in $SYNC_CONFIG"
    fi

    printf '\nMaster folders:\n'
    local folder
    for folder in "${PATH_ITEMS[@]}"; do
        if [[ -d $(resolve_folder "$folder") ]]; then
            doctor_ok "$folder → $(resolve_folder "$folder")"
        else
            doctor_bad "$folder is missing: $(resolve_folder "$folder")"
        fi
    done

    printf '\nTargets:\n'
    local idx missing count
    for idx in "${!T_NAME[@]}"; do
        local name=${T_NAME[idx]}
        if target_ssh "$idx"; then
            if ! ssh_probe "$idx" true >/dev/null 2>&1; then
                doctor_bad "$name: no SSH login to $(target_label "$idx") — run ./setup-server.sh $name"
                continue
            fi
            doctor_ok "$name: SSH login to $(target_label "$idx") works"
            missing=$(missing_remote_commands "$idx")
            if [[ -z $missing ]]; then
                doctor_ok "$name: remote tools present: $(remote_required_commands)"
            else
                doctor_bad "$name: remote commands missing: $missing — run ./setup-server.sh $name"
            fi
        elif [[ -d ${T_PARENT[idx]} ]]; then
            doctor_ok "$name: local mirror folder: ${T_PARENT[idx]}"
        else
            doctor_note "$name: local mirror folder will be created: ${T_PARENT[idx]}"
        fi
        for folder in "${PATH_ITEMS[@]}"; do
            if count=$(count_files "$idx" "$folder"); then
                doctor_ok "$name/$folder: $count file(s) on the target"
            else
                doctor_bad "$name/$folder: the target folder is not readable"
            fi
        done
    done

    printf '\n'
    if (( failures )); then
        printf '%d problem(s) found.\n' "$failures"
        return 1
    fi
    printf 'No problems found.\n'
    return 0
}

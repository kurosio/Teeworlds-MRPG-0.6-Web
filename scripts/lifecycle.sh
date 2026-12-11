#!/usr/bin/env bash
# Stack lifecycle: start, stop, update and uninstall.
# Sourced by tools.sh; this file is not a standalone command.

start_tools() {
    print_header "START TOOLS"

    if tools_unit_present; then
        ensure_tools_docker || { tools_failure_with_diagnostics "Docker is not available: the tools stack cannot start."; return 1; }
        preflight_tools_stack || { tools_diagnostics; return 1; }
        tools_start_unit || { tools_failure_with_diagnostics "Tools service did not start."; return 1; }
        log "Tools service started."
        tools_service_report
        return 0
    fi

    if has_systemd; then
        log "No systemd unit yet — starting the containers directly. For autostart run: sudo $0 install"
    fi
    ensure_tools_docker || { warn "Docker is not available: the tools stack cannot start."; return 1; }
    prepare_tools_stack || return 1
    tools_recovery_run_compose --build || { tools_failure_with_diagnostics "The tools stack did not start."; return 1; }
    tools_service_report
}

stop_tools() {
    print_header "STOP TOOLS"

    if tools_unit_present; then
        if ! run_sudo systemctl stop "$TOOLS_SERVICE_NAME"; then
            tools_failure_with_diagnostics "Tools service could not be stopped."
            return 1
        fi
        log "Tools service stopped."
        return 0
    fi

    if docker_available; then
        # Stop/remove only services defined by this Compose file; volumes and
        # orphan containers belonging to user-added services are left untouched.
        if ! compose_tools down; then
            tools_failure_with_diagnostics "Tools containers could not be stopped."
            return 1
        fi
        log "Tools containers stopped (the data and orphan services are kept)."
    else
        warn "Docker is not available: nothing to stop."
    fi
}

restart_tools() {
    print_header "RESTART TOOLS"

    if tools_unit_present; then
        if ! ensure_tools_docker; then
            tools_failure_with_diagnostics "Docker is not available: the tools stack cannot restart."
            return 1
        fi
        preflight_tools_stack || { tools_diagnostics; return 1; }
        if ! tools_restart_unit; then
            warn "Tools service restart failed; trying a start without running another stop action."
            if tools_start_unit; then
                warn "The existing service recovered, but the restart command failed."
                tools_service_report
            else
                tools_failure_with_diagnostics "Tools service could not be restarted or recovered."
            fi
            return 1
        fi
        log "Tools service restarted."
        tools_service_report
        return 0
    fi

    # Compose up starts stopped containers and recreates changed ones.
    start_tools
}

toggle_tools() {
    local running=0
    if tools_unit_present; then
        tools_service_is_active && running=1
    elif docker_available && stack_exists; then
        running=1
    fi

    if [[ "$running" == "1" ]]; then
        stop_tools
    else
        start_tools
    fi
}

status_tools() {
    print_header "TOOLS STATUS"

    show_tools_urls
    if tools_unit_present; then
        run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager || true
        echo
    fi
    if docker_available; then
        compose_tools ps -a || true
    else
        echo "Docker is not available."
    fi
}

# Reconcile services while preserving user-edited Zoraxy routes.
restart_zoraxy() {
    print_header "RESTART ZORAXY GATEWAY"
    ensure_tools_docker || return 1
    prepare_tools_stack || return 1
    if ! tools_recovery_run_compose; then
        tools_failure_with_diagnostics "The gateway stack could not be reconciled."
        return 1
    fi
    show_tools_urls
}

# Reset only Zoraxy accounts while stopped; keep routes, certificates and settings.
zoraxy_admin_reset() {
    print_header "RESET THE ZORAXY ADMINISTRATOR ACCOUNT"
    ensure_tools_docker || return 1
    if ! stack_exists; then
        warn "The tools stack is not running: 'sudo $0 start' first."
        return 1
    fi
    warn "Every Zoraxy login is removed. Routes, certificates and settings are kept."
    warn "The next visit of the management UI creates a new administrator."

    local answer=""
    if [[ -t 0 ]]; then
        read -r -p "Continue? [y/N] " answer || answer="n"
        case "$answer" in
            y|Y|yes|YES) ;;
            *) log "Cancelled."; return 0 ;;
        esac
    else
        warn "Refusing to reset Zoraxy accounts without an interactive confirmation. Run '$0 zoraxy-admin-reset' in a terminal."
        return 1
    fi

    log "Stopping the gateway..."
    if ! compose_tools stop zoraxy; then
        tools_failure_with_diagnostics "Could not stop Zoraxy for the account reset."
        return 1
    fi

    # The image's entry point is replaced: the reset has to run the binary.
    if ! compose_tools run --rm --no-deps --entrypoint zoraxy zoraxy -reset_ac; then
        warn "The reset failed; restoring the gateway without changing routes or certificates."
        restart_zoraxy || warn "The reset failed and the gateway could not be restored."
        return 1
    fi

    if ! restart_zoraxy; then
        warn "Zoraxy accounts were reset, but the gateway did not recover."
        return 1
    fi
    log "Zoraxy logins were removed."
    zoraxy_admin_report
}

logs_tools() {
    print_header "TOOLS LOGS"

    if tools_unit_present; then
        run_sudo journalctl -u "$TOOLS_SERVICE_NAME" -n 50 --no-pager || true
        echo
        echo "--- $TOOLS_LOG_FILE (last 50 lines) ---"
        run_sudo tail -n 50 "$TOOLS_LOG_FILE" 2>/dev/null || true
        echo
    fi

    print_header "TOOLS CONTAINERS"
    if docker_available; then
        compose_tools logs --tail=100 "$@" || true
    else
        echo "Docker is not available."
    fi
}

rebuild_and_restart_tools() {
    local sync_checked=0 prepare=0 argument
    for argument in "$@"; do
        case "$argument" in
            --sync-checked) sync_checked=1 ;;
            --prepare) prepare=1 ;;
            *) die "Unknown internal rebuild_and_restart_tools option: $argument" ;;
        esac
    done
    if (( sync_checked == 0 )); then
        guard_update_config || return 1
    fi

    if tools_unit_present; then
        check_tools_log_dir || return 1
    fi

    print_header "REBUILD AND RESTART TOOLS (DOCKER)"
    if ! ensure_tools_docker; then
        warn "Docker is not available: the tools stack is not updated."
        return 1
    fi
    if (( prepare )); then
        prepare_tools_stack || return 1
    fi
    preflight_tools_stack || return 1
    tools_recovery_begin || return 1

    if ! tools_pull_and_build_images || ! tools_activate_stack; then
        warn "The rebuilt stack did not become healthy; restoring its previous images and state."
        tools_recovery_restore_stack 1 || true
        tools_diagnostics
        return 1
    fi

    tools_recovery_discard
    tools_service_report
}

update_tools_head() {
    git -C "$WEB_TOOLS_DIR" rev-parse --verify HEAD 2>/dev/null
}

rollback_tools_head() {
    local revision="$1" current changes
    [[ -n "$revision" ]] || return 0
    current="$(update_tools_head)" || { warn "Cannot inspect Git HEAD during rollback; source files were left untouched."; return 1; }
    [[ "$current" == "$revision" ]] && return 0

    if ! changes="$(git -C "$WEB_TOOLS_DIR" status --porcelain --untracked-files=normal 2>&1)"; then
        warn "Cannot verify the Git worktree during rollback; source files were left untouched."
        warn "$changes"
        return 1
    fi
    if [[ -n "$changes" ]]; then
        warn "The Git worktree changed during Update; refusing to reset it automatically."
        git -C "$WEB_TOOLS_DIR" status --short >&2 || true
        return 1
    fi
    if ! git -C "$WEB_TOOLS_DIR" reset --hard "$revision"; then
        warn "Could not restore the previous Git revision $revision."
        return 1
    fi
    log "Restored the repository to its pre-update revision $revision."
}

rollback_tools_update() {
    local revision="$1" message="$2" source_safe=1
    if ! rollback_tools_head "$revision"; then
        source_safe=0
    fi
    warn "$message"
    tools_recovery_restore_stack "$source_safe" || true
    tools_diagnostics
    return 1
}

update_tools() {
    print_header "UPDATE TOOLS STACK"

    guard_update_config || return 1
    if tools_unit_present; then
        check_tools_log_dir || return 1
    fi
    if ! ensure_tools_docker; then
        warn "Docker is not available: the source and running stack were not updated."
        return 1
    fi
    if tools_unit_present; then tools_migrate_unit_checkout || return 1; fi
    preflight_tools_stack || { tools_diagnostics; return 1; }

    local previous_revision="" current_revision=""
    if [[ "$SKIP_GIT_PULL" != "1" ]] && command -v git >/dev/null 2>&1 &&
        git -C "$WEB_TOOLS_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        previous_revision="$(update_tools_head)" || return 1
    fi
    tools_recovery_begin || return 1

    if ! update_tools_git; then
        current_revision="$(update_tools_head 2>/dev/null || true)"
        if [[ -n "$previous_revision" && "$current_revision" != "$previous_revision" ]]; then
            rollback_tools_update "$previous_revision" "Git update failed after moving the checkout; attempting to restore the previous release."
        else
            tools_recovery_discard
        fi
        return 1
    fi

    # Prepare never fills a folder: after an update the data of every utility
    # exists (configuration included) and nothing is synchronized yet.
    if ! tools_prepare_utility_data; then
        rollback_tools_update "$previous_revision" "The utility data folders could not be prepared; reverting the source and container images."
        return 1
    fi
    if ! preflight_tools_stack; then
        rollback_tools_update "$previous_revision" "Updated configuration failed preflight; reverting the source and container images."
        return 1
    fi
    if ! tools_pull_and_build_images || ! tools_activate_stack; then
        rollback_tools_update "$previous_revision" "The updated stack did not become healthy; reverting the source and container images."
        return 1
    fi

    tools_recovery_discard
    log "Tools update completed."
    tools_report_file_sync
    tools_service_report
    if tools_unit_present; then
        tools_doctor || true
    fi
}

# One command for the whole file-sync utility: data (the configuration, which
# 'prepare'/'update' already keep), autostart (systemd, enabled) and a check.
# install.sh stays the full installer; this only calls it without a prompt, so a
# second run repairs instead of duplicating anything.
# The file-sync configuration is data with mode 0600 owned by the service user, so
# an unprivileged run cannot read it directly; read it through sudo in that case.
file_sync_config_text() {
    if [[ -r $FILE_SYNC_CONFIG ]]; then
        cat -- "$FILE_SYNC_CONFIG"
    else
        sudo cat -- "$FILE_SYNC_CONFIG"
    fi
}

# One value of the configuration, e.g. INTERVAL; empty when it is not set.
file_sync_setting() {
    local key=$1 text
    text=$(file_sync_config_text 2>/dev/null) || return 0
    awk -v key="$key" '
        { line = $0; sub(/#.*/, "", line) }
        line ~ "^[[:space:]]*" key "[[:space:]]*=" {
            sub("^[[:space:]]*" key "[[:space:]]*=[[:space:]]*", "", line)
            gsub(/^[[:space:]]+|[[:space:]]+$/, "", line); print line; exit
        }' <<<"$text"
}

# The defaults of sync.conf, so the report never prints a placeholder.
FILE_SYNC_DEFAULT_INTERVAL=60

quick_install_file_sync() {
    print_header "FILE-SYNC: INSTALL AND AUTOSTART"

    local dir="$WEB_TOOLS_DIR/tools/file-sync"
    [[ -x $dir/install.sh ]] || { warn "file-sync installer not found: $dir/install.sh"; return 1; }

    # The configuration and the utility data folder come from the same rule as
    # every other utility; the installer never overwrites an existing file.
    if ! tools_prepare_utility_data; then
        warn "Cannot prepare the file-sync data folder."
        return 1
    fi
    log "Configuration: $FILE_SYNC_CONFIG"

    local -a args=(--create-folders)
    if [[ ${TOOLS_NO_SYSTEMD:-0} == 1 ]] || ! command -v systemctl >/dev/null 2>&1; then
        args+=(--no-start)
        warn "No systemd here: the configuration is ready, but there is no autostart."
        warn "Run it under your own process manager: $dir/file-sync sync"
    fi

    # install.sh re-runs itself with sudo when it is not root. It gets the paths
    # this run resolved, so root never picks a different installation.
    local output
    if ! output=$(SYNC_CONFIG="$FILE_SYNC_CONFIG" TOOLS_DATA_DIR="$TOOLS_DATA_DIR" \
        TOOLS_CODE_DIR="$TOOLS_CODE_DIR" bash "$dir/install.sh" "${args[@]}" 2>&1); then
        printf '%s\n' "$output" >&2
        warn "file-sync installation failed."
        return 1
    fi
    # The installer's summary is already short; print it as it is.
    printf '%s\n' "$output"

    if command -v systemctl >/dev/null 2>&1 && [[ ${TOOLS_NO_SYSTEMD:-0} != 1 ]]; then
        # Autostart is what makes it survive a reboot; report it, do not assume it.
        local interval
        interval=$(file_sync_setting INTERVAL)
        interval=${interval:-$FILE_SYNC_DEFAULT_INTERVAL}
        if systemctl is-enabled --quiet file-sync.service 2>/dev/null; then
            log "Autostart: enabled (file-sync.service), one pass every ${interval}s."
        else
            warn "Autostart is NOT enabled: check 'systemctl status file-sync.service'."
        fi
        systemctl is-active --quiet file-sync.service 2>/dev/null ||
            warn "The service is not running yet: journalctl -u file-sync -n 20"
    fi

    log "Next: edit $FILE_SYNC_CONFIG; 'sudo $WEB_TOOLS_DIR/tools.sh file-sync status' shows the state."
    log "Full check: sudo $FILE_SYNC_BIN doctor"
    return 0
}

# Read-only state of the utility: configuration, autostart and the last check.
file_sync_status() {
    print_header "FILE-SYNC STATUS"

    printf 'Configuration: %s\n' "$FILE_SYNC_CONFIG"
    if [[ -f $FILE_SYNC_CONFIG ]]; then
        printf 'Utility data:  %s\n' "$FILE_SYNC_DATA_DIR"
        # The file is 0600 for the service; an unprivileged run reads it via sudo.
        local config_text
        config_text=$(file_sync_config_text 2>/dev/null || true)
        printf 'Folders:\n'
        grep -E '^[[:space:]]*PATH[[:space:]]*=' <<<"$config_text" | sed 's/^/  /' || true
        printf 'Servers:\n'
        grep -E '^[[:space:]]*TARGET[[:space:]]*=' <<<"$config_text" | sed 's/^/  /' || true
    else
        warn "No configuration yet: run 'sudo $WEB_TOOLS_DIR/tools.sh file-sync install' (or 'prepare')."
        return 1
    fi

    if ! command -v systemctl >/dev/null 2>&1; then
        warn "No systemd: the utility runs only while '$WEB_TOOLS_DIR/tools/file-sync/file-sync sync' does."
        return 0
    fi
    if ! systemctl list-unit-files file-sync.service 2>/dev/null | grep -q '^file-sync\.service'; then
        warn "Not installed: run 'sudo $WEB_TOOLS_DIR/tools.sh file-sync install' to add the service and its autostart."
        return 0
    fi

    if systemctl is-enabled --quiet file-sync.service 2>/dev/null; then
        local interval
        interval=$(file_sync_setting INTERVAL)
        log "Autostart: enabled at boot (WantedBy=multi-user.target), one pass every ${interval:-$FILE_SYNC_DEFAULT_INTERVAL}s"
    else
        local state
        state=$(systemctl is-enabled file-sync.service 2>&1 | head -1 || true)
        warn "Autostart: ${state:-not enabled} — fix it with: sudo $WEB_TOOLS_DIR/tools.sh file-sync install"
    fi
    if systemctl is-active --quiet file-sync.service; then
        log "Service: active"
    else
        warn "Service: not running"
    fi

    if [[ ! -x $FILE_SYNC_BIN ]]; then
        return 0
    fi
    log "Detailed status (the tool in $FILE_SYNC_BIN):"
    ( cd "${FILE_SYNC_BIN%/*}" && SYNC_CONFIG="$FILE_SYNC_CONFIG" ./file-sync status ) || true
    return 0
}

update_tools_git() {
    print_header "UPDATE GIT REPOSITORY"

    if [[ "$SKIP_GIT_PULL" == "1" ]]; then
        log "Git pull skipped (SKIP_GIT_PULL=1)."
        return 0
    fi
    if ! command -v git >/dev/null 2>&1 || ! git -C "$WEB_TOOLS_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        warn "Not a git checkout: $WEB_TOOLS_DIR — skipping the pull."
        return 0
    fi

    local changes
    if ! changes="$(git -C "$WEB_TOOLS_DIR" status --porcelain --untracked-files=normal 2>&1)"; then
        warn "Cannot check the Git worktree in $WEB_TOOLS_DIR; refusing to update."
        warn "$changes"
        return 1
    fi
    if [[ -n "$changes" ]]; then
        warn "Update aborted: local tracked or untracked changes are present in $WEB_TOOLS_DIR."
        git -C "$WEB_TOOLS_DIR" status --short >&2 || true
        warn "Commit or stash the changes first, or set SKIP_GIT_PULL=1 to rebuild the current checkout."
        return 1
    fi
    # The deployment checkout is code-only and must remain a straight-line
    # history. --ff-only never creates a merge commit or leaves conflict markers;
    # divergent histories stop here without touching the worktree.
    if ! git -C "$WEB_TOOLS_DIR" pull --ff-only; then
        warn "Fast-forward update failed in $WEB_TOOLS_DIR. No merge was attempted and no conflict was created. Check the upstream/branch and Git connectivity, then retry '$0 update'."
        return 1
    fi
}

install_tools() {
    if has_systemd; then
        install_tools_unit
    else
        log "No systemd detected (or TOOLS_NO_SYSTEMD=1): no autostart unit — the containers are started directly."
        rebuild_and_restart_tools --prepare
    fi
}

uninstall_tools() {
    print_header "UNINSTALL TOOLS SERVICE"

    if ! docker_available; then
        tools_failure_with_diagnostics "Docker is unavailable; refusing to partially uninstall the stack. No service or data files were changed."
        return 1
    fi

    local unit_file_present=0
    # Remove an existing autostart unit even with --no-systemd.
    if [[ -e "$TOOLS_SERVICE_UNIT_PATH" || -L "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        stop_and_disable_unit "$TOOLS_SERVICE_NAME" || return 1
        unit_file_present=1
    fi

    # Do not remove containers for user-added/orphan services or any volume.
    if ! compose_tools down; then
        tools_failure_with_diagnostics "The tools containers could not be removed; persistent data was kept."
        return 1
    fi

    if (( unit_file_present )); then
        run_sudo rm -f -- "$TOOLS_SERVICE_UNIT_PATH" || {
            tools_failure_with_diagnostics "Could not remove the systemd unit: $TOOLS_SERVICE_UNIT_PATH"
            return 1
        }
        if ! run_sudo systemctl daemon-reload; then
            tools_failure_with_diagnostics "systemctl daemon-reload failed after removing the unit."
            return 1
        fi
        log "Systemd unit removed: $TOOLS_SERVICE_UNIT_PATH"
    fi

    log "The tools stack is uninstalled. Data is kept: $TOOLS_ENV_FILE, $BRIDGE_CFG,"
    log "$TOOLS_DATA_DIR/editor-studio and the Docker volumes. Full volume removal: 'sudo $TOOLS_CODE_DIR/tools.sh compose down -v'."
}

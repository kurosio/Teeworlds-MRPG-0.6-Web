#!/usr/bin/env bash
# Stack lifecycle: start, stop, update and uninstall.
# Sourced by tools.sh; this file is not a standalone command.

start_tools() {
    print_header "START TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        # systemd needs the log directory before it opens the append: target.
        ensure_tools_log_dir || warn "The log directory is missing: the service may fail to start."
        if run_sudo systemctl start "$TOOLS_SERVICE_NAME"; then
            log "Tools service started."
            tools_service_report
            return 0
        fi
        warn "Tools service did not start."
        tools_diagnostics
        return 1
    fi

    if has_systemd; then
        log "No systemd unit yet — starting the containers directly. For autostart run: sudo $0 install"
    fi
    ensure_docker || { warn "Docker is not available: the tools stack cannot start."; return 1; }
    require_docker
    prepare_tools_stack || return 1
    if ! compose_up_core --build; then
        warn "The tools stack did not start."
        tools_diagnostics
        return 1
    fi
    tools_service_report
}

stop_tools() {
    print_header "STOP TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo systemctl stop "$TOOLS_SERVICE_NAME"
        log "Tools service stopped."
        return 0
    fi

    if docker_available; then
        # Stop/remove only services defined by this Compose file. Any orphan
        # containers belonging to user-added services are left untouched.
        compose_tools down
        log "Tools containers stopped (the data and orphan services are kept)."
    else
        warn "Docker is not available: nothing to stop."
    fi
}

restart_tools() {
    print_header "RESTART TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        ensure_tools_log_dir || warn "The log directory is missing: the service may fail to start."
        if ! run_sudo systemctl restart "$TOOLS_SERVICE_NAME"; then
            warn "Tools service restart failed."
            tools_diagnostics
            return 1
        fi
        log "Tools service restarted."
        tools_service_report
        return 0
    fi

    # "docker compose up" is idempotent: it starts what is down and recreates
    # what changed, which is exactly a restart here.
    start_tools
}

toggle_tools() {
    local running=0
    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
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
    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager || true
        echo
    fi
    if docker_available; then
        compose_tools ps -a || true
    else
        echo "Docker is not available."
    fi
}

# Reconcile the Compose services. The Zoraxy entrypoint creates its default
# route when absent and preserves user edits to existing route files.
restart_zoraxy() {
    print_header "RESTART ZORAXY GATEWAY"
    require_docker
    prepare_tools_stack || return 1
    compose_up_core || return 1
    show_tools_urls
}

# Zoraxy has no default account: the first visit of the management UI opens the
# Account Setup page, where the administrator username AND password are chosen.
# There is no reset in the web UI, so the account table is dropped with the
# binary's own -reset_ac flag; the next visit creates a new account. Routing,
# certificates and everything else in zoraxy/config survive.
# Drops the Zoraxy account table with the binary's own flag. The database is a
# bolt file that the running process locks, so the gateway is stopped for the
# few seconds the reset takes.
zoraxy_admin_reset() {
    print_header "RESET THE ZORAXY ADMINISTRATOR ACCOUNT"
    require_docker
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
    compose_tools stop zoraxy >/dev/null 2>&1 || true

    # The image's entry point is replaced: the reset has to run the binary.
    if ! compose_tools run --rm --no-deps --entrypoint zoraxy zoraxy -reset_ac; then
        warn "The reset failed: see the output above ('sudo $0 logs zoraxy')."
        warn "The gateway is stopped; 'sudo $0 start' brings it back."
        return 1
    fi

    restart_zoraxy
    log "Zoraxy logins were removed."
    zoraxy_admin_report
}

logs_tools() {
    print_header "TOOLS LOGS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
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
    print_header "REBUILD AND RESTART TOOLS (DOCKER)"

    if ! ensure_docker; then
        warn "Docker is not available: the tools stack is not updated."
        return 1
    fi
    require_docker
    prepare_tools_stack || return 1
    pull_tools_images || return 1

    if has_systemd; then
        # Recreate the unit as well: it may predate this version of tools.sh.
        install_tools_unit
        return 0
    fi

    if ! build_tools_images; then
        warn "The tools stack was not updated."
        return 1
    fi
    if ! compose_up_core; then
        warn "The tools stack did not start after the rebuild."
        tools_diagnostics
        return 1
    fi
    tools_service_report
}

update_tools() {
    print_header "UPDATE TOOLS STACK"

    update_tools_git || return 1
    rebuild_and_restart_tools || return 1

    log "Tools update completed."
    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        tools_doctor || true
    fi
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
    if [[ -n "$(git -C "$WEB_TOOLS_DIR" status --porcelain 2>/dev/null)" ]]; then
        warn "Local changes in $WEB_TOOLS_DIR — the update may fail; commit or stash them first."
    fi
    if ! git -C "$WEB_TOOLS_DIR" pull --ff-only; then
        die "git pull failed in $WEB_TOOLS_DIR: resolve it manually, then run '$0 update' again."
    fi
}

install_tools() {
    if has_systemd; then
        install_tools_unit
    else
        log "No systemd detected (or TOOLS_NO_SYSTEMD=1): no autostart unit — the containers are started directly."
        rebuild_and_restart_tools
    fi
}

uninstall_tools() {
    print_header "UNINSTALL TOOLS SERVICE"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        stop_and_disable_unit "$TOOLS_SERVICE_NAME"
        run_sudo rm -f "$TOOLS_SERVICE_UNIT_PATH"
        run_sudo systemctl daemon-reload || true
        log "Systemd unit removed: $TOOLS_SERVICE_UNIT_PATH"
    fi

    if docker_available; then
        # Do not remove containers for user-added/orphan services in the project.
        compose_tools down || true
    fi

    log "The tools stack is uninstalled. Data is kept: $TOOLS_ENV_FILE, $BRIDGE_CFG,"
    log "editor-studio/data and the Docker volumes. Full removal: 'docker compose down -v' in $WEB_TOOLS_DIR."
}

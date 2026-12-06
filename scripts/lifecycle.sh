#!/usr/bin/env bash
# Stack lifecycle: start, stop, update and uninstall.
# Sourced by tools.sh; this file is not a standalone command.

start_tools() {
    print_header "START TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        # systemd needs the log directory before it opens the append: target.
        ensure_tools_log_dir || warn "The log directory is missing: the service may fail to set up standard output."
        ensure_unit_log_dir || true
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
        compose_tools down --remove-orphans
        log "Tools containers stopped (the data is kept)."
    else
        warn "Docker is not available: nothing to stop."
    fi
}

restart_tools() {
    print_header "RESTART TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        ensure_tools_log_dir || warn "The log directory is missing: the service may fail to set up standard output."
        ensure_unit_log_dir || true
        if ! run_sudo systemctl restart "$TOOLS_SERVICE_NAME"; then
            warn "Tools service restart failed."
            tools_diagnostics
            return 1
        fi
        if tools_service_is_active; then
            log "Tools service restarted."
            tools_service_report
            return 0
        fi
        warn "Tools service did not come up after the restart."
        tools_diagnostics
        return 1
    fi

    # No unit: "docker compose up" is idempotent — it starts what is down and
    # recreates what changed, which is exactly a restart here.
    start_tools
}

toggle_tools() {
    local running=0
    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        if tools_service_is_active; then
            running=1
        fi
    elif docker_available && [[ -n "$(compose_tools ps -q 2>/dev/null)" ]]; then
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

restart_zoraxy() {
    print_header "RESTART ZORAXY GATEWAY"
    require_docker
    prepare_tools_stack || return 1
    validate_tools_compose || return 1
    local services=(zoraxy) name rest
    while IFS=$'\t' read -r name rest; do
        [[ -n "$name" ]] && services+=("$name")
    done < <(services_python list)
    compose_tools up -d --remove-orphans --wait "${services[@]}" || return 1
    show_tools_urls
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

    if has_systemd; then
        # Refresh the unit as well as the images: its startup wrapper reads the
        # current service catalog, and older units used a fixed service list.
        prepare_tools_stack || return 1
        pull_tools_images || return 1
        install_tools_unit
        return 0
    fi

    prepare_tools_stack || return 1
    pull_tools_images || return 1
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
    print_header "UPDATE GIT REPOSITORY (WEB-TOOLS)"

    if [[ "$SKIP_GIT_PULL" == "1" ]]; then
        log "Git pull skipped (SKIP_GIT_PULL=1)."
        return 0
    fi
    if ! command -v git >/dev/null 2>&1; then
        warn "git not found: skipping the pull (install git or clone fresh)."
        return 0
    fi

    local top_level=""
    top_level="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
    if [[ -z "$top_level" ]]; then
        warn "Not a git checkout: $SCRIPT_DIR — skipping the pull. Update the files manually or clone the repository."
        return 0
    fi

    if [[ -n "$(git -C "$top_level" status --porcelain 2>/dev/null)" ]]; then
        warn "Local changes in $top_level — the update merge may fail; commit or stash them first."
    fi

    # A submodule checkout sits on a detached HEAD: switch to the default
    # branch so the tools can move ahead of the pointer recorded in the main
    # repository. Bump that pointer in the main repo when you commit there.
    if ! git -C "$top_level" symbolic-ref -q HEAD >/dev/null 2>&1; then
        local branch=""
        branch="$(git -C "$top_level" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|.*/||' || true)"
        branch="${branch:-main}"
        warn "Detached HEAD (submodule checkout?): switching to branch '$branch' before the pull."
        git -C "$top_level" checkout "$branch" \
            || die "Cannot switch to branch '$branch' in $top_level (local changes?): resolve manually, then run '$0 update' again."
    fi

    # Explicit origin/<branch>: a branch just created from a detached HEAD
    # (submodule checkout) may not have an upstream configured yet.
    local current_branch="" local_head remote_head
    current_branch="$(git -C "$top_level" symbolic-ref --short -q HEAD || true)"
    current_branch="${current_branch:-main}"
    git -C "$top_level" fetch --prune origin "$current_branch" \
        || die "git fetch failed in $top_level: check the connection and run '$0 update' again."
    local_head="$(git -C "$top_level" rev-parse HEAD)"
    remote_head="$(git -C "$top_level" rev-parse FETCH_HEAD)"
    if [[ "$local_head" != "$remote_head" ]]; then
        git -C "$top_level" merge --ff-only FETCH_HEAD \
            || die "git update failed in $top_level (diverged or local changes): resolve manually, then run '$0 update' again."
    else
        log "Git repository is already current: $top_level"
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
        compose_tools down --remove-orphans || true
    fi

    log "The tools stack is uninstalled. Data is kept: $TOOLS_ENV_FILE, $BRIDGE_CFG,"
    log "editor-studio/data and the Docker volumes. Full removal: 'docker compose down -v' in $WEB_TOOLS_DIR."
}


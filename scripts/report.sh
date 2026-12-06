#!/usr/bin/env bash
# Read-only reports and status commands; sourced by tools.sh.

tools_diagnostics() {
    print_header "TOOLS SERVICE DIAGNOSTICS"

    if [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        echo "--- systemd status ---"
        run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager -n 30 2>&1 || true
        echo
        echo "--- systemd journal (last 60 lines) ---"
        run_sudo journalctl -u "$TOOLS_SERVICE_NAME" -n 60 --no-pager 2>&1 || true
        echo
        echo "--- $TOOLS_LOG_FILE (last 40 lines) ---"
        run_sudo tail -n 40 "$TOOLS_LOG_FILE" 2>&1 || true
    fi

    local compose_valid=0
    if [[ -f "$TOOLS_COMPOSE_FILE" && -f "$TOOLS_ENV_FILE" ]]; then
        echo
        echo "--- Compose configuration validation ---"
        if validate_tools_compose; then
            log "Compose configuration is valid."
            compose_valid=1
        fi
    else
        warn "Compose validation needs both $TOOLS_COMPOSE_FILE and $TOOLS_ENV_FILE."
    fi

    if (( compose_valid )); then
        echo
        echo "--- Zoraxy host-port preflight ---"
        ( check_tools_ports ) || true
        echo
        echo "--- bind-mount paths and ownership ---"
        tools_check_mount_directories || true
    fi

    if docker_available; then
        echo
        echo "--- containers ---"
        compose_tools ps -a 2>&1 || true
        echo
        echo "--- container logs (last 40 lines) ---"
        compose_tools logs --tail=40 2>&1 || true
    else
        warn "Docker daemon is unavailable; container state/log inspection was skipped."
    fi

    if [[ -f "$BRIDGE_CFG" ]] && bridge_cfg_unreadable; then
        warn "$BRIDGE_CFG is unreadable by the bridge container (uid 10001). For a private file: sudo chgrp 10001 -- '$BRIDGE_CFG' && sudo chmod 640 -- '$BRIDGE_CFG'."
    elif [[ -f "$BRIDGE_CFG" ]] && bridge_cfg_world_readable; then
        warn "$BRIDGE_CFG is world-readable and contains secrets; run '$0 prepare' to restrict it to private group-readable mode 640."
    fi

    echo
    echo "Port conflict: stop the listed process/container or choose a free port in $TOOLS_ENV_FILE."
    echo "Write permission: the directory owner/mode above is compared with the container uid;"
    echo "  see the service logs before changing ownership. Update never chowns user data."
    echo "Compose validation: the exact Docker diagnostic and reproduction command are shown above."
    echo "Fix the cause, then run: sudo $0 install"
}

tools_service_report() {
    local password_line
    echo
    log "The tools stack is running through Zoraxy:"
    show_tools_urls
    if [[ "$(env_file_value BIND_ADDRESS 0.0.0.0)" == "127.0.0.1" ]]; then
        log "The gateway is published on 127.0.0.1 only: set BIND_ADDRESS=0.0.0.0 in $TOOLS_ENV_FILE to reach it from another machine."
    fi

    # The studio prints the password when it creates the database.
    password_line="$(compose_tools logs --no-log-prefix editor-studio 2>/dev/null \
                     | grep -F 'Пароль администратора: ' | grep -vF 'без изменений' | tail -n 1 || true)"
    if [[ -n "$password_line" ]]; then
        log "Editor Studio — ${password_line#"${password_line%%[![:space:]]*}"}"
    fi

    if ! service_running discord-bridge; then
        warn "The Discord bridge container is not running: 'sudo $0 logs discord-bridge'."
    elif bridge_cfg_unreadable; then
        warn "The Discord bridge cannot read $BRIDGE_CFG (uid 10001 in the image): 'sudo chgrp 10001 -- $BRIDGE_CFG && sudo chmod 640 -- $BRIDGE_CFG', then 'sudo $0 restart'."
    elif ! bridge_token_is_set; then
        log "Discord bridge: idle until a bot token is set in $BRIDGE_CFG ([discord] token) or DISCORD_BOT_TOKEN in $TOOLS_ENV_FILE."
    else
        log "Discord bridge: started with a bot token; its state and the Econ links: 'sudo $0 logs discord-bridge'."
    fi
    log "Zoraxy management UI: 127.0.0.1:$(env_file_value ZORAXY_ADMIN_PORT 8000) (loopback or SSH tunnel; keep NOAUTH=false)."
    log "The first visit of the management UI opens 'Account Setup' where you choose the username and password yourself."
    log "There is no default account: if the UI shows 'Login', an account already exists — reset it with: sudo $0 zoraxy-admin-reset"
    log "Check everything: sudo $0 doctor"
}

zoraxy_admin_count() {
    # Query the management count via in-container netcat; blank means unknown.
    compose_tools exec -T zoraxy sh -c '
        printf "GET /api/auth/userCount HTTP/1.0\r\nHost: 127.0.0.1\r\n\r\n" |
            nc -w 3 127.0.0.1 "${PORT:-8000}" 2>/dev/null |
            tr -d "\r" | tail -n 1
    ' 2>/dev/null | tr -cd '0-9' || true
}

zoraxy_admin_report() {
    local admin_port url users
    admin_port="$(env_file_value ZORAXY_ADMIN_PORT 8000)"
    url="http://127.0.0.1:${admin_port}/"

    echo
    if ! service_running zoraxy; then
        warn "The zoraxy container is not running: 'sudo $0 start', then '$0 zoraxy-admin'."
        return 1
    fi

    users="$(zoraxy_admin_count)"
    case "$users" in
        ""|*[!0-9]*)
            log "Zoraxy is running. Open the management UI and read the page yourself:"
            ;;
        0)
            log "Zoraxy has no administrator yet: open the management UI and choose the username and password"
            log "on the 'Account Setup' page (there is no default login — nothing was generated before)."
            ;;
        *)
            log "Zoraxy already has an administrator ($users account(s)): sign in with your own username and password."
            log "If it is lost, run 'sudo $0 zoraxy-admin-reset'."
            ;;
    esac
    printf '    %s\n' "$url"
    log "The management port is published on loopback only (ZORAXY_ADMIN_PORT=$admin_port)."
    printf '    ssh -L %s:127.0.0.1:%s user@server      # from another machine\n' "$admin_port" "$admin_port"
    printf '    then open http://127.0.0.1:%s/\n' "$admin_port"
    return 0
}

# Check bridge state, config and connection; it has no web page.
bridge_status() {
    print_header "DISCORD BRIDGE"
    require_docker

    if ! service_exists discord-bridge; then
        warn "The discord-bridge container does not exist: 'sudo $0 start'."
        return 1
    fi
    compose_tools ps --format '  container: {{.Status}}' discord-bridge 2>/dev/null || true

    if bridge_cfg_unreadable; then
        warn "  config:    $BRIDGE_CFG is not readable by uid 10001 (the container)"
        warn "             fix: sudo chgrp 10001 -- '$BRIDGE_CFG' && sudo chmod 640 -- '$BRIDGE_CFG' && sudo $0 restart"
    elif bridge_cfg_world_readable; then
        warn "  config:    $BRIDGE_CFG is world-readable; run 'sudo $0 prepare' to restrict its mode without changing its contents"
    elif [[ -f "$BRIDGE_CFG" ]]; then
        log "  config:    $BRIDGE_CFG (mode $(stat -c %a "$BRIDGE_CFG" 2>/dev/null || echo '?'))"
    else
        warn "  config:    $BRIDGE_CFG does not exist ('sudo $0 prepare')"
    fi

    if bridge_token_is_set; then
        log "  token:     set"
    else
        log "  token:     not set — the container stays up but idle"
    fi

    echo
    echo "  last log lines:"
    compose_tools logs --no-log-prefix --tail=15 discord-bridge 2>/dev/null | sed 's/^/    /' || true
    echo
    echo "  The bridge has no web page: chat and announcements go to Discord, the"
    echo "  game servers are reached over Econ. Follow the log: sudo $0 logs discord-bridge"
}

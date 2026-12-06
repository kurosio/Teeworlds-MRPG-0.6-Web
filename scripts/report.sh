#!/usr/bin/env bash
# Read-only reports: the post-install summary, diagnostics, and the state of the
# Zoraxy management account and of the Discord bridge.
#
# Nothing here changes anything (zoraxy_admin_reset does; it lives in
# scripts/lifecycle.sh with the other actions). Keeping the reports apart from
# the commands that start, stop and build keeps each module about one thing.
#
# Sourced by tools.sh; this file is not a standalone command.

tools_diagnostics() {
    print_header "TOOLS SERVICE DIAGNOSTICS"
    if [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager -n 20 2>&1 || true
        echo
        echo "--- $TOOLS_LOG_FILE (last 30 lines) ---"
        run_sudo tail -n 30 "$TOOLS_LOG_FILE" 2>/dev/null || true
    fi
    if docker_available; then
        echo
        echo "--- containers ---"
        compose_tools ps -a 2>&1 || true
        echo
        echo "--- container logs (last 30 lines) ---"
        compose_tools logs --tail=30 2>&1 || true
    fi
    echo
    echo "What to check: a free ZORAXY_HTTP_PORT / ZORAXY_HTTPS_PORT in $TOOLS_ENV_FILE, the permissions"
    echo "of the mounted directories, and 'docker compose config' in $WEB_TOOLS_DIR."
    echo "Then run: sudo $0 install"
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
        warn "The Discord bridge cannot read $BRIDGE_CFG (uid 10001 in the image): 'sudo chmod 644 $BRIDGE_CFG' and 'sudo $0 restart'."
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
    # Prints the number of administrator accounts, or nothing when unknown.
    # The image has netcat; the management port listens inside the container.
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
        1|2|3|4|5|6|7|8|9|*)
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

# The bridge has no web page: one command that answers "is it up, is it
# configured, is it connected" — the question the landing page cannot answer.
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
        warn "             fix: sudo chmod 644 $BRIDGE_CFG && sudo $0 restart"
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

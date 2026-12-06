#!/usr/bin/env bash
# Tests, health checks and the stack doctor.
# Sourced by tools.sh; this file is not a standalone command.

doctor_ok()   { printf '[ OK ] %s\n' "$*"; }
doctor_info() { printf '[INFO] %s\n' "$*"; }
doctor_warn() { printf '[WARN] %s\n' "$*"; DOCTOR_WARNINGS=$((DOCTOR_WARNINGS + 1)); }
doctor_fail() { printf '[FAIL] %s\n' "$*"; DOCTOR_FAILURES=$((DOCTOR_FAILURES + 1)); }

tools_doctor() {
    print_header "TOOLS STACK DOCTOR"
    DOCTOR_FAILURES=0
    DOCTOR_WARNINGS=0

    local version service state output log_dir studio_uid host_uid gateway bridge_log admins

    # ── Docker ──
    if ! docker_available; then
        doctor_fail "Docker is not available: 'sudo env INSTALL_DOCKER=1 $0 install', or check 'systemctl status docker'"
        printf '\nDoctor: %d problem(s), %d warning(s).\n' "$DOCTOR_FAILURES" "$DOCTOR_WARNINGS"
        return 1
    fi
    DOCKER_BIN="${DOCKER_BIN:-$(command -v docker)}"
    doctor_ok "Docker: $DOCKER_BIN"
    version="$("$DOCKER_BIN" compose version --short 2>/dev/null | head -n 1 || true)"
    version="${version#v}"
    if [[ "$version" =~ ^([0-9]+)\.([0-9]+) ]] && (( BASH_REMATCH[1] > 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] >= 20) )); then
        doctor_ok "Docker Compose $version"
    else
        doctor_fail "Docker Compose v2.20 or newer is required (found: ${version:-none})"
    fi

    # ── configuration ──
    if [[ ! -f "$TOOLS_COMPOSE_FILE" ]]; then
        doctor_fail "Compose file not found: $TOOLS_COMPOSE_FILE"
    elif compose_tools config -q >/dev/null 2>&1; then
        doctor_ok "Compose file and .env are valid"
    else
        doctor_fail "'docker compose config' fails in $WEB_TOOLS_DIR: check $TOOLS_COMPOSE_FILE and $TOOLS_ENV_FILE"
    fi
    if [[ -f "$TOOLS_ENV_FILE" ]]; then
        if [[ "$(stat -c %a "$TOOLS_ENV_FILE" 2>/dev/null || true)" =~ ^(600|400)$ ]]; then
            doctor_ok ".env: $TOOLS_ENV_FILE"
        else
            doctor_warn ".env is readable by other users: chmod 600 '$TOOLS_ENV_FILE'"
        fi
    else
        doctor_warn ".env not found: it is created from $TOOLS_ENV_EXAMPLE on the next start"
    fi
    if [[ -f "$BRIDGE_CFG" ]]; then
        if bridge_cfg_unreadable; then
            doctor_fail "Discord bridge config is not readable by uid 10001 (the container): chmod 644 '$BRIDGE_CFG'"
        else
            doctor_ok "Discord bridge config: $BRIDGE_CFG"
        fi
        if bridge_token_is_set; then
            doctor_ok "Discord bot token: set"
        else
            doctor_warn "Discord bot token is not set: the bridge stays idle (tools/discord/bridge.cfg [discord] token, or DISCORD_BOT_TOKEN in .env)"
        fi
    else
        doctor_warn "bridge.cfg not found: the Discord bridge stays idle (created on the next start)"
    fi

    # ── Zoraxy route file: user-owned and UI-edited files are preserved ──
    if [[ -f "$ZORAXY_ROUTE_FILE" ]]; then
        if grep -Fq "$ZORAXY_MARKER" "$ZORAXY_ROUTE_FILE"; then
            doctor_ok "Zoraxy route exists: $ZORAXY_ROUTE_FILE (UI edits are preserved)"
        else
            doctor_warn "$ZORAXY_ROUTE_FILE is user-owned and will be preserved; verify its routes in Zoraxy"
        fi
    else
        doctor_info "The Zoraxy container creates the default route if the name is available"
    fi

    # ── systemd ──
    if [[ ! -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        if has_systemd; then
            doctor_warn "Systemd unit not found ($TOOLS_SERVICE_UNIT_PATH): 'sudo $0 install'"
        else
            doctor_info "No systemd unit: the stack runs through docker compose ('$0 start')"
        fi
    else
        doctor_ok "Unit: $TOOLS_SERVICE_UNIT_PATH"
        log_dir="${TOOLS_LOG_FILE%/*}"
        if [[ -d "$log_dir" ]]; then
            doctor_ok "Log directory: $log_dir"
        else
            doctor_fail "Log directory is missing: $log_dir — 'sudo mkdir -p $log_dir && sudo $0 install'"
        fi
        if run_sudo systemctl is-enabled "$TOOLS_SERVICE_NAME" >/dev/null 2>&1; then
            doctor_ok "Autostart: enabled"
        else
            doctor_warn "Autostart is off: 'sudo systemctl enable $TOOLS_SERVICE_NAME'"
        fi
        if run_sudo systemctl is-active "$TOOLS_SERVICE_NAME" >/dev/null 2>&1; then
            doctor_ok "Service: active"
        else
            doctor_warn "Service is not active: 'sudo systemctl start $TOOLS_SERVICE_NAME'"
        fi
    fi

    # ── host directories the containers write ──
    studio_uid="$(env_file_value EDITOR_STUDIO_UID 33)"
    host_uid="$(env_file_value HOST_UID 1000)"
    doctor_check_dir "Studio data" "$WEB_TOOLS_DIR/editor-studio/data" "$studio_uid"
    doctor_check_dir "Maps" "$(tools_host_path "$(env_file_value MAPS_DIR ./maps)")" "$studio_uid"
    doctor_check_dir "Textures (read only)" "$(tools_host_path "$(env_file_value MAPRES_DIR ./data/mapres)")"
    doctor_check_dir "Translations" "$(tools_host_path "$(env_file_value TRANSLATION_ROOT ./server_lang)")" "$host_uid"

    # ── containers ──
    for service in zoraxy skins-api editor-studio web-translate-editor discord-bridge; do
        if service_running "$service"; then
            state="$(compose_tools ps --format '{{.Status}}' "$service" 2>/dev/null | head -n 1 || true)"
            case "$state" in
                *unhealthy*) doctor_fail "$service: $state" ;;
                "")          doctor_ok "$service: running" ;;
                *)           doctor_ok "$service: $state" ;;
            esac
        else
            doctor_fail "$service: not running ('sudo $0 restart')"
        fi
    done

    # ── the Discord bridge ──
    # "running" is not enough: without a token the process idles by design, and
    # an unreadable bridge.cfg looks exactly like a missing token from outside.
    if service_running discord-bridge; then
        bridge_log="$(compose_tools logs --no-log-prefix --tail=80 discord-bridge 2>/dev/null || true)"
        if grep -Fq 'is idle' <<<"$bridge_log"; then
            if bridge_cfg_unreadable; then
                doctor_fail "discord-bridge: idle, cannot read $BRIDGE_CFG ('sudo chmod 644 $BRIDGE_CFG' and 'sudo $0 restart')"
            else
                doctor_warn "discord-bridge: idle, no bot token (tools/discord/bridge.cfg [discord] token or DISCORD_BOT_TOKEN); the container is up on purpose"
            fi
        elif grep -Fq 'Logged in as' <<<"$bridge_log"; then
            doctor_ok "discord-bridge: logged in to Discord"
        else
            doctor_warn "discord-bridge: running, not logged in yet ('sudo $0 logs discord-bridge')"
        fi
    fi

    # ── the Zoraxy management account ──
    # There is no default login and the stack generates none: 0 accounts is the
    # normal state until the first visit of the management UI.
    if service_running zoraxy; then
        admins="$(zoraxy_admin_count)"
        case "$admins" in
            "")  doctor_info "Zoraxy management: whether an account exists is unknown — open http://127.0.0.1:$(env_file_value ZORAXY_ADMIN_PORT 8000)/ (Login page = an account exists, Account Setup = none)" ;;
            0)   doctor_info "Zoraxy management: no administrator yet — the first visit shows 'Account Setup' (create your own login)" ;;
            *)   doctor_ok "Zoraxy management: $admins administrator account(s); a forgotten one: '$0 zoraxy-admin-reset'" ;;
        esac
    fi

    # ── the studio ──
    if service_running editor-studio; then
        if output="$(compose_tools exec -T editor-studio php tools/init-db.php --describe 2>&1)"; then
            doctor_ok "Editor Studio: the administrator password is set"
        elif grep -Fq 'НЕ ЗАДАН' <<<"$output"; then
            doctor_fail "Editor Studio: no administrator password — 'docker compose exec editor-studio php tools/init-db.php --password=NEW_PASSWORD'"
        else
            doctor_fail "Editor Studio: 'init-db.php --describe' failed ($(printf '%s\n' "$output" | tail -n 1))"
        fi
        # shellcheck disable=SC2016 # single quotes are intentional: PHP, not the shell, expands these variables
        if output="$(compose_tools exec -T editor-studio php -r \
            '$p=getenv("EDITOR_DB_PORT");$c=@mysqli_connect(getenv("EDITOR_DB_HOST"),getenv("EDITOR_DB_USER"),getenv("EDITOR_DB_PASSWORD"),getenv("EDITOR_DB_NAME"),($p===false||$p==="")?null:(int)$p);if(!$c){fwrite(STDERR,mysqli_connect_error()."\n");exit(1);}echo "ok\n";' 2>&1)"; then
            doctor_ok "Editor Studio: the game database answers"
        else
            doctor_warn "Editor Studio: the game database is not reachable ($(printf '%s\n' "$output" | tail -n 1)) — see DOCKER.md, \"Database\""
        fi
    fi

    # ── the gateway and the public paths ──
    if service_running zoraxy; then
        if command -v curl >/dev/null 2>&1; then
            gateway="$(tools_gateway_url)"
            doctor_check_url "Gateway" "$gateway"
            doctor_check_url "Editor Studio" "${gateway}studio/"
            doctor_check_url "Translation editor" "${gateway}translations/"
            doctor_check_url "Skins API" "${gateway}skins-api/health"
        else
            doctor_warn "curl not found: the HTTP checks were skipped"
        fi
    fi

    echo
    if (( DOCTOR_FAILURES > 0 )); then
        log "Doctor: $DOCTOR_FAILURES problem(s), $DOCTOR_WARNINGS warning(s)."
        return 1
    fi
    log "Doctor: no problems, $DOCTOR_WARNINGS warning(s)."
    return 0
}

doctor_check_dir() {
    local label="$1" dir="$2" expected="${3:-}" owner=""
    if [[ ! -d "$dir" ]]; then
        doctor_warn "$label: $dir does not exist"
        return 0
    fi
    if [[ -z "$expected" ]]; then
        doctor_ok "$label: $dir"
        return 0
    fi
    owner="$(stat -c %u "$dir" 2>/dev/null || true)"
    if [[ "$owner" == "$expected" ]]; then
        doctor_ok "$label: $dir (owner $expected)"
    else
        doctor_warn "$label: $dir is owned by ${owner:-unknown}, the container writes as $expected: chown -R $expected:$expected '$dir' or set the uid in $TOOLS_ENV_FILE"
    fi
}

doctor_check_url() {
    local label="$1" url="$2"
    if curl -fsS --max-time 10 -o /dev/null "$url" 2>/dev/null; then
        doctor_ok "$label: $url"
    else
        doctor_fail "$label does not answer: $url ('sudo $0 logs zoraxy' / 'sudo $0 logs')"
    fi
}

run_tools_tests() {
    print_header "RUN TOOLS TESTS"
    local rc=0 module

    for module in "$WEB_TOOLS_DIR"/scripts/*.sh; do
        if ! bash -n "$module"; then
            warn "Invalid shell syntax: $module"
            rc=1
        fi
        # A module that tools.sh does not source is dead code: catch it here.
        if ! grep -qF "scripts/${module##*/}\"" "$WEB_TOOLS_DIR/tools.sh"; then
            warn "Not sourced by tools.sh: $module"
            rc=1
        fi
    done
    bash -n "$WEB_TOOLS_DIR/tools.sh" || { warn "tools.sh has invalid syntax"; rc=1; }

    # Every command of the usage text must be handled by cli.sh.
    local command
    while read -r command; do
        [[ -n "$command" ]] || continue
        if ! grep -qE "(^|[|[:space:]])${command}([|)])" "$WEB_TOOLS_DIR/scripts/cli.sh"; then
            warn "The usage text lists '$command' but cli.sh does not handle it"
            rc=1
        fi
    done < <(print_usage | grep -oE '^  [a-z][a-z-]*' | tr -d ' ')

    # Exercise .env parsing and updates without touching the user's configuration.
    local parser_test
    parser_test="$(mktemp)"
    if (
        TOOLS_ENV_FILE="$parser_test"
        trap 'rm -f -- "$TOOLS_ENV_FILE" "${TOOLS_ENV_FILE}".*' EXIT
        printf '%s\n' \
            'VALUE=first' \
            'VALUE=last # comment' \
            'QUOTED="inside # value" # trailing comment' \
            'EMPTY=' \
            'HOST_UID=123' \
            '# PLACEHOLDER=old' \
            'BROKEN="value"tail' > "$TOOLS_ENV_FILE"
        printf 'TAB=tabbed\t# comment\n' >> "$TOOLS_ENV_FILE"
        chmod 600 "$TOOLS_ENV_FILE"

        [[ "$(env_file_value VALUE fallback)" == "last" ]]
        [[ "$(env_file_value QUOTED fallback)" == "inside # value" ]]
        [[ "$(env_file_value EMPTY fallback)" == "fallback" ]]
        [[ "$(env_file_value MISSING fallback)" == "fallback" ]]
        [[ "$(env_file_value HOST fallback)" == "fallback" ]]
        [[ "$(env_file_value TAB fallback)" == "tabbed" ]]
        if parsed="$(env_file_value BROKEN fallback 2>/dev/null)"; then
            exit 1
        fi
        set_env_value PLACEHOLDER filled >/dev/null
        [[ "$(env_file_value PLACEHOLDER fallback)" == "filled" ]]
        [[ "$(stat -c %a "$TOOLS_ENV_FILE")" == "600" ]]
    ); then
        log ".env parsing tests passed."
    else
        warn ".env parsing tests FAILED."
        rc=1
    fi

    # Routine wrappers must not prune user-added services or persistent volumes.
    local script
    for script in "$WEB_TOOLS_DIR/scripts/docker.sh" \
        "$WEB_TOOLS_DIR/scripts/lifecycle.sh" "$WEB_TOOLS_DIR/scripts/systemd.sh" \
        "$WEB_TOOLS_DIR/run_docker_stack.bat"; do
        [[ -f "$script" ]] || continue
        if grep -Eq -- '^[[:space:]]*(compose_tools|docker[[:space:]]+compose).*(--remove-orphans|down[[:space:]]+(-v|--volumes))|^[[:space:]]*docker[[:space:]]+(volume|system)[[:space:]]+prune' "$script"; then
            warn "Unsafe Compose cleanup found in $script: routine commands must keep orphan services and volumes."
            rc=1
        fi
    done

    # provision.py is plain Python: the tests run on the host, without Docker.
    if command -v python3 >/dev/null 2>&1 &&
        python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 8))' 2>/dev/null; then
        log "Zoraxy route tests (offline, host Python)..."
        if (cd "$WEB_TOOLS_DIR/zoraxy" && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -p 'test_*.py' -v); then
            log "Zoraxy tests passed."
        else
            warn "Zoraxy tests FAILED."
            rc=1
        fi
    else
        warn "Python 3 not found: the offline Zoraxy tests were skipped."
    fi

    # Offline check of the route file that the container will write.
    if command -v python3 >/dev/null 2>&1; then
        if python3 "$ZORAXY_PROVISIONER" --check >/dev/null 2>&1; then
            log "Zoraxy route settings are valid."
        else
            warn "Zoraxy route settings are invalid:"
            python3 "$ZORAXY_PROVISIONER" --check >&2 || true
            rc=1
        fi
    fi

    # Health of the running stack.
    if docker_available && service_running zoraxy; then
        if command -v curl >/dev/null 2>&1; then
            local gateway
            gateway="$(tools_gateway_url)"
            check_health_url "Zoraxy gateway"       "$gateway" || rc=1
            check_health_url "Editor Studio"        "${gateway}studio/" || rc=1
            check_health_url "skins_api"            "${gateway}skins-api/health" || rc=1
            check_health_url "web-translate-editor" "${gateway}translations/api/health" || rc=1
        else
            warn "curl not found: health checks skipped."
        fi
    else
        log "The stack is not running: health checks skipped ('$0 start')."
    fi

    return "$rc"
}

check_health_url() {
    local label="$1" url="$2"
    if curl -fsS --max-time 10 -o /dev/null "$url" 2>/dev/null; then
        log "$label: OK ($url)"
        return 0
    fi
    warn "$label: FAILED ($url)"
    return 1
}

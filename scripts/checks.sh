#!/usr/bin/env bash
# Offline tests, live health checks and the stack doctor.
# Sourced by tools.sh; this file is not a standalone command.

# Doctor result counters.
DOCTOR_FAILURES=0
DOCTOR_WARNINGS=0
doctor_ok()   { printf '[ OK ] %s\n' "$*"; }

doctor_info() { printf '[INFO] %s\n' "$*"; }

doctor_warn() { printf '[WARN] %s\n' "$*"; DOCTOR_WARNINGS=$((DOCTOR_WARNINGS + 1)); }

doctor_fail() { printf '[FAIL] %s\n' "$*"; DOCTOR_FAILURES=$((DOCTOR_FAILURES + 1)); }


doctor_check_dir() {
    local label="$1" dir="$2" expected="${3:-}" dir_owner=""
    if [[ ! -d "$dir" ]]; then
        doctor_warn "$label: $dir does not exist"
        return 0
    fi
    if [[ -z "$expected" ]]; then
        doctor_ok "$label: $dir"
        return 0
    fi
    dir_owner="$(stat -c %u "$dir" 2>/dev/null || true)"
    if [[ "$dir_owner" == "$expected" ]]; then
        doctor_ok "$label: $dir (owner $expected)"
    else
        doctor_warn "$label: $dir is owned by ${dir_owner:-unknown}, the container writes as $expected: chown -R $expected:$expected '$dir' or set the uid in $TOOLS_ENV_FILE"
    fi
}

tools_doctor() {
    print_header "TOOLS STACK DOCTOR"
    DOCTOR_FAILURES=0
    DOCTOR_WARNINGS=0

    local version="" mode="" service="" state="" output=""
    local studio_uid="" host_uid="" zoraxy_up=0 route_changed="" gateway_url=""

    # ── Docker ──
    if ! docker_available; then
        doctor_fail "Docker is not available: 'sudo env INSTALL_DOCKER=1 $0 install' installs it, 'systemctl status docker' shows the daemon"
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

    # ── files of the stack ──
    if [[ ! -f "$TOOLS_COMPOSE_FILE" ]]; then
        doctor_fail "Compose file not found: $TOOLS_COMPOSE_FILE (set WEB_TOOLS_DIR)"
    elif compose_tools config -q >/dev/null 2>&1; then
        doctor_ok "Compose file and .env are valid"
    else
        doctor_fail "'docker compose config' fails in $WEB_TOOLS_DIR: check $TOOLS_COMPOSE_FILE and $TOOLS_ENV_FILE"
    fi
    for service in "$TOOLS_ENV_FILE:600:.env" "$BRIDGE_CFG:600:bridge.cfg"; do
        mode=""
        if [[ -f "${service%%:*}" ]]; then
            mode="$(stat -c %a "${service%%:*}" 2>/dev/null || true)"
            if [[ "$mode" == "600" || "$mode" == "400" ]]; then
                doctor_ok "${service##*:}: ${service%%:*} (mode $mode)"
            else
                doctor_warn "${service##*:} is readable by other users (mode ${mode:-unknown}): chmod 600 '${service%%:*}'"
            fi
        elif [[ "${service##*:}" == ".env" ]]; then
            doctor_warn ".env not found: it is created from $TOOLS_ENV_EXAMPLE on the next start"
        else
            doctor_warn "bridge.cfg not found: the Discord bridge stays idle (created from $BRIDGE_CFG_EXAMPLE on the next start)"
        fi
    done

    # ── directories of the host ──
    studio_uid="$(env_file_value EDITOR_STUDIO_UID 33)"
    host_uid="$(env_file_value HOST_UID 1000)"
    doctor_check_dir "Maps" "$(tools_host_path "$(env_file_value MAPS_DIR ../maps)")" "$studio_uid"
    doctor_check_dir "Textures (read only)" "$(tools_host_path "$(env_file_value MAPRES_DIR ../data/mapres)")"
    doctor_check_dir "Translations" "$(tools_host_path "$(env_file_value TRANSLATION_ROOT ../server_lang)")" "$host_uid"
    doctor_check_dir "Studio data" "$WEB_TOOLS_DIR/editor-studio/data" "$studio_uid"
    doctor_check_dir "Studio scenarios" "$WEB_TOOLS_DIR/editor-studio/scenarios" "$studio_uid"

    # ── systemd ──
    if [[ ! -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        if has_systemd; then
            doctor_warn "Systemd unit not found ($TOOLS_SERVICE_UNIT_PATH): 'sudo $0 install'"
        else
            doctor_info "No systemd unit (the stack runs via docker compose directly): '$0 start'"
        fi
    else
        doctor_ok "Unit: $TOOLS_SERVICE_UNIT_PATH"
        # The log directory is opened by systemd before ExecStartPre runs: if
        # it is missing the service cannot start at all, whatever else is fine.
        local log_dir="${TOOLS_LOG_FILE%/*}"
        if [[ -d "$log_dir" ]]; then
            doctor_ok "Log directory: $log_dir"
        else
            doctor_fail "Log directory is missing: $log_dir — systemd cannot open $TOOLS_LOG_FILE and the service fails with 209/STDOUT: 'sudo mkdir -p $log_dir && sudo $0 install'"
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

    # ── Zoraxy route files and landing page ──
    if command -v python3 >/dev/null 2>&1; then
        if python3 "$ZORAXY_PROVISIONER" --config-dir "$ZORAXY_CONFIG_DIR" --env-file "$TOOLS_ENV_FILE" --check >/dev/null 2>&1; then
            doctor_ok "Zoraxy route settings are valid"
        else
            doctor_fail "Zoraxy route settings are invalid ('sudo $0 zoraxy' shows why)"
        fi
    elif [[ -f "$ZORAXY_CONFIG_DIR/conf/proxy/root.config" && -f "$ZORAXY_CONFIG_DIR/conf/proxy/web-tools.local.config" ]]; then
        doctor_ok "Zoraxy route files exist (install Python 3.10+ to validate their settings)"
    else
        doctor_fail "Zoraxy route files are missing ('sudo $0 zoraxy' provisions them)"
    fi
    if [[ -f "$WEB_TOOLS_DIR/zoraxy/www/html/index.html" ]]; then
        doctor_ok "Zoraxy landing page: $WEB_TOOLS_DIR/zoraxy/www/html/index.html"
    else
        doctor_warn "Zoraxy landing page is missing: $WEB_TOOLS_DIR/zoraxy/www/html/index.html"
    fi

    # ── containers ──
    local monitored=(zoraxy skins-api editor-studio web-translate-editor discord-bridge)
    local service_name rest
    while IFS=$'\t' read -r service_name rest; do
        [[ -n "$service_name" ]] && monitored+=("$service_name")
    done < <(services_python list)
    for service in "${monitored[@]}"; do
        if [[ -n "$(compose_tools ps -q --status running "$service" 2>/dev/null)" ]]; then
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

    # ── inside the containers ──
    local studio_up=0 bridge_up=0
    [[ -n "$(compose_tools ps -q --status running editor-studio 2>/dev/null)" ]] && studio_up=1
    [[ -n "$(compose_tools ps -q --status running discord-bridge 2>/dev/null)" ]] && bridge_up=1
    [[ -n "$(compose_tools ps -q --status running zoraxy 2>/dev/null)" ]] && zoraxy_up=1

    if (( studio_up )); then
        # "Пароль администратора: задан" / "НЕ ЗАДАН — вход невозможен"
        if output="$(compose_tools exec -T editor-studio php tools/init-db.php --describe 2>&1)"; then
            if grep -Fq 'НЕ ЗАДАН' <<<"$output"; then
                doctor_fail "Editor Studio: no administrator password — set one: 'docker compose exec editor-studio php tools/init-db.php --password=NEW_PASSWORD'"
            else
                doctor_ok "Editor Studio: the administrator password is set"
            fi
        else
            output="$(printf '%s\n' "$output" | tail -n 1)"
            doctor_fail "Editor Studio: 'init-db.php --describe' failed ($output)"
        fi

        # the game database (MySQL) the studio edits
        # shellcheck disable=SC2016 # single quotes are intentional: PHP, not the shell, expands these variables
        if output="$(compose_tools exec -T editor-studio php -r \
            '$p=getenv("EDITOR_DB_PORT");$c=@mysqli_connect(getenv("EDITOR_DB_HOST"),getenv("EDITOR_DB_USER"),getenv("EDITOR_DB_PASSWORD"),getenv("EDITOR_DB_NAME"),($p===false||$p==="")?null:(int)$p);if(!$c){fwrite(STDERR,mysqli_connect_error()."\n");exit(1);}echo "ok\n";' 2>&1)"; then
            doctor_ok "Editor Studio: the game database answers"
        else
            output="$(printf '%s\n' "$output" | tail -n 1)"
            doctor_warn "Editor Studio: the game database is not reachable ($output) — see DOCKER.md, \"Database\""
        fi
    fi

    # Compare the on-disk routes with the desired ones. A restart is required
    # after .env changes upstream addresses; an ordinary start does it too.
    if (( zoraxy_up )) && command -v python3 >/dev/null 2>&1; then
        if route_changed="$(python3 "$ZORAXY_PROVISIONER" --config-dir "$ZORAXY_CONFIG_DIR" --env-file "$TOOLS_ENV_FILE" --catalog "$SERVICE_CATALOG" 2>/dev/null)"; then
            if grep -Fq 'routes updated' <<<"$route_changed"; then
                doctor_warn "Zoraxy route files changed: restart the gateway with 'sudo $0 zoraxy'"
            else
                doctor_ok "Zoraxy routes are current"
            fi
        else
            doctor_warn "Zoraxy routes could not be checked: 'sudo $0 zoraxy' shows why"
        fi
    fi
    if (( zoraxy_up )); then
        if command -v curl >/dev/null 2>&1; then
            gateway_url="$(tools_gateway_url)"
            if curl -fsS --max-time 10 -o /dev/null "$gateway_url"; then
                doctor_ok "Zoraxy gateway: $gateway_url"
            else
                doctor_fail "Zoraxy gateway does not answer at $gateway_url ('sudo $0 logs zoraxy')"
            fi
        else
            doctor_warn "curl not found: the Zoraxy HTTP gateway check was skipped"
        fi
    fi

    if bridge_token_is_set; then
        if (( bridge_up )); then
            if compose_tools exec -T discord-bridge python main.py --check-config >/dev/null 2>&1; then
                doctor_ok "Discord bridge: the configuration is valid"
            else
                doctor_fail "Discord bridge: invalid configuration ('docker compose exec discord-bridge python main.py --check-config' explains why)"
            fi
            if output="$(compose_tools exec -T discord-bridge python main.py --check-connections 2>&1)"; then
                doctor_ok "Discord bridge: every Econ endpoint is reachable"
            else
                doctor_warn "Discord bridge: $(awk '/NOT reachable/ && n++ < 2 { printf "%s ", $0 }' <<<"$output")"
            fi
        fi
        if [[ -z "$(env_file_value SKINS_PUBLIC_URL '')" ]]; then
            doctor_warn "SKINS_PUBLIC_URL is empty: the Discord avatars will not load (set it in $TOOLS_ENV_FILE)"
        else
            doctor_ok "Discord avatars: $(env_file_value SKINS_PUBLIC_URL '')"
        fi
    elif (( bridge_up )); then
        doctor_info "Discord bridge: idle (no bot token in $BRIDGE_CFG or $TOOLS_ENV_FILE)"
    fi

    echo
    if (( DOCTOR_FAILURES > 0 )); then
        log "Doctor: $DOCTOR_FAILURES problem(s), $DOCTOR_WARNINGS warning(s)."
        return 1
    fi
    log "Doctor: no problems, $DOCTOR_WARNINGS warning(s)."
    return 0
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

run_tools_tests() {
    print_header "RUN TOOLS TESTS"
    local rc=0 module

    # ── Manager module syntax (offline) ──
    for module in common config docker systemd lifecycle checks cli; do
        if [[ ! -r "$WEB_TOOLS_DIR/scripts/$module.sh" ]]; then
            warn "Manager module is missing: scripts/$module.sh"
            rc=1
        elif ! bash -n "$WEB_TOOLS_DIR/scripts/$module.sh"; then
            warn "Manager module has invalid syntax: scripts/$module.sh"
            rc=1
        fi
    done
    if ! bash -n "$WEB_TOOLS_DIR/tools.sh"; then
        warn "tools.sh has invalid syntax"
        rc=1
    fi

    # ── Unit log path (offline) ──
    # systemd opens StandardOutput=append: while spawning the first process of
    # the unit, before any ExecStartPre: a mkdir/touch there never runs when the
    # directory is missing and the service dies with 209/STDOUT. The directory
    # has to come from the installer and a path that survives reboots.
    if grep -Eq '^ExecStartPre=(\+|!|-)?/usr/bin/(mkdir|touch)( |$)' "$WEB_TOOLS_DIR/scripts/systemd.sh"; then
        warn "scripts/systemd.sh still creates the unit log directory in ExecStartPre: systemd opens it earlier."
        rc=1
    fi
    if [[ "$TOOLS_LOG_FILE" != /* ]]; then
        warn "TOOLS_LOG_FILE is not an absolute path: ${TOOLS_LOG_FILE:-empty}"
        rc=1
    fi

    # ── Zoraxy route and service-catalog tests (offline) ──
    if command -v python3 >/dev/null 2>&1 &&
        python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 10))' 2>/dev/null; then
        log "Zoraxy provisioner and service manager tests (host Python)..."
        if (cd "$WEB_TOOLS_DIR/zoraxy" && PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -p 'test_*.py' -v); then
            log "Zoraxy tests passed."
        else
            warn "Zoraxy tests FAILED."
            rc=1
        fi
    else
        warn "Python 3.10+ not found: offline Zoraxy tests skipped."
    fi

    # ── Discord bridge unit tests ──
    if docker_available && [[ -f "$TOOLS_COMPOSE_FILE" ]]; then
        # bridge.cfg/.env must exist for the mounts; prepare is idempotent.
        prepare_tools_stack || true
        log "Discord bridge unit tests (inside the discord-bridge image)..."
        if compose_tools run --rm --no-deps --build discord-bridge python -m unittest discover -s tests -v; then
            log "Discord bridge tests passed."
        else
            warn "Discord bridge tests FAILED."
            rc=1
        fi
    elif command -v python3 >/dev/null 2>&1; then
        log "Docker is not available: running the Discord bridge tests on the host..."
        if (cd "$WEB_TOOLS_DIR/tools/discord" && python3 -m unittest discover -s tests -v); then
            log "Discord bridge tests passed."
        else
            warn "Discord bridge tests FAILED."
            rc=1
        fi
    else
        warn "Neither Docker nor python3: Discord bridge tests skipped."
    fi

    # ── Health endpoints of the running stack ──
    if docker_available && [[ -n "$(compose_tools ps -q --status running 2>/dev/null)" ]]; then
        if command -v curl >/dev/null 2>&1; then
            local gateway
            gateway="$(tools_gateway_url)"
            check_health_url "Zoraxy gateway"       "$gateway" || rc=1
            check_health_url "Editor Studio"        "${gateway}studio/api/ai.php?action=openapi" || rc=1
            check_health_url "skins_api"            "${gateway}skins-api/health" || rc=1
            check_health_url "web-translate-editor" "${gateway}translations/api/health" || rc=1
        else
            warn "curl not found: health checks skipped."
        fi
    else
        log "The stack is not running: health checks skipped (start it with '$0 start')."
    fi

    return "$rc"
}


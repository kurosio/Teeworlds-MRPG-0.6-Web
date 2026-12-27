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

    local version service state output log_dir gateway bridge_log admins port_status
    local docker_ok=0

    # ── Docker ──
    if docker_available; then
        docker_ok=1
        DOCKER_BIN="${DOCKER_BIN:-$(command -v docker)}"
        doctor_ok "Docker: $DOCKER_BIN"
        version="$("$DOCKER_BIN" compose version --short 2>/dev/null | head -n 1 || true)"
        version="${version#v}"
        if [[ "$version" =~ ^([0-9]+)\.([0-9]+) ]] && (( BASH_REMATCH[1] > 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] >= 20) )); then
            doctor_ok "Docker Compose $version"
        else
            doctor_fail "Docker Compose 2.20 or newer is required (found: ${version:-none})"
        fi
    else
        doctor_fail "Docker daemon is unavailable: 'sudo env INSTALL_DOCKER=1 $0 install', or check 'systemctl status docker'"
    fi

    # ── configuration ──
    local compose_valid=0
    if [[ ! -f "$TOOLS_COMPOSE_FILE" ]]; then
        doctor_fail "Compose file not found: $TOOLS_COMPOSE_FILE"
    elif [[ ! -f "$TOOLS_ENV_FILE" ]]; then
        doctor_warn ".env not found: run '$0 prepare' or '$0 install' to create it"
    elif command -v "${DOCKER_BIN:-docker}" >/dev/null 2>&1; then
        if validate_tools_compose; then
            doctor_ok "Compose file and .env are valid"
            compose_valid=1
        else
            doctor_fail "'docker compose config' failed; see the exact error above"
        fi
    else
        doctor_warn "Compose validation skipped: Docker CLI is not installed"
    fi
    if (( compose_valid )); then
        if check_tools_ports; then
            doctor_ok "Zoraxy host ports are available (or belong to this running stack)"
        else
            port_status=$?
            if (( port_status == 2 )); then
                doctor_warn "Zoraxy host-port availability could not be fully confirmed; resolve the unavailable host-socket or Docker checks above, or let Compose report a remaining bind conflict."
            else
                doctor_fail "Zoraxy host ports are invalid, duplicated, or already in use; see the exact holder above"
            fi
        fi
    elif command -v ss >/dev/null 2>&1; then
        doctor_info "Host-port validation was skipped because Compose configuration is invalid"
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
    if [[ -f "$TOOLS_ENV_FILE" ]] && grep -Eq '^[[:space:]]*ECON_PASSWORD[[:space:]]*=' "$TOOLS_ENV_FILE"; then
        doctor_warn "Legacy ECON_PASSWORD in .env is ignored. Move a password to every active [server:TAG] in $BRIDGE_CFG, then remove the stale line manually."
    fi
    if [[ -f "$BRIDGE_CFG" ]]; then
        if bridge_cfg_unreadable; then
            doctor_fail "Discord bridge config is not readable by uid 10001: 'sudo chgrp 10001 -- $BRIDGE_CFG && sudo chmod 640 -- $BRIDGE_CFG'"
        elif bridge_cfg_world_readable; then
            doctor_warn "Discord bridge config is world-readable and contains secrets; run '$0 prepare' to restrict it to private group-readable mode 640."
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
    if (( compose_valid )); then
        if tools_mount_inventory; then
            local mount_index
            for mount_index in "${!TOOLS_MOUNT_PATHS[@]}"; do
                doctor_check_dir "${TOOLS_MOUNT_LABELS[$mount_index]}" "${TOOLS_MOUNT_PATHS[$mount_index]}" \
                    "${TOOLS_MOUNT_UIDS[$mount_index]}" "${TOOLS_MOUNT_GIDS[$mount_index]}"
            done
        else
            doctor_fail "Could not resolve the host bind-mount settings; see the configuration errors above"
        fi
    else
        doctor_info "Bind-mount owner checks were skipped until Compose configuration is valid"
    fi

    # ── containers ──
    if (( docker_ok )); then
      for service in "${TOOLS_SERVICES[@]}"; do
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
                doctor_fail "discord-bridge: idle, cannot read $BRIDGE_CFG ('sudo chgrp 10001 -- $BRIDGE_CFG && sudo chmod 640 -- $BRIDGE_CFG' and 'sudo $0 restart')"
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
            "")  doctor_info "Zoraxy management: whether an account exists is unknown — open http://127.0.0.1:$(tools_setting ZORAXY_ADMIN_PORT 8000)/ (Login page = an account exists, Account Setup = none)" ;;
            0)   doctor_info "Zoraxy management: no administrator yet — the first visit shows 'Account Setup' (create your own login)" ;;
            *)   doctor_ok "Zoraxy management: $admins administrator account(s); a forgotten one: '$0 zoraxy-admin-reset'" ;;
        esac
    fi

    # ── the studio ──
    if service_running editor-studio; then
        if output="$(compose_tools exec -T editor-studio php tools/check-balance.php 2>&1)"; then
            doctor_ok "Editor Studio: $output"
        else
            doctor_warn "Editor Studio Balance: $(printf '%s\n' "$output" | tail -n 1)"
        fi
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
            doctor_check_url "Studio Balance" "${gateway}studio/tuning.html"
            doctor_check_url "Translation editor" "${gateway}translations/"
            doctor_check_url "Skins API" "${gateway}skins-api/health"
        else
            doctor_warn "curl not found: the HTTP checks were skipped"
        fi
    fi
    else
        doctor_info "Container, Discord, database, and HTTP checks were skipped because Docker is unavailable"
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
    local label="$1" dir="$2" expected_uid="${3:-}" expected_gid="${4:-}"
    local owner group mode
    if [[ ! -d "$dir" ]]; then
        doctor_warn "$label: $dir is missing; run '$0 prepare' to create only the missing bind directory"
        return 0
    fi
    if [[ -z "$expected_uid" ]]; then
        doctor_ok "$label: $dir"
        return 0
    fi
    owner="$(stat -c %u "$dir" 2>/dev/null || echo '?')"
    group="$(stat -c %g "$dir" 2>/dev/null || echo '?')"
    mode="$(stat -c %a "$dir" 2>/dev/null || echo '?')"
    if [[ "$owner:$group" == "$expected_uid:$expected_gid" ]]; then
        doctor_ok "$label: $dir (owner $owner:$group, mode $mode)"
    else
        doctor_warn "$label: $dir is owned by $owner:$group (mode $mode), container writes as $expected_uid:$expected_gid. Update leaves ownership unchanged; if writes fail, back up first and repair deliberately with 'sudo chown -R $expected_uid:$expected_gid -- $dir' or set matching IDs in $TOOLS_ENV_FILE."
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
    local entrypoint
    for entrypoint in "$WEB_TOOLS_DIR/editor-studio/docker/entrypoint.sh" "$WEB_TOOLS_DIR/zoraxy/entrypoint.sh"; do
        if [[ -f "$entrypoint" ]] && ! sh -n "$entrypoint"; then
            warn "Invalid POSIX shell syntax: $entrypoint"
            rc=1
        fi
    done
    local service
    for service in "${TOOLS_SERVICES[@]}"; do
        if ! grep -qE "^[[:space:]]{2}${service}:" "$WEB_TOOLS_DIR/docker-compose.yml"; then
            warn "Managed service '$service' is missing from docker-compose.yml"
            rc=1
        fi
    done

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
        trap 'rm -rf -- "$parser_test" "${parser_test}".*' EXIT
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

        link_dir="${parser_test}.linkdir"
        mkdir -p "$link_dir"
        printf 'LINKED=before\n' > "$link_dir/source.env"
        ln -s source.env "$link_dir/.env"
        TOOLS_ENV_FILE="$link_dir/.env"
        set_env_value LINKED after >/dev/null
        [[ -L "$TOOLS_ENV_FILE" ]]
        [[ "$(env_file_value LINKED fallback)" == "after" ]]
        [[ "$(cat "$link_dir/source.env")" == 'LINKED=after' ]]

        TOOLS_ENV_FILE="$parser_test"
        printf 'EDITOR_STUDIO_SYNC_CONFIG=1\n' >> "$TOOLS_ENV_FILE"
        if guard_update_config >/dev/null 2>&1; then
            exit 1
        fi
    ); then
        log ".env parsing tests passed."
    else
        warn ".env parsing tests FAILED."
        rc=1
    fi

    if ! bash "$WEB_TOOLS_DIR/scripts/tests/update-safety.sh"; then
        warn "Update-safety regression tests FAILED."
        rc=1
    fi

    if ! bash "$WEB_TOOLS_DIR/scripts/tests/studio-route.sh"; then
        warn "Studio route recovery test FAILED."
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

    if ! grep -Fq 'EDITOR_STUDIO_SYNC_CONFIG' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'git status --porcelain --untracked-files=normal' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'Docker Compose 2.20 or newer' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq ':snapshot_images' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq ':rollback_update' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq ':bootstrap_code' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'git clone --' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'tools.dataDir' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'git pull --ff-only' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'no merge was attempted and no conflict was created' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq -- '--env-file "%TOOLS_ENV_FILE%"' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq -- '--project-directory "%TOOLS_DATA_DIR%"' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'docker commit --pause=true' "$WEB_TOOLS_DIR/run_docker_stack.bat" ||
        ! grep -Fq 'call :compose build --pull --parallel' "$WEB_TOOLS_DIR/run_docker_stack.bat"; then
        warn "Windows wrapper is missing its clean-clone, separate-data-path, saved-config, Git, full-image-update or recovery safeguards."
        rc=1
    fi

    # file-sync is plain Bash: its regression tests run offline on the host.
    if [[ -x $WEB_TOOLS_DIR/tools/file-sync/tests/run.sh ]]; then
        log "file-sync tests (offline, no network)..."
        if bash "$WEB_TOOLS_DIR/tools/file-sync/tests/run.sh" >/dev/null; then
            log "file-sync tests passed."
        else
            warn "file-sync tests FAILED (details: bash tools/file-sync/tests/run.sh)."
            rc=1
        fi
    fi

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

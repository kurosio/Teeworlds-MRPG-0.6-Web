#!/usr/bin/env bash
# systemd unit and logrotate installation.
# Sourced by tools.sh; this file is not a standalone command.

stop_and_disable_unit() {
    local service_name="$1" unit_files
    if ! unit_files="$(run_sudo systemctl list-unit-files 2>/dev/null)"; then
        warn "Could not verify the systemd unit list; refusing to remove $service_name."
        return 1
    fi
    if ! awk -v unit="$service_name" '$1 == unit { found=1 } END { exit !found }' <<<"$unit_files"; then
        warn "Systemd does not list $service_name; refusing to remove its unit file."
        return 1
    fi

    run_sudo systemctl stop "$service_name" || { warn "Could not stop $service_name."; return 1; }
    run_sudo systemctl disable "$service_name" || { warn "Could not disable $service_name."; return 1; }
    run_sudo systemctl reset-failed "$service_name" || true
}

install_root_file() {
    local target="$1" mode="$2" tmpfile rc
    tmpfile="$(mktemp)" || return 1
    if cat > "$tmpfile" && run_sudo install -m "$mode" "$tmpfile" "$target"; then
        rc=0
    else
        rc=1
    fi
    rm -f -- "$tmpfile" || rc=1
    return "$rc"
}

tools_service_is_active() { run_sudo systemctl is-active --quiet "$TOOLS_SERVICE_NAME"; }
tools_unit_present() { has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; }

# Update only the known generated unit. Custom units and intentional timeout
# overrides are left untouched.
tools_update_generated_unit_start_timeout() {
    tools_unit_present || return 0
    [[ ! -L "$TOOLS_SERVICE_UNIT_PATH" ]] || return 0

    local workdir="${TOOLS_CODE_DIR//%/%%}" unit_text current temp
    unit_text="$(cat "$TOOLS_SERVICE_UNIT_PATH" 2>/dev/null)" || return 0
    [[ "$unit_text" == *"Description=MMO Tee Worlds tools stack ("* ]] || return 0
    grep -Fxq "ExecStart=\"$workdir/tools.sh\" compose-up" <<<"$unit_text" || return 0
    grep -Fxq "ExecStop=\"$workdir/tools.sh\" compose-down" <<<"$unit_text" || return 0
    [[ "$(grep -c '^ExecStart=' <<<"$unit_text")" == 1 && "$(grep -c '^ExecStop=' <<<"$unit_text")" == 1 ]] || return 0

    current="$(sed -n 's/^TimeoutStartSec=//p' <<<"$unit_text" | head -n 1)"
    [[ "$current" == "1800" ]] || return 0

    temp="$(mktemp)" || return 1
    if ! awk '
        /^TimeoutStartSec=1800$/ { print "TimeoutStartSec=240"; next }
        { print }
    ' "$TOOLS_SERVICE_UNIT_PATH" > "$temp" || ! run_sudo install -m 0644 "$temp" "$TOOLS_SERVICE_UNIT_PATH"; then
        rm -f -- "$temp"
        warn "Could not apply the bounded startup timeout to the generated systemd unit."
        return 1
    fi
    rm -f -- "$temp"
    run_sudo systemctl daemon-reload || return 1
    log "Updated the generated systemd startup timeout to 240 seconds."
}

tools_migrate_unit_checkout() {
    tools_unit_present || return 0
    local old_exec="$TOOLS_DATA_DIR/tools.sh" new_exec="$TOOLS_CODE_DIR/tools.sh" unit_text temp backup
    old_exec="${old_exec//%/%%}"
    new_exec="${new_exec//%/%%}"
    unit_text="$(cat "$TOOLS_SERVICE_UNIT_PATH" 2>/dev/null || true)"
    [[ "$unit_text" == *"Description=MMO Tee Worlds tools stack"* ]] || return 0
    grep -Fxq "ExecStart=\"$old_exec\" compose-up" <<<"$unit_text" || return 0
    [[ "$(grep -c '^ExecStart=' <<<"$unit_text")" == 1 && "$(grep -c '^ExecStop=' <<<"$unit_text")" == 1 ]] || return 0
    grep -Eq '^ExecStop=.* compose down$' <<<"$unit_text" || return 0
    [[ ! -L "$TOOLS_SERVICE_UNIT_PATH" ]] || { warn "Refusing to migrate a symlinked systemd unit: $TOOLS_SERVICE_UNIT_PATH"; return 1; }

    backup="$TOOLS_SERVICE_UNIT_PATH.pre-clean-checkout"
    if [[ ! -e "$backup" ]] && ! run_sudo cp -a -- "$TOOLS_SERVICE_UNIT_PATH" "$backup"; then
        warn "Could not back up the generated systemd unit before migration: $TOOLS_SERVICE_UNIT_PATH"
        return 1
    fi
    temp="$(mktemp)" || { warn "Could not create a temporary systemd unit."; return 1; }
    if ! awk -v start="ExecStart=\"$new_exec\" compose-up" -v stop="ExecStop=\"$new_exec\" compose-down" \
        '/^ExecStart=/ { print start; next } /^ExecStop=/ { print stop; next } { print }' \
        "$TOOLS_SERVICE_UNIT_PATH" > "$temp" || ! run_sudo install -m 0644 "$temp" "$TOOLS_SERVICE_UNIT_PATH"; then
        rm -f -- "$temp"
        warn "Could not migrate the generated systemd unit to $TOOLS_CODE_DIR."
        return 1
    fi
    rm -f -- "$temp"
    run_sudo systemctl daemon-reload || return 1
    log "Migrated the generated systemd unit to the clean code checkout; preserved its data and other settings."
}

tools_start_unit() { ensure_tools_log_dir && run_sudo systemctl start "$TOOLS_SERVICE_NAME"; }
tools_restart_unit() { ensure_tools_log_dir && run_sudo systemctl restart "$TOOLS_SERVICE_NAME"; }

# Reconcile active units through Compose to avoid user-defined ExecStop.
tools_activate_stack() {
    if tools_unit_present; then
        if tools_service_is_active; then
            compose_up_core || return 1
            log "Existing active systemd unit preserved; containers reconciled through Compose."
        else
            run_sudo systemctl reset-failed "$TOOLS_SERVICE_NAME" >/dev/null 2>&1 || true
            run_sudo systemctl start "$TOOLS_SERVICE_NAME" || return 1
            log "Existing systemd unit preserved and started."
        fi
    else
        compose_up_core
    fi
}

create_tools_logrotate_config() {
    print_header "CREATE TOOLS LOGROTATE CONFIG"

    ensure_tools_log_dir || return 1
    if [[ -e "$LOGROTATE_FILE" || -L "$LOGROTATE_FILE" ]]; then
        if [[ -f "$LOGROTATE_FILE" ]]; then
            log "Existing logrotate configuration preserved: $LOGROTATE_FILE"
            return 0
        fi
        warn "Logrotate path exists but is not a regular file: $LOGROTATE_FILE"
        return 1
    fi

    if ! install_root_file "$LOGROTATE_FILE" 0600 <<EOF2
$TOOLS_LOG_FILE {
    daily
    rotate 14
    compress
    delaycompress
    missingok
    notifempty
    copytruncate
    create 0640 $SERVICE_USER $SERVICE_GROUP
}
EOF2
    then
        warn "Could not install logrotate configuration: $LOGROTATE_FILE"
        return 1
    fi

    log "Logrotate config installed: $LOGROTATE_FILE"
}

tools_install_failure() {
    local message="$1" unit_created="$2" logrotate_created="$3"
    local enabled_before="$4" unit_existed="$5"
    warn "$message"

    if (( unit_created )); then
        run_sudo systemctl disable "$TOOLS_SERVICE_NAME" >/dev/null 2>&1 || true
        run_sudo rm -f -- "$TOOLS_SERVICE_UNIT_PATH" || warn "Could not remove the new unit: $TOOLS_SERVICE_UNIT_PATH"
        run_sudo systemctl daemon-reload >/dev/null 2>&1 || true
    elif (( unit_existed && ! enabled_before )); then
        run_sudo systemctl disable "$TOOLS_SERVICE_NAME" >/dev/null 2>&1 || true
    fi
    if (( logrotate_created )); then
        run_sudo rm -f -- "$LOGROTATE_FILE" || warn "Could not remove the new logrotate file: $LOGROTATE_FILE"
    fi

    if (( TOOLS_RECOVERY_ACTIVE )); then tools_recovery_restore_stack 1 || true; fi
    tools_diagnostics
    return 1
}

# Build first; only remove unit/logrotate files created by a failed first install.
install_tools_unit() {
    print_header "INSTALL TOOLS SYSTEMD SERVICE (DOCKER)"

    local unit_existed=0 unit_created=0 logrotate_existed=0 logrotate_created=0 enabled_before=0
    if [[ -e "$TOOLS_SERVICE_UNIT_PATH" || -L "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] || die "Systemd unit path exists but is not a regular file: $TOOLS_SERVICE_UNIT_PATH"
        unit_existed=1
        if run_sudo systemctl is-enabled --quiet "$TOOLS_SERVICE_NAME"; then
            enabled_before=1
        fi
    fi
    if [[ -e "$LOGROTATE_FILE" || -L "$LOGROTATE_FILE" ]]; then
        logrotate_existed=1
    fi

    if ! ensure_tools_docker; then
        warn "Docker is required for the tools stack ($TOOLS_COMPOSE_FILE): nothing was installed. Install Docker, or run '$0 install --no-systemd' (Docker is still required)."
        return 1
    fi
    if ! prepare_tools_stack; then
        tools_diagnostics
        warn "Tools stack preparation failed; host service configuration was left unchanged."
        return 1
    fi
    if ! preflight_tools_stack; then
        tools_diagnostics
        warn "Tools stack preflight failed; host service configuration was left unchanged."
        return 1
    fi
    tools_recovery_begin || return 1

    if ! tools_pull_and_build_images; then
        tools_install_failure "The tools images could not be prepared; systemd configuration was left unchanged." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
        return 1
    fi
    if ! create_tools_logrotate_config; then
        (( ! logrotate_existed )) && [[ -e "$LOGROTATE_FILE" || -L "$LOGROTATE_FILE" ]] && logrotate_created=1
        tools_install_failure "Logrotate setup failed; existing configuration was left unchanged." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
        return 1
    fi
    if (( ! logrotate_existed )) && [[ -e "$LOGROTATE_FILE" || -L "$LOGROTATE_FILE" ]]; then
        logrotate_created=1
    fi
    detect_docker_service

    if ! run_as_user "$SERVICE_USER" "$DOCKER_BIN" info >/dev/null 2>&1; then
        tools_install_failure "User '$SERVICE_USER' cannot use Docker. Add it to the docker group or set SERVICE_USER=root; the existing unit was not changed." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
        return 1
    fi

    if (( unit_existed )); then
        if ! tools_migrate_unit_checkout || ! tools_update_generated_unit_start_timeout; then
            tools_install_failure "Could not safely reconcile the generated systemd unit." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
            return 1
        fi
        log "Existing systemd unit preserved: $TOOLS_SERVICE_UNIT_PATH"
    else
        local workdir="${TOOLS_CODE_DIR//%/%%}"
        local docker_service="${DOCKER_SERVICE//%/%%}"
        local log_file="${TOOLS_LOG_FILE//%/%%}"
        local exec="$TOOLS_CODE_DIR/tools.sh"

        if [[ ! -x "$exec" ]]; then
            tools_install_failure "The clean code checkout is not executable: $exec (the executable bit must be tracked by Git)." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
            return 1
        fi

        # Mark it before writing so a partially created file is removed on failure.
        unit_created=1
        if ! install_root_file "$TOOLS_SERVICE_UNIT_PATH" 0644 <<EOF2
[Unit]
Description=MMO Tee Worlds tools stack (Zoraxy: Editor Studio, skins_api, Discord bridge, translation editor)
After=network-online.target $docker_service
Wants=network-online.target
Requires=$docker_service

[Service]
Type=oneshot
RemainAfterExit=yes
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$workdir
ExecStart="$workdir/tools.sh" compose-up
ExecStop="$workdir/tools.sh" compose-down
TimeoutStartSec=240
TimeoutStopSec=120
StandardOutput=append:$log_file
StandardError=append:$log_file

[Install]
WantedBy=multi-user.target
EOF2
        then
            tools_install_failure "Could not install systemd unit: $TOOLS_SERVICE_UNIT_PATH" "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
            return 1
        fi
        if ! run_sudo systemctl daemon-reload; then
            tools_install_failure "systemctl daemon-reload failed; see 'systemctl status $TOOLS_SERVICE_NAME'." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
            return 1
        fi
        log "Systemd unit installed: $TOOLS_SERVICE_UNIT_PATH"
    fi

    if ! run_sudo systemctl enable "$TOOLS_SERVICE_NAME"; then
        tools_install_failure "Could not enable $TOOLS_SERVICE_NAME for autostart." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
        return 1
    fi
    if ! tools_activate_stack; then
        tools_install_failure "The tools service did not start; see the exact systemd, Compose, port and mount diagnostics above." "$unit_created" "$logrotate_created" "$enabled_before" "$unit_existed"
        return 1
    fi

    tools_recovery_discard
    tools_service_report
}

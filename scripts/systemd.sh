#!/usr/bin/env bash
# systemd unit and logrotate installation.
# Sourced by tools.sh; this file is not a standalone command.

stop_and_disable_unit() {
    local service_name="$1"
    local unit_files
    unit_files="$(run_sudo systemctl list-unit-files 2>/dev/null || true)"
    if grep -Fq "$service_name" <<<"$unit_files"; then
        run_sudo systemctl stop "$service_name" || true
        run_sudo systemctl disable "$service_name" || true
        run_sudo systemctl reset-failed "$service_name" || true
    fi
}

install_root_file() {
    local target="$1" mode="$2" tmpfile
    tmpfile="$(mktemp)"
    cat > "$tmpfile"
    run_sudo install -m "$mode" "$tmpfile" "$target"
    rm -f "$tmpfile"
}

tools_service_is_active() {
    run_sudo systemctl is-active --quiet "$TOOLS_SERVICE_NAME"
}

create_tools_logrotate_config() {
    print_header "CREATE TOOLS LOGROTATE CONFIG"

    ensure_tools_log_dir || warn "The log directory is missing: the unit will not start until it exists."
    install_root_file "$LOGROTATE_FILE" 0600 <<EOF2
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

    log "Logrotate config installed: $LOGROTATE_FILE"
}

# Creates (or recreates) the systemd unit, enables it for autostart, builds the
# images and starts the stack.
install_tools_unit() {
    print_header "INSTALL TOOLS SYSTEMD SERVICE (DOCKER)"

    if ! ensure_docker; then
        die "Docker is required for the tools stack ($TOOLS_COMPOSE_FILE): nothing was installed. Install Docker, or run '$0 install --no-systemd' (Docker is still required)."
    fi
    require_docker
    prepare_tools_stack || die "Tools stack preparation failed (see the messages above)."
    create_tools_logrotate_config
    detect_docker_service

    if [[ "$SERVICE_USER" != "root" && $EUID -ne 0 ]] && ! sudo -u "$SERVICE_USER" "$DOCKER_BIN" info >/dev/null 2>&1; then
        warn "User '$SERVICE_USER' cannot use Docker: the service will fail. Set SERVICE_USER=root or add it to the docker group."
    fi

    stop_and_disable_unit "$TOOLS_SERVICE_NAME"

    # % is a specifier in unit files.
    local docker_bin="${DOCKER_BIN//%/%%}"
    local workdir="${WEB_TOOLS_DIR//%/%%}"
    local docker_service="${DOCKER_SERVICE//%/%%}"
    local log_file="${TOOLS_LOG_FILE//%/%%}"

    # systemd opens the append: target before it spawns anything: create it now.
    ensure_tools_log_dir || die "The log directory of $TOOLS_LOG_FILE cannot be created: check TOOLS_LOG_FILE."

    # ExecStart runs the wrapper itself: a checkout whose file mode got lost
    # (copied from Windows or an archive) would fail with "Permission denied".
    local exec="$WEB_TOOLS_DIR/tools.sh"
    if [[ -f "$exec" && ! -x "$exec" ]]; then
        if chmod +x "$exec" 2>/dev/null || run_sudo chmod +x "$exec" 2>/dev/null; then
            log "Made $exec executable."
        else
            warn "Cannot make $exec executable: run 'chmod +x $exec', then '$0 install'."
        fi
    fi

    install_root_file "$TOOLS_SERVICE_UNIT_PATH" 0644 <<EOF2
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
# The routes are written by the zoraxy container's entry point on start, so
# this command only has to bring every container up and wait for health.
ExecStart="$workdir/tools.sh" compose-up
ExecStop="$docker_bin" compose down --remove-orphans
TimeoutStartSec=1800
TimeoutStopSec=120
StandardOutput=append:$log_file
StandardError=append:$log_file

[Install]
WantedBy=multi-user.target
EOF2

    run_sudo systemctl daemon-reload
    run_sudo systemctl enable "$TOOLS_SERVICE_NAME"
    log "Tools service unit recreated and enabled for autostart: $TOOLS_SERVICE_UNIT_PATH"

    if ! build_tools_images; then
        die "The images of the tools stack were not built (see the messages above)."
    fi

    if run_sudo systemctl start "$TOOLS_SERVICE_NAME"; then
        log "Tools service started."
        tools_service_report
        return 0
    fi

    warn "Tools service did not start."
    tools_diagnostics
    die "The tools service did not start (see the diagnostics above)."
}

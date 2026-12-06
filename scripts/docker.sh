#!/usr/bin/env bash
# Docker Compose, installation, provisioning, service catalog and diagnostics.
# Sourced by tools.sh; this file is not a standalone command.

docker_available() {
    local bin="${DOCKER_BIN:-$(command -v docker 2>/dev/null || true)}"
    [[ -n "$bin" ]] || return 1
    "$bin" info >/dev/null 2>&1
}

require_docker() {
    local bin="${DOCKER_BIN:-$(command -v docker 2>/dev/null || true)}"
    [[ -n "$bin" ]] || die "Docker not found. The tools stack runs in Docker ($TOOLS_COMPOSE_FILE): install it with 'sudo env INSTALL_DOCKER=1 $0 install' or see https://docs.docker.com/engine/install/"
    if ! "$bin" info >/dev/null 2>&1; then
        if [[ $EUID -eq 0 ]]; then
            die "Docker is installed ($bin) but the daemon does not answer: check 'systemctl status ${DOCKER_SERVICE:-docker.service}' and 'journalctl -u ${DOCKER_SERVICE:-docker.service}'."
        fi
        die "Docker is installed ($bin) but not usable by $(id -un). Run 'sudo usermod -aG docker $(id -un)' and log in again, or run this script through sudo."
    fi
    DOCKER_BIN="$bin"

    local version
    version="$("$bin" compose version --short 2>/dev/null | head -n 1 || true)"
    version="${version#v}"
    [[ "$version" =~ ^([0-9]+)\.([0-9]+) ]] || die "'docker compose version' failed: Docker Compose v2 is required (https://docs.docker.com/compose/install/)."
    if (( BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 20) )); then
        die "Docker Compose $version is too old: optional service includes need 2.20 or newer."
    fi
    log "Docker Compose $version ($bin)"
}

compose_tools() {
    ( cd "$WEB_TOOLS_DIR" && "${DOCKER_BIN:-docker}" compose "$@" )
}

validate_tools_compose() {
    if ! compose_tools config -q; then
        warn "'docker compose config' failed in $WEB_TOOLS_DIR: check $TOOLS_COMPOSE_FILE and $TOOLS_ENV_FILE (see the messages above)."
        return 1
    fi
}

install_docker() {
    local answer="" pm="" distro="" codename="" arch=""

    if [[ "$INSTALL_DOCKER" != "1" ]]; then
        if [[ ! -t 0 ]]; then
            warn "Docker is not installed and this run is not interactive."
            warn "Install it (https://docs.docker.com/engine/install/) or run again with INSTALL_DOCKER=1."
            return 1
        fi
        read -r -p "Docker is not installed. Install Docker Engine + Compose v2 from the official Docker repository now? [Y/n] " answer || answer="n"
    fi
    case "${answer:-y}" in
        ""|[yY]|[yY][eE][sS]) ;;
        *)
            log "Docker installation skipped."
            return 1
            ;;
    esac

    for pm in apt-get dnf yum; do
        command -v "$pm" >/dev/null 2>&1 || pm=""
        [[ -n "$pm" ]] && break
    done
    if [[ -z "$pm" ]]; then
        warn "No supported package manager (apt-get, dnf, yum): install Docker manually, https://docs.docker.com/engine/install/"
        return 1
    fi

    print_header "INSTALL DOCKER"
    if [[ "$pm" == "apt-get" ]]; then
        # shellcheck disable=SC1091
        distro="$(. /etc/os-release && printf '%s' "${ID:-}")"
        # shellcheck disable=SC1091
        codename="$(. /etc/os-release && printf '%s' "${VERSION_CODENAME:-}")"
        if [[ "$distro" != "ubuntu" && "$distro" != "debian" ]] || [[ -z "$codename" ]]; then
            warn "Unsupported distribution for the automatic install ($distro $codename): https://docs.docker.com/engine/install/"
            return 1
        fi
        arch="$(dpkg --print-architecture)"
        if ! {
            run_sudo env DEBIAN_FRONTEND=noninteractive apt-get update &&
            run_sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y ca-certificates curl &&
            run_sudo install -m 0755 -d /etc/apt/keyrings &&
            run_sudo curl -fsSL "https://download.docker.com/linux/$distro/gpg" -o /etc/apt/keyrings/docker.asc &&
            run_sudo chmod a+r /etc/apt/keyrings/docker.asc &&
            printf 'deb [arch=%s signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/%s %s stable\n' \
                "$arch" "$distro" "$codename" | run_sudo tee /etc/apt/sources.list.d/docker.list >/dev/null &&
            run_sudo apt-get update &&
            run_sudo env DEBIAN_FRONTEND=noninteractive apt-get install -y \
                docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
        }; then
            warn "Docker installation failed (see the messages above)."
            return 1
        fi
    else
        if ! {
            run_sudo "$pm" install -y dnf-plugins-core &&
            run_sudo "$pm" config-manager --add-repo https://download.docker.com/linux/centos/docker-ce.repo &&
            run_sudo "$pm" install -y docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
        }; then
            warn "Docker installation failed (see the messages above)."
            return 1
        fi
    fi

    detect_docker_service
    run_sudo systemctl enable --now "$DOCKER_SERVICE" || true
    local _
    for _ in {1..30}; do
        if docker_available; then
            log "Docker installed and running."
            return 0
        fi
        sleep 1
    done
    warn "Docker was installed but does not answer: check 'systemctl status $DOCKER_SERVICE'."
    return 1
}

ensure_docker() {
    if docker_available; then
        return 0
    fi

    if [[ -z "$(command -v docker 2>/dev/null || true)" ]]; then
        install_docker
        return $?
    fi

    # installed, but the daemon does not answer: it may simply be stopped
    detect_docker_service
    warn "Docker is installed but does not answer: starting $DOCKER_SERVICE."
    if run_sudo systemctl start "$DOCKER_SERVICE" 2>/dev/null; then
        local _
        for _ in {1..15}; do
            docker_available && return 0
            sleep 1
        done
    fi
    warn "Docker ($DOCKER_SERVICE) is not usable: check 'systemctl status $DOCKER_SERVICE' and 'journalctl -u $DOCKER_SERVICE'."
    if [[ $EUID -ne 0 ]]; then
        warn "A user needs the docker group for Docker: 'sudo usermod -aG docker $(id -un)' and log in again, or run this script through sudo."
    fi
    return 1
}

bridge_token_is_set() {
    local token=""
    token="$(env_file_value DISCORD_BOT_TOKEN '')"
    [[ -n "$token" ]] && return 0
    [[ -f "$BRIDGE_CFG" ]] || return 1
    token="$(sed -n '/^[[:space:]]*\[discord\]/,/^[[:space:]]*\[/p' "$BRIDGE_CFG" \
             | sed -n 's/^[[:space:]]*token[[:space:]]*=[[:space:]]*//p' | tail -n 1)"
    token="$(printf '%s' "$token" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
    case "$token" in
        ""|"...."|YOUR_DISCORD_BOT_TOKEN) return 1 ;;
    esac
    return 0
}

check_tools_ports() {
    command -v ss >/dev/null 2>&1 || return 0
    if [[ -n "$(compose_tools ps -q 2>/dev/null)" ]]; then
        return 0
    fi

    local key port holders
    for key in ZORAXY_HTTP_PORT ZORAXY_ADMIN_PORT; do
        port="$(env_file_value "$key" '')"
        [[ "$port" =~ ^[0-9]+$ ]] || continue
        holders="$(ss -ltnpH "sport = :$port" 2>/dev/null || true)"
        [[ -n "$holders" ]] || continue
        warn "Port $port ($key) is already in use: $(printf '%s' "$holders" | head -n 1)"
        warn "  Stop that process or change $key in $TOOLS_ENV_FILE."
    done
}

provision_zoraxy_routes() {
    ensure_dir_exists "$ZORAXY_CONFIG_DIR"
    ensure_dir_exists "$WEB_TOOLS_DIR/zoraxy/plugin"
    if [[ $EUID -eq 0 && "$TOOLS_UID" != "0" ]]; then
        run_sudo chown -R "$TOOLS_UID:$TOOLS_GID" "$WEB_TOOLS_DIR/zoraxy" 2>/dev/null || true
    fi
    if ! command -v python3 >/dev/null 2>&1 ||
        ! python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 10))' 2>/dev/null; then
        if ! docker_available; then
            die "Zoraxy provisioning needs Python 3.10+ or a running Docker daemon."
        fi
        require_docker
        compose_tools run --rm --no-deps zoraxy-provisioner \
            || die "Zoraxy routes were not provisioned (see the message above)."
    else
        [[ -f "$ZORAXY_PROVISIONER" ]] || die "Zoraxy route provisioner not found: $ZORAXY_PROVISIONER"
        PYTHONDONTWRITEBYTECODE=1 python3 "$ZORAXY_PROVISIONER" \
            --config-dir "$ZORAXY_CONFIG_DIR" --env-file "$TOOLS_ENV_FILE" --catalog "$SERVICE_CATALOG" \
            || die "Zoraxy routes were not provisioned (see the message above)."
    fi
    # A config-only change is applied by starting Zoraxy after this function.
    log "Zoraxy gateway: $(tools_gateway_url)"
}

services_python() {
    if command -v python3 >/dev/null 2>&1 &&
        python3 -c 'import sys; raise SystemExit(sys.version_info < (3, 10))' 2>/dev/null; then
        PYTHONDONTWRITEBYTECODE=1 python3 "$SERVICE_MANAGER" \
            --catalog "$SERVICE_CATALOG" --output "$SERVICE_COMPOSE_FILE" "$@"
        return
    fi
    require_docker
    local image
    image="$(env_file_value ZORAXY_IMAGE zoraxydocker/zoraxy:v3.3.5)"
    "${DOCKER_BIN:-docker}" run --rm --user "$(id -u):$(id -g)" \
        -e PYTHONDONTWRITEBYTECODE=1 \
        -v "$WEB_TOOLS_DIR/zoraxy:/work/zoraxy" \
        -v "$WEB_TOOLS_DIR:/work" \
        --entrypoint python3 "$image" /work/zoraxy/services.py "$@"
}

manage_service() {
    local action="${1:-list}"
    shift || true
    print_header "MANAGE WEB SERVICES"
    [[ -f "$SERVICE_MANAGER" ]] || die "Service manager not found: $SERVICE_MANAGER"
    services_python "$action" "$@"
    if [[ "$action" == "add" || "$action" == "remove" ]]; then
        provision_zoraxy_routes
        if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] && tools_service_is_active; then
            run_sudo systemctl restart "$TOOLS_SERVICE_NAME"
            log "Running stack restarted with the updated service catalog."
        elif docker_available && [[ -n "$(compose_tools ps -q 2>/dev/null)" ]]; then
            restart_zoraxy
        else
            log "Catalog updated. Run '$0 start' when the stack should be running."
        fi
    fi
}

pull_tools_images() {
    local names=() name rest
    while IFS=$'\t' read -r name rest; do
        [[ -n "$name" ]] && names+=("$name")
    done < <(services_python list)
    compose_tools pull zoraxy "${names[@]}"
}

prepare_tools_stack() {
    print_header "PREPARE TOOLS STACK (DOCKER)"

    if [[ ! -f "$TOOLS_COMPOSE_FILE" ]]; then
        warn "Compose file not found: $TOOLS_COMPOSE_FILE — the tools service is skipped (set WEB_TOOLS_DIR)."
        return 1
    fi

    ensure_dir_exists "$WEB_TOOLS_DIR"

    # The containers write into directories of the host as the owner of the project.
    local owner_uid owner_gid
    owner_uid="$(stat -c %u "$WEB_TOOLS_DIR")"
    owner_gid="$(stat -c %g "$WEB_TOOLS_DIR")"
    TOOLS_UID="${TOOLS_UID:-$owner_uid}"
    TOOLS_GID="${TOOLS_GID:-$owner_gid}"

    if [[ ! -f "$TOOLS_ENV_FILE" ]]; then
        [[ -f "$TOOLS_ENV_EXAMPLE" ]] || die "Neither $TOOLS_ENV_FILE nor its example $TOOLS_ENV_EXAMPLE exists."
        cp "$TOOLS_ENV_EXAMPLE" "$TOOLS_ENV_FILE"
        chmod 600 "$TOOLS_ENV_FILE" 2>/dev/null || true
        log "Created $TOOLS_ENV_FILE from $TOOLS_ENV_EXAMPLE"
    fi
    if [[ ! -f "$BRIDGE_CFG" ]]; then
        [[ -f "$BRIDGE_CFG_EXAMPLE" ]] || die "Neither $BRIDGE_CFG nor its example $BRIDGE_CFG_EXAMPLE exists."
        cp "$BRIDGE_CFG_EXAMPLE" "$BRIDGE_CFG"
        chmod 600 "$BRIDGE_CFG" 2>/dev/null || true
        log "Created $BRIDGE_CFG from $BRIDGE_CFG_EXAMPLE"
    fi
    if [[ $EUID -eq 0 && "$TOOLS_UID" != "0" ]]; then
        # created by root: the owner of the project must be able to edit them
        chown "$TOOLS_UID:$TOOLS_GID" "$TOOLS_ENV_FILE" "$BRIDGE_CFG" 2>/dev/null || true
    fi

    # Repair bare relative path values (MAPS_DIR=maps): Compose would parse
    # them as named volumes and "docker compose config" would fail with
    # 'refers to undefined volume maps'. Must run before anything reads them.
    normalize_path_env_values

    ensure_env_value HOST_UID "$TOOLS_UID"
    ensure_env_value HOST_GID "$TOOLS_GID"
    ensure_env_value BIND_ADDRESS "127.0.0.1"
    ensure_env_value ZORAXY_HTTP_PORT "80"
    ensure_env_value ZORAXY_ADMIN_PORT "8000"
    ensure_env_value ZORAXY_IMAGE "zoraxydocker/zoraxy:v3.3.5"
    if [[ "$TOOLS_UID" != "0" ]]; then
        ensure_env_value EDITOR_STUDIO_UID "$TOOLS_UID"
        ensure_env_value EDITOR_STUDIO_GID "$TOOLS_GID"
    elif [[ "$TOOLS_FIX_PERMISSIONS" == "1" ]]; then
        # Apache of the studio image does not run as root: it keeps uid 33
        # (www-data) and gets the directories it writes.
        local dir
        for dir in "$WEB_TOOLS_DIR/editor-studio/data" "$WEB_TOOLS_DIR/editor-studio/scenarios" \
                   "$(tools_host_path "$(env_file_value MAPS_DIR ../maps)")"; do
            if [[ -d "$dir" ]]; then
                run_sudo chown -R 33:33 "$dir"
                log "Owner of $dir set to 33:33 (the user of the studio container)."
            else
                warn "Directory not found: $dir"
            fi
        done
    fi

    # Standalone checkout (this repository cloned on its own, without the main
    # repository next to it): the shipped ../maps-style defaults point outside
    # the checkout and do not exist here. While they are still the defaults
    # and their targets are missing, move them inside this checkout and
    # create the directories. Explicitly configured paths are never touched.
    if is_standalone_checkout; then
        local standalone_changed=0
        # "./" prefix, not a bare name: Compose reads "maps:/target" as the
        # named volume "maps" and refuses the project without a top-level
        # volumes entry for it.
        if [[ "$(env_file_value MAPS_DIR '')" == "../maps" && ! -d "$(tools_host_path "$(env_file_value MAPS_DIR ../maps)")" ]]; then
            set_env_value MAPS_DIR "./maps"
            standalone_changed=1
        fi
        if [[ "$(env_file_value MAPRES_DIR '')" == "../data/mapres" && ! -d "$(tools_host_path "$(env_file_value MAPRES_DIR ../data/mapres)")" ]]; then
            set_env_value MAPRES_DIR "./data/mapres"
            standalone_changed=1
        fi
        if [[ "$(env_file_value TRANSLATION_ROOT '')" == "../server_lang" && ! -d "$(tools_host_path "$(env_file_value TRANSLATION_ROOT ../server_lang)")" ]]; then
            set_env_value TRANSLATION_ROOT "./server_lang"
            standalone_changed=1
        fi
        if [[ "$standalone_changed" == "1" ]]; then
            ensure_dir_exists "$WEB_TOOLS_DIR/maps"
            ensure_dir_exists "$WEB_TOOLS_DIR/data/mapres"
            ensure_dir_exists "$WEB_TOOLS_DIR/server_lang"
            # The directories were created after the 33:33 loop above, so give
            # maps/ the studio owner here (the studio keeps uid 33 when the
            # project itself belongs to root and must be able to save maps).
            if [[ $EUID -eq 0 && "$TOOLS_UID" == "0" && "$TOOLS_FIX_PERMISSIONS" == "1" ]]; then
                run_sudo chown 33:33 "$WEB_TOOLS_DIR/maps"
                log "Owner of $WEB_TOOLS_DIR/maps set to 33:33 (the user of the studio container)."
            fi
            log "Standalone web-tools checkout: MAPS_DIR/MAPRES_DIR/TRANSLATION_ROOT now point inside $WEB_TOOLS_DIR (maps/, data/mapres/, server_lang/)."
            log "Copy your maps, textures and translations there, or set absolute paths in $TOOLS_ENV_FILE."
        fi
    fi

    local translation_root maps_dir mapres_dir
    translation_root="$(tools_host_path "$(env_file_value TRANSLATION_ROOT ../server_lang)")"
    maps_dir="$(tools_host_path "$(env_file_value MAPS_DIR ../maps)")"
    mapres_dir="$(tools_host_path "$(env_file_value MAPRES_DIR ../data/mapres)")"
    if [[ ! -d "$translation_root" ]]; then
        if run_sudo mkdir -p "$translation_root"; then
            run_sudo chown "$TOOLS_UID:$TOOLS_GID" "$translation_root" 2>/dev/null || true
            log "Created $translation_root"
        else
            warn "Cannot create $translation_root"
        fi
    fi
    [[ -d "$maps_dir" ]] || warn "MAPS_DIR=$maps_dir does not exist: the studio will not see the maps."
    [[ -d "$mapres_dir" ]] || warn "MAPRES_DIR=$mapres_dir does not exist: the studio will not see the textures."
    if [[ ! -d "$maps_dir" || ! -d "$mapres_dir" ]]; then
        warn "Standalone web-tools checkout? Point MAPS_DIR/MAPRES_DIR/TRANSLATION_ROOT in $TOOLS_ENV_FILE to absolute paths on this server."
    fi

    services_python sync
    if [[ $EUID -eq 0 && "$TOOLS_UID" != "0" ]]; then
        run_sudo chown "$TOOLS_UID:$TOOLS_GID" "$SERVICE_CATALOG" "$SERVICE_COMPOSE_FILE" 2>/dev/null || true
    fi
    provision_zoraxy_routes
    check_tools_ports

    log "Tools stack prepared: $TOOLS_COMPOSE_FILE"
}

detect_docker_service() {
    if [[ -n "$DOCKER_SERVICE" ]]; then
        return 0
    fi
    local unit unit_files
    unit_files="$(run_sudo systemctl list-unit-files 2>/dev/null || true)"
    for unit in docker.service snap.docker.docker.service; do
        if grep -Eq "^${unit//./\\.}[[:space:]]" <<<"$unit_files"; then
            DOCKER_SERVICE="$unit"
            return 0
        fi
    done
    DOCKER_SERVICE=docker.service
}

build_tools_images() {
    print_header "BUILD TOOLS DOCKER IMAGES"
    require_docker
    validate_tools_compose || return 1
    if ! BUILDKIT_INLINE_CACHE=1 compose_tools build --parallel; then
        warn "Failed to build the images of the tools stack ($TOOLS_COMPOSE_FILE)."
        return 1
    fi
}

tools_diagnostics() {
    print_header "TOOLS SERVICE DIAGNOSTICS"
    run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager -n 20 2>&1 || true
    echo
    echo "--- $TOOLS_LOG_FILE (last 30 lines) ---"
    run_sudo tail -n 30 "$TOOLS_LOG_FILE" 2>/dev/null || true
    # The classic one: the unit cannot open its log before it runs anything,
    # so the failure mentions the output setup and nothing of the stack.
    local journal=""
    journal="$(run_sudo journalctl -u "$TOOLS_SERVICE_NAME" -n 50 --no-pager 2>/dev/null || true)"
    if grep -Fq 'Failed to set up standard output' <<<"$journal"; then
        echo
        echo "The service could not open its log file, so it stopped before running anything:"
        echo "  log file:   $TOOLS_LOG_FILE"
        echo "  directory:  ${TOOLS_LOG_FILE%/*}"
        if [[ ! -d "${TOOLS_LOG_FILE%/*}" ]]; then
            echo "The directory does not exist. Create it (or use the default inside the checkout):"
            echo "  sudo mkdir -p '${TOOLS_LOG_FILE%/*}'"
            echo "  sudo $0 install    # recreates the unit with the current log path"
        else
            echo "The directory exists: check that root may write there and that the path is correct."
        fi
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
    echo "What to check: free gateway port (ZORAXY_HTTP_PORT in $TOOLS_ENV_FILE),"
    echo "the permissions of the mounted directories, 'docker compose config' in $WEB_TOOLS_DIR,"
    echo "and the Zoraxy route files in $ZORAXY_CONFIG_DIR/conf/proxy."
    echo "Then run: sudo $0 install"
}

tools_service_report() {
    local password_line gateway
    gateway="$(tools_gateway_url)"
    echo
    log "The tools stack is running through Zoraxy:"
    echo "  Gateway:              $gateway"
    echo "  Editor Studio:        ${gateway}studio/"
    echo "  skins_api:            ${gateway}skins-api/health"
    echo "  Web translate editor: ${gateway}translations/"
    show_tools_urls
    if [[ "$(env_file_value BIND_ADDRESS 127.0.0.1)" == "127.0.0.1" ]]; then
        log "The gateway is published on 127.0.0.1 only: set BIND_ADDRESS=0.0.0.0 in $TOOLS_ENV_FILE to reach it from another machine."
    fi

    # the studio prints the password when it creates the database
    password_line="$(compose_tools logs --no-log-prefix editor-studio 2>/dev/null \
                     | grep -F 'Пароль администратора: ' | grep -vF 'без изменений' | tail -n 1 || true)"
    if [[ -n "$password_line" ]]; then
        log "Editor Studio — ${password_line#"${password_line%%[![:space:]]*}"}"
    fi

    if [[ -z "$(compose_tools ps -q --status running discord-bridge 2>/dev/null)" ]]; then
        warn "The Discord bridge container is not running: 'sudo $0 logs'."
    elif ! bridge_token_is_set; then
        log "Discord bridge: idle until a bot token is set in $BRIDGE_CFG ([discord] token) or DISCORD_BOT_TOKEN in $TOOLS_ENV_FILE."
    fi
    log "Open the gateway in a browser and create the Zoraxy administrator on its first visit (see 'sudo $0 urls')."
    log "Check everything: sudo $0 doctor"
}

compose_up_core() {
    local build_flag="${1:-}" name
    local services=(zoraxy skins-api editor-studio web-translate-editor)
    require_docker
    validate_tools_compose || return 1
    while IFS=$'\t' read -r name rest; do
        [[ -n "$name" ]] && services+=("$name")
    done < <(services_python list)
    if [[ "$build_flag" == "--build" ]]; then
        compose_tools up -d --build --wait "${services[@]}" || return 1
    else
        compose_tools up -d --wait "${services[@]}" || return 1
    fi
    if ! compose_tools up -d --no-deps discord-bridge; then
        warn "The Discord bridge did not start (optional): 'sudo $0 logs' shows why."
    fi
}


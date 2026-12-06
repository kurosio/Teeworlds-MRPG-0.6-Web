#!/usr/bin/env bash
# Docker, Compose, installation and diagnostics.
# Sourced by tools.sh; this file is not a standalone command.

docker_available() {
    local bin="${DOCKER_BIN:-$(command -v docker 2>/dev/null || true)}"
    [[ -n "$bin" ]] || return 1
    "$bin" info >/dev/null 2>&1
}

require_docker() {
    local bin="${DOCKER_BIN:-$(command -v docker 2>/dev/null || true)}"
    [[ -n "$bin" ]] || die "Docker not found. Install it (https://docs.docker.com/engine/install/) or run 'sudo env INSTALL_DOCKER=1 $0 install'."
    if ! "$bin" info >/dev/null 2>&1; then
        if [[ $EUID -eq 0 ]]; then
            die "Docker is installed ($bin) but the daemon does not answer: check 'systemctl status ${DOCKER_SERVICE:-docker.service}'."
        fi
        die "Docker is installed ($bin) but not usable by $(id -un): run 'sudo usermod -aG docker $(id -un)' and log in again, or run this script through sudo."
    fi
    DOCKER_BIN="$bin"

    local version
    version="$("$bin" compose version --short 2>/dev/null | head -n 1 || true)"
    version="${version#v}"
    [[ "$version" =~ ^([0-9]+)\.([0-9]+) ]] || die "'docker compose version' failed: Docker Compose v2 is required."
    log "Docker Compose $version ($bin)"
}

compose_tools() {
    ( cd "$WEB_TOOLS_DIR" && "${DOCKER_BIN:-docker}" compose "$@" )
}

validate_tools_compose() {
    if ! compose_tools config -q; then
        warn "'docker compose config' failed in $WEB_TOOLS_DIR: check $TOOLS_COMPOSE_FILE and $TOOLS_ENV_FILE."
        return 1
    fi
}

detect_docker_service() {
    [[ -n "$DOCKER_SERVICE" ]] && return 0
    local unit_files
    unit_files="$(run_sudo systemctl list-unit-files 2>/dev/null || true)"
    if grep -Eq '^snap\.docker\.docker\.service[[:space:]]' <<<"$unit_files"; then
        DOCKER_SERVICE=snap.docker.docker.service
    else
        DOCKER_SERVICE=docker.service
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
        read -r -p "Docker is not installed. Install Docker Engine + Compose v2 now? [Y/n] " answer || answer="n"
    fi
    case "${answer:-y}" in
        ""|[yY]|[yY][eE][sS]) ;;
        *) log "Docker installation skipped."; return 1 ;;
    esac

    for pm in apt-get dnf; do
        command -v "$pm" >/dev/null 2>&1 || pm=""
        [[ -n "$pm" ]] && break
    done
    if [[ -z "$pm" ]]; then
        warn "No supported package manager (apt-get, dnf): install Docker manually, https://docs.docker.com/engine/install/"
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

    # Installed, but the daemon does not answer: it may simply be stopped.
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
        warn "A user needs the docker group: 'sudo usermod -aG docker $(id -un)' and log in again, or run this script through sudo."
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
    [[ -n "$(compose_tools ps -q 2>/dev/null)" ]] && return 0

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

# Give a mounted directory to the container user, but only when it differs:
# a recursive chown of a large maps/ directory on every start would be slow.
tools_chown_tree() {
    local dir="$1" uid="$2" gid="$3"
    [[ -d "$dir" ]] || return 0
    [[ "$(stat -c %u "$dir" 2>/dev/null)" == "$uid" ]] &&
        [[ "$(stat -c %g "$dir" 2>/dev/null)" == "$gid" ]] && return 0
    if ! run_sudo chown -R "$uid:$gid" "$dir" 2>/dev/null; then
        warn "Cannot change the owner of $dir to $uid:$gid: run as sudo or chown it yourself."
        return 0
    fi
    log "Owner of $dir set to $uid:$gid."
}

# Create .env and bridge.cfg when missing, set the uid/gid the containers write
# with, and make sure the mounted directories exist.
prepare_tools_stack() {
    print_header "PREPARE TOOLS STACK (DOCKER)"

    if [[ ! -f "$TOOLS_COMPOSE_FILE" ]]; then
        warn "Compose file not found: $TOOLS_COMPOSE_FILE (set WEB_TOOLS_DIR)."
        return 1
    fi

    # The containers write into directories of the host as their owner.
    local owner_uid owner_gid
    owner_uid="$(stat -c %u "$WEB_TOOLS_DIR")"
    owner_gid="$(stat -c %g "$WEB_TOOLS_DIR")"
    TOOLS_UID="${TOOLS_UID:-$owner_uid}"
    TOOLS_GID="${TOOLS_GID:-$owner_gid}"

    if [[ ! -f "$TOOLS_ENV_FILE" ]]; then
        [[ -f "$TOOLS_ENV_EXAMPLE" ]] || die "Neither $TOOLS_ENV_FILE nor $TOOLS_ENV_EXAMPLE exists."
        cp "$TOOLS_ENV_EXAMPLE" "$TOOLS_ENV_FILE"
        chmod 600 "$TOOLS_ENV_FILE" 2>/dev/null || true
        log "Created $TOOLS_ENV_FILE from $TOOLS_ENV_EXAMPLE"
    fi
    if [[ ! -f "$BRIDGE_CFG" ]]; then
        [[ -f "$BRIDGE_CFG_EXAMPLE" ]] || die "Neither $BRIDGE_CFG nor $BRIDGE_CFG_EXAMPLE exists."
        cp "$BRIDGE_CFG_EXAMPLE" "$BRIDGE_CFG"
        chmod 600 "$BRIDGE_CFG" 2>/dev/null || true
        log "Created $BRIDGE_CFG from $BRIDGE_CFG_EXAMPLE"
    fi
    if [[ $EUID -eq 0 && "$TOOLS_UID" != "0" ]]; then
        chown "$TOOLS_UID:$TOOLS_GID" "$TOOLS_ENV_FILE" "$BRIDGE_CFG" 2>/dev/null || true
    fi

    # Compose reads a bare MAPS_DIR=maps as a named volume and refuses the
    # project; keep the values path-shaped.
    normalize_path_env_values

    # A run as root keeps the users of the images (www-data 33, node 1000):
    # writing the uid 0 into .env would make the containers write as root.
    if [[ "$TOOLS_UID" != "0" ]]; then
        ensure_env_value HOST_UID "$TOOLS_UID"
        ensure_env_value HOST_GID "$TOOLS_GID"
        ensure_env_value EDITOR_STUDIO_UID "$TOOLS_UID"
        ensure_env_value EDITOR_STUDIO_GID "$TOOLS_GID"
    fi
    # Everything else (ports, image tag, upstreams) has its default in
    # .env.example and docker-compose.yml: it is not copied into .env here.

    # Directories mounted from the host. A missing one is created: Docker would
    # otherwise make it root-owned and the containers could not write into it.
    local studio_data studio_scenarios maps_dir mapres_dir translations_dir
    studio_data="$WEB_TOOLS_DIR/editor-studio/data"
    studio_scenarios="$WEB_TOOLS_DIR/editor-studio/scenarios"
    maps_dir="$(tools_host_path "$(env_file_value MAPS_DIR ./maps)")"
    mapres_dir="$(tools_host_path "$(env_file_value MAPRES_DIR ./data/mapres)")"
    translations_dir="$(tools_host_path "$(env_file_value TRANSLATION_ROOT ./server_lang)")"

    local dir
    for dir in "$studio_data" "$studio_scenarios" "$maps_dir" "$mapres_dir" \
        "$translations_dir" "$ZORAXY_CONFIG_DIR/conf/proxy"; do
        if [[ ! -d "$dir" ]]; then
            if run_sudo mkdir -p "$dir"; then
                log "Created $dir"
            else
                warn "Cannot create $dir"
            fi
        fi
    done

    # Who writes what: the studio saves data/, scenarios/ and maps/ as its
    # worker user (www-data 33 when the stack runs as root), the translation
    # editor saves server_lang/ as HOST_UID. Without root a directory of
    # another user is skipped with a warning.
    local studio_uid=33 studio_gid=33 editor_uid=1000 editor_gid=1000
    if [[ "$TOOLS_UID" != "0" ]]; then
        studio_uid="$TOOLS_UID"; studio_gid="$TOOLS_GID"
        editor_uid="$TOOLS_UID"; editor_gid="$TOOLS_GID"
    fi

    tools_chown_tree "$studio_data" "$studio_uid" "$studio_gid"
    tools_chown_tree "$studio_scenarios" "$studio_uid" "$studio_gid"
    tools_chown_tree "$maps_dir" "$studio_uid" "$studio_gid"
    tools_chown_tree "$translations_dir" "$editor_uid" "$editor_gid"

    if [[ ! -f "$ZORAXY_WWW_INDEX" ]]; then
        warn "Zoraxy landing page is missing: $ZORAXY_WWW_INDEX"
    fi

    validate_tools_compose || return 1
    check_tools_ports || true
    log "Tools stack prepared: $TOOLS_COMPOSE_FILE"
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

pull_tools_images() {
    compose_tools pull zoraxy
}

# Start (or update) every container and wait until they are healthy.
compose_up_core() {
    local build_flag="${1:-}"
    require_docker
    validate_tools_compose || return 1
    if [[ "$build_flag" == "--build" ]]; then
        compose_tools up -d --build --wait --remove-orphans || return 1
    else
        compose_tools up -d --wait --remove-orphans || return 1
    fi
}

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
    echo "What to check: a free ZORAXY_HTTP_PORT in $TOOLS_ENV_FILE, the permissions"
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

    if [[ -z "$(compose_tools ps -q --status running discord-bridge 2>/dev/null)" ]]; then
        warn "The Discord bridge container is not running: 'sudo $0 logs discord-bridge'."
    elif ! bridge_token_is_set; then
        log "Discord bridge: idle until a bot token is set in $BRIDGE_CFG ([discord] token) or DISCORD_BOT_TOKEN in $TOOLS_ENV_FILE."
    fi
    log "Open the gateway in a browser and create the Zoraxy administrator on its first visit."
    log "Check everything: sudo $0 doctor"
}

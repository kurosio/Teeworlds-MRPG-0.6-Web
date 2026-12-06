#!/usr/bin/env bash
# Configuration, environment files, paths and public URLs.
# Sourced by tools.sh after SCRIPT_DIR has been set.

WEB_TOOLS_DIR="${WEB_TOOLS_DIR:-$SCRIPT_DIR}"
# Parent directory: the main repository root when web-tools is its subdirectory.
PROJECT_DIR="${PROJECT_DIR:-$(dirname "$SCRIPT_DIR")}"

TOOLS_COMPOSE_FILE="${TOOLS_COMPOSE_FILE:-$WEB_TOOLS_DIR/docker-compose.yml}"
TOOLS_ENV_FILE="${TOOLS_ENV_FILE:-$WEB_TOOLS_DIR/.env}"
TOOLS_ENV_EXAMPLE="${TOOLS_ENV_EXAMPLE:-$WEB_TOOLS_DIR/.env.example}"
BRIDGE_CFG="${BRIDGE_CFG:-$WEB_TOOLS_DIR/tools/discord/bridge.cfg}"
BRIDGE_CFG_EXAMPLE="${BRIDGE_CFG_EXAMPLE:-$WEB_TOOLS_DIR/tools/discord/bridge.cfg.example}"
ZORAXY_CONFIG_DIR="${ZORAXY_CONFIG_DIR:-$WEB_TOOLS_DIR/zoraxy/config}"
ZORAXY_PROVISIONER="${ZORAXY_PROVISIONER:-$WEB_TOOLS_DIR/zoraxy/provision.py}"
SERVICE_MANAGER="${SERVICE_MANAGER:-$WEB_TOOLS_DIR/zoraxy/services.py}"
SERVICE_CATALOG="${SERVICE_CATALOG:-$WEB_TOOLS_DIR/zoraxy/services.json}"
SERVICE_COMPOSE_FILE="${SERVICE_COMPOSE_FILE:-$WEB_TOOLS_DIR/docker-compose.services.yml}"

TOOLS_SERVICE_NAME="${TOOLS_SERVICE_NAME:-mmoteeworlds-tools.service}"
TOOLS_SERVICE_UNIT_PATH="${TOOLS_SERVICE_UNIT_PATH:-/etc/systemd/system/$TOOLS_SERVICE_NAME}"
SERVICE_USER="${SERVICE_USER:-root}"
SERVICE_GROUP="${SERVICE_GROUP:-root}"

# Runtime state of the tools stack: the log file of the systemd unit.
#
# The path must exist at every service start. systemd opens the
# StandardOutput=/StandardError=append: targets itself, before it runs any
# ExecStartPre, so a missing directory fails the whole start with
# "Failed to set up standard output ... status=209/STDOUT" and the unit never
# reaches the ExecStartPre lines that used to create it. A fixed path under
# /root or /var only works when some earlier installer created it; after a
# reboot, a "systemctl restart" or a re-clone it is simply gone.
#
# Therefore the log lives next to the checkout, which always exists, and every
# command that starts the service re-creates the directory first. TOOLS_LOG_FILE
# (or LOG_DIR, kept for older environments) still overrides the location; an
# absolute path is required because the unit runs with WorkingDirectory set.
TOOLS_STATE_DIR="${TOOLS_STATE_DIR:-${LOG_DIR:-$WEB_TOOLS_DIR/var}}"
TOOLS_LOG_FILE="${TOOLS_LOG_FILE:-$TOOLS_STATE_DIR/tools.log}"
LOGROTATE_FILE="${LOGROTATE_FILE:-/etc/logrotate.d/mmoteeworlds-tools}"

DOCKER_BIN="${DOCKER_BIN:-}"
DOCKER_SERVICE="${DOCKER_SERVICE:-}"
# uid/gid of the containers that write into directories of the host
# (default: the owner of web-tools).
TOOLS_UID="${TOOLS_UID:-}"
TOOLS_GID="${TOOLS_GID:-}"
TOOLS_FIX_PERMISSIONS="${TOOLS_FIX_PERMISSIONS:-1}"
# 1 = install Docker (official repository) when it is missing; interactive runs
# ask instead (see install_docker).
INSTALL_DOCKER="${INSTALL_DOCKER:-0}"
# 1 = never use systemd: start/stop through plain "docker compose" (the
# --no-systemd flag does the same). No autostart unit is created then.
TOOLS_NO_SYSTEMD="${TOOLS_NO_SYSTEMD:-0}"
# Directory that marks a running systemd (overridable for tests/containers).
SYSTEMD_RUNTIME_DIR="${SYSTEMD_RUNTIME_DIR:-/run/systemd/system}"
# 1 = "update" does not run git pull (offline mirror, files synced by hand).
SKIP_GIT_PULL="${SKIP_GIT_PULL:-0}"

show_config_summary() {
    print_header "CONFIG SUMMARY"
    cat <<EOF2
SCRIPT_DIR=$SCRIPT_DIR
WEB_TOOLS_DIR=$WEB_TOOLS_DIR
PROJECT_DIR=$PROJECT_DIR
TOOLS_COMPOSE_FILE=$TOOLS_COMPOSE_FILE
TOOLS_ENV_FILE=$TOOLS_ENV_FILE
BRIDGE_CFG=$BRIDGE_CFG
ZORAXY_CONFIG_DIR=$ZORAXY_CONFIG_DIR
TOOLS_SERVICE_NAME=$TOOLS_SERVICE_NAME
TOOLS_SERVICE_UNIT_PATH=$TOOLS_SERVICE_UNIT_PATH
SERVICE_USER=$SERVICE_USER
SERVICE_GROUP=$SERVICE_GROUP
TOOLS_STATE_DIR=$TOOLS_STATE_DIR
TOOLS_LOG_FILE=$TOOLS_LOG_FILE
LOGROTATE_FILE=$LOGROTATE_FILE
DOCKER_BIN=${DOCKER_BIN:-docker}
DOCKER_SERVICE=${DOCKER_SERVICE:-auto}
TOOLS_UID=${TOOLS_UID:-owner of web-tools}
TOOLS_GID=${TOOLS_GID:-owner of web-tools}
TOOLS_FIX_PERMISSIONS=$TOOLS_FIX_PERMISSIONS
INSTALL_DOCKER=$INSTALL_DOCKER
TOOLS_NO_SYSTEMD=$TOOLS_NO_SYSTEMD
SKIP_GIT_PULL=$SKIP_GIT_PULL
EOF2
}

validate_config() {
    [[ -n "$WEB_TOOLS_DIR" ]] || die "WEB_TOOLS_DIR is empty"
    [[ -n "$TOOLS_COMPOSE_FILE" ]] || die "TOOLS_COMPOSE_FILE is empty"
    [[ -d "$WEB_TOOLS_DIR" ]] || die "web-tools directory not found: $WEB_TOOLS_DIR (set WEB_TOOLS_DIR)"
    [[ -f "$TOOLS_COMPOSE_FILE" ]] || die "Compose file not found: $TOOLS_COMPOSE_FILE — clone the full web-tools repository (or init the submodule: git submodule update --init web-tools)."
    # Absolute: the units run with WorkingDirectory=$WEB_TOOLS_DIR, so a
    # relative log path would resolve differently inside the service.
    [[ "$TOOLS_LOG_FILE" == /* ]] || die "TOOLS_LOG_FILE must be an absolute path, got: $TOOLS_LOG_FILE"
    log "Configuration validation passed."
}

check_dependencies() {
    local deps=(
        grep
        sed
        awk
        date
        tee
        mktemp
        stat
        find
    )

    local cmd
    for cmd in "${deps[@]}"; do
        require_command "$cmd"
    done
}

check_optional_dependencies() {
    local optional=(
        curl
        ss
        readlink
        pgrep
        pkill
        systemctl
        docker
        git
        logrotate
    )

    local cmd
    for cmd in "${optional[@]}"; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            warn "Optional command not found: $cmd"
        fi
    done
}

env_file_value() {
    local key="$1" default="${2:-}" value
    value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$TOOLS_ENV_FILE" 2>/dev/null | tail -n 1 || true)"
    value="$(printf '%s' "$value" | sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')"
    value="${value%\"}"; value="${value#\"}"
    value="${value%\'}"; value="${value#\'}"
    printf '%s' "${value:-$default}"
}

ensure_env_value() {
    local key="$1" value="$2"
    if [[ -n "$(env_file_value "$key" '')" ]]; then
        return 0
    fi
    if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$TOOLS_ENV_FILE"; then
        sed -i -E "s|^[[:space:]]*${key}[[:space:]]*=.*$|${key}=${value}|" "$TOOLS_ENV_FILE"
    else
        printf '%s=%s\n' "$key" "$value" >> "$TOOLS_ENV_FILE"
    fi
    log "Set $key=$value in $TOOLS_ENV_FILE"
}

set_env_value() {
    local key="$1" value="$2"
    if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$TOOLS_ENV_FILE"; then
        sed -i -E "s|^[[:space:]]*${key}[[:space:]]*=.*$|${key}=${value}|" "$TOOLS_ENV_FILE"
    else
        printf '%s=%s\n' "$key" "$value" >> "$TOOLS_ENV_FILE"
    fi
    log "Set $key=$value in $TOOLS_ENV_FILE"
}

# Compose short volume syntax ("source:target") treats a source that does not
# look like a path as the name of a Docker volume. A bare MAPS_DIR=maps then
# needs a top-level volumes entry and "docker compose config" refuses the
# whole project: service "editor-studio" refers to undefined volume maps.
# Repair bare relative values in the .env (older releases wrote them, and a
# hand edit can too) by giving them the ./ path shape. Absolute paths, the
# ../ defaults and already path-shaped values are never touched; empty values
# keep meaning "use the default of docker-compose.yml".
normalize_path_env_values() {
    local key value
    for key in MAPS_DIR MAPRES_DIR TRANSLATION_ROOT; do
        value="$(env_file_value "$key" '')"
        case "$value" in
            ''|.|..|/*|./*|../*|~/*|*:*) continue ;;
        esac
        set_env_value "$key" "./$value"
        log "Normalized $key=$value to ./$value in $TOOLS_ENV_FILE (Compose needs a path, not a volume name)."
    done
}

tools_host_path() {
    case "$1" in
        /*) printf '%s' "$1" ;;
        *)  printf '%s/%s' "$WEB_TOOLS_DIR" "${1#./}" ;;
    esac
}

is_standalone_checkout() {
    if [[ -f "$PROJECT_DIR/deploy.sh" && -f "$PROJECT_DIR/CMakeLists.txt" ]]; then
        return 1
    fi
    return 0
}

tools_public_host() {
    local bind host
    bind="$(env_file_value BIND_ADDRESS 127.0.0.1)"
    case "$bind" in
        127.0.0.1|localhost|::1|"") printf '127.0.0.1' ;;
        0.0.0.0|::|"*")
            host="$(hostname -I 2>/dev/null | awk '{print $1}')"
            printf '%s' "${host:-127.0.0.1}"
            ;;
        *) printf '%s' "$bind" ;;
    esac
}

tools_gateway_url() {
    local host port suffix=""
    host="$(tools_public_host)"
    port="$(env_file_value ZORAXY_HTTP_PORT 80)"
    [[ "$port" == "80" ]] || suffix=":$port"
    printf 'http://%s%s/' "$host" "$suffix"
}

show_tools_urls() {
    print_header "WEB TOOLS URLS (ZORAXY)"
    local gateway
    gateway="$(tools_gateway_url)"
    printf '  Gateway:              %s\n' "$gateway"
    printf '  Editor Studio:        %sstudio/\n' "$gateway"
    printf '  Translation editor:   %stranslations/\n' "$gateway"
    printf '  Skins API health:     %sskins-api/health\n' "$gateway"
    printf '  Skins renderer:       %sskins-api/render?name=default\n' "$gateway"
    local name path rest
    while IFS=$'\t' read -r name path rest; do
        [[ -n "$name" ]] && printf '  %-20s %s%s\n' "$name:" "${gateway%/}" "$path"
    done < <(services_python list)
    printf '  Zoraxy management:    http://127.0.0.1:%s/\n' "$(env_file_value ZORAXY_ADMIN_PORT 8000)"
    printf '\n  Remote management through an SSH tunnel:\n'
    printf '    ssh -L 8000:127.0.0.1:%s user@server\n' "$(env_file_value ZORAXY_ADMIN_PORT 8000)"
    printf '    then open http://127.0.0.1:8000\n'
}

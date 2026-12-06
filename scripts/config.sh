#!/usr/bin/env bash
# Configuration, paths and public URLs.
# Sourced by tools.sh after SCRIPT_DIR has been set.

WEB_TOOLS_DIR="${WEB_TOOLS_DIR:-$SCRIPT_DIR}"

TOOLS_COMPOSE_FILE="${TOOLS_COMPOSE_FILE:-$WEB_TOOLS_DIR/docker-compose.yml}"
TOOLS_ENV_FILE="${TOOLS_ENV_FILE:-$WEB_TOOLS_DIR/.env}"
TOOLS_ENV_EXAMPLE="${TOOLS_ENV_EXAMPLE:-$WEB_TOOLS_DIR/.env.example}"
BRIDGE_CFG="${BRIDGE_CFG:-$WEB_TOOLS_DIR/tools/discord/bridge.cfg}"
BRIDGE_CFG_EXAMPLE="${BRIDGE_CFG_EXAMPLE:-$WEB_TOOLS_DIR/tools/discord/bridge.cfg.example}"
ZORAXY_CONFIG_DIR="${ZORAXY_CONFIG_DIR:-$WEB_TOOLS_DIR/zoraxy/config}"
ZORAXY_ROUTE_FILE="${ZORAXY_ROUTE_FILE:-$ZORAXY_CONFIG_DIR/conf/proxy/web-tools.local.config}"
ZORAXY_PROVISIONER="${ZORAXY_PROVISIONER:-$WEB_TOOLS_DIR/zoraxy/provision.py}"
ZORAXY_WWW_INDEX="${ZORAXY_WWW_INDEX:-$WEB_TOOLS_DIR/zoraxy/www/html/index.html}"
# shellcheck disable=SC2034 # read from the functions of scripts/checks.sh
ZORAXY_MARKER="managed-by-teeworlds-tools"

TOOLS_SERVICE_NAME="${TOOLS_SERVICE_NAME:-mmoteeworlds-tools.service}"
TOOLS_SERVICE_UNIT_PATH="${TOOLS_SERVICE_UNIT_PATH:-/etc/systemd/system/$TOOLS_SERVICE_NAME}"
SERVICE_USER="${SERVICE_USER:-root}"
SERVICE_GROUP="${SERVICE_GROUP:-root}"

# Log of the systemd unit. The path must exist at every start: systemd opens
# StandardOutput=append: itself, before it runs anything. It lives inside the
# checkout (always present) and every start recreates the directory.
TOOLS_STATE_DIR="${TOOLS_STATE_DIR:-${LOG_DIR:-$WEB_TOOLS_DIR/var}}"
TOOLS_LOG_FILE="${TOOLS_LOG_FILE:-$TOOLS_STATE_DIR/tools.log}"
LOGROTATE_FILE="${LOGROTATE_FILE:-/etc/logrotate.d/mmoteeworlds-tools}"

DOCKER_BIN="${DOCKER_BIN:-}"
DOCKER_SERVICE="${DOCKER_SERVICE:-}"
TOOLS_UID="${TOOLS_UID:-}"
TOOLS_GID="${TOOLS_GID:-}"
# 1 = install Docker (official repository) when it is missing; interactive runs
# ask instead (see install_docker).
INSTALL_DOCKER="${INSTALL_DOCKER:-0}"
# 1 = never use systemd: start/stop through plain "docker compose".
TOOLS_NO_SYSTEMD="${TOOLS_NO_SYSTEMD:-0}"
SYSTEMD_RUNTIME_DIR="${SYSTEMD_RUNTIME_DIR:-/run/systemd/system}"
# 1 = "update" does not run git pull.
SKIP_GIT_PULL="${SKIP_GIT_PULL:-0}"

show_config_summary() {
    print_header "CONFIG SUMMARY"
    cat <<EOF2
SCRIPT_DIR=$SCRIPT_DIR
WEB_TOOLS_DIR=$WEB_TOOLS_DIR
TOOLS_COMPOSE_FILE=$TOOLS_COMPOSE_FILE
TOOLS_ENV_FILE=$TOOLS_ENV_FILE
BRIDGE_CFG=$BRIDGE_CFG
ZORAXY_CONFIG_DIR=$ZORAXY_CONFIG_DIR
ZORAXY_ROUTE_FILE=$ZORAXY_ROUTE_FILE
TOOLS_SERVICE_NAME=$TOOLS_SERVICE_NAME
TOOLS_SERVICE_UNIT_PATH=$TOOLS_SERVICE_UNIT_PATH
SERVICE_USER=$SERVICE_USER
TOOLS_LOG_FILE=$TOOLS_LOG_FILE
DOCKER_BIN=${DOCKER_BIN:-docker}
DOCKER_SERVICE=${DOCKER_SERVICE:-auto}
TOOLS_UID=${TOOLS_UID:-owner of the checkout}
TOOLS_GID=${TOOLS_GID:-owner of the checkout}
INSTALL_DOCKER=$INSTALL_DOCKER
TOOLS_NO_SYSTEMD=$TOOLS_NO_SYSTEMD
SKIP_GIT_PULL=$SKIP_GIT_PULL
EOF2
}

validate_config() {
    [[ -n "$WEB_TOOLS_DIR" ]] || die "WEB_TOOLS_DIR is empty"
    [[ -d "$WEB_TOOLS_DIR" ]] || die "web-tools directory not found: $WEB_TOOLS_DIR (set WEB_TOOLS_DIR)"
    [[ -f "$TOOLS_COMPOSE_FILE" ]] || die "Compose file not found: $TOOLS_COMPOSE_FILE — clone the full repository."
    [[ "$TOOLS_LOG_FILE" == /* ]] || die "TOOLS_LOG_FILE must be an absolute path, got: $TOOLS_LOG_FILE"
    log "Configuration validation passed."
}

check_dependencies() {
    local cmd
    for cmd in grep sed awk date tee mktemp stat find; do
        require_command "$cmd"
    done
}

check_optional_dependencies() {
    local cmd
    for cmd in curl ss systemctl docker git logrotate; do
        command -v "$cmd" >/dev/null 2>&1 || warn "Optional command not found: $cmd"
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
    [[ -n "$(env_file_value "$key" '')" ]] && return 0
    set_env_value "$key" "$value"
}

set_env_value() {
    local key="$1" value="$2"
    if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$TOOLS_ENV_FILE"; then
        sed -i -E "s|^[[:space:]]*${key}[[:space:]]*=.*$|${key}=${value}|" "$TOOLS_ENV_FILE"
    elif grep -Eq "^[[:space:]]*#[[:space:]]*${key}[[:space:]]*=" "$TOOLS_ENV_FILE"; then
        # The key is documented as a commented placeholder in .env.example:
        # fill it in where it stands instead of appending it at the end.
        sed -i -E "0,/^[[:space:]]*#[[:space:]]*${key}[[:space:]]*=.*$/s||${key}=${value}|" "$TOOLS_ENV_FILE"
    else
        printf '%s=%s\n' "$key" "$value" >> "$TOOLS_ENV_FILE"
    fi
    log "Set $key=$value in $TOOLS_ENV_FILE"
}

# Compose short volume syntax ("source:target") reads a source that does not
# look like a path as the name of a Docker volume, so a bare MAPS_DIR=maps
# breaks the whole project. Give such values the ./ path shape.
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

# The bridge image runs as uid 10001 (no passwd entry) and mounts bridge.cfg
# read-only: a file of another owner with mode 0600 is invisible there and the
# container idles as if no token were set. Detects that case on the host.
bridge_cfg_unreadable() {
    [[ -f "$BRIDGE_CFG" ]] || return 1
    local owner mode
    owner="$(stat -c %u "$BRIDGE_CFG" 2>/dev/null || echo 0)"
    mode="$(stat -c %a "$BRIDGE_CFG" 2>/dev/null || echo 0)"
    # 0644 and looser are readable by any uid; 0600/0640 belong to their owner.
    [[ "$owner" == "10001" ]] && return 1
    (( (8#$mode & 8#004) == 0 ))
}

bridge_token_is_set() {
    local token=""
    token="$(env_file_value DISCORD_BOT_TOKEN '')"
    [[ "$token" == *.* && "$token" != "...." ]] && return 0
    [[ -f "$BRIDGE_CFG" ]] || return 1
    token="$(sed -n '/^[[:space:]]*\[discord\]/,/^[[:space:]]*\[/p' "$BRIDGE_CFG" \
             | sed -n 's/^[[:space:]]*token[[:space:]]*=[[:space:]]*//p' | tail -n 1)"
    token="$(printf '%s' "$token" | sed 's/^[[:space:]]*//; s/[[:space:]]*$//')"
    # A real token contains dots ("MTIz.abc.def"); the placeholders of the
    # example file ("....", YOUR_DISCORD_BOT_TOKEN) and an empty value do not.
    [[ "$token" == *.* && "$token" != "...." ]] || return 1
    return 0
}

tools_host_path() {
    case "$1" in
        /*) printf '%s' "$1" ;;
        *)  printf '%s/%s' "$WEB_TOOLS_DIR" "${1#./}" ;;
    esac
}

tools_public_host() {
    local bind host
    bind="$(env_file_value BIND_ADDRESS 0.0.0.0)"
    case "$bind" in
        0.0.0.0|::|"*"|"")
            host="$(hostname -I 2>/dev/null | awk '{print $1}')"
            printf '%s' "${host:-127.0.0.1}"
            ;;
        ::1) printf '[::1]' ;;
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

tools_gateway_https_url() {
    local host port suffix=""
    host="$(tools_public_host)"
    port="$(env_file_value ZORAXY_HTTPS_PORT 443)"
    [[ "$port" == "443" ]] || suffix=":$port"
    printf 'https://%s%s/' "$host" "$suffix"
}

show_tools_urls() {
    local gateway https_gateway admin_port
    gateway="$(tools_gateway_url)"
    https_gateway="$(tools_gateway_https_url)"
    admin_port="$(env_file_value ZORAXY_ADMIN_PORT 8000)"
    printf '  Gateway:              %s\n' "$gateway"
    printf '  Gateway (HTTPS):      %s\n' "$https_gateway"
    printf '  Editor Studio:        %sstudio/\n' "$gateway"
    printf '  Translation editor:   %stranslations/\n' "$gateway"
    printf '  Skins API health:     %sskins-api/health\n' "$gateway"
    printf '  Skins renderer:       %sskins-api/render?name=default\n' "$gateway"
    printf '  Zoraxy management:    http://127.0.0.1:%s/\n' "$admin_port"
    printf '\n  Remote management through an SSH tunnel:\n'
    printf '    ssh -L %s:127.0.0.1:%s user@server\n' "$admin_port" "$admin_port"
    printf '    then open http://127.0.0.1:%s/\n' "$admin_port"
}

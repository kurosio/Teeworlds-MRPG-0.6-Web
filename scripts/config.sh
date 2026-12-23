#!/usr/bin/env bash
# Configuration, paths and public URLs.
# Sourced by tools.sh after SCRIPT_DIR has been set.

WEB_TOOLS_DIR="${WEB_TOOLS_DIR:-$SCRIPT_DIR}"
TOOLS_CODE_DIR="${TOOLS_CODE_DIR:-$WEB_TOOLS_DIR}"
TOOLS_DATA_DIR="${TOOLS_DATA_DIR:-$WEB_TOOLS_DIR}"
# The checkout only ever holds code. When both were the same folder (running
# tools.sh from the data folder, which older installs did), data moves to
# <data dir>/data — one rule, and 'update' always finds a clean worktree.
if [[ ${TOOLS_DATA_DIR%/} == "${TOOLS_CODE_DIR%/}" ]]; then
    TOOLS_DATA_ROOT="${TOOLS_DATA_ROOT:-$TOOLS_DATA_DIR/data}"
else
    TOOLS_DATA_ROOT="${TOOLS_DATA_ROOT:-$TOOLS_DATA_DIR}"
fi

# Every path below that holds data uses TOOLS_DATA_ROOT, never the checkout.

TOOLS_COMPOSE_FILE="${TOOLS_COMPOSE_FILE:-$TOOLS_CODE_DIR/docker-compose.yml}"
TOOLS_ENV_FILE="${TOOLS_ENV_FILE:-$TOOLS_DATA_ROOT/.env}"
TOOLS_ENV_EXAMPLE="${TOOLS_ENV_EXAMPLE:-$TOOLS_CODE_DIR/.env.example}"
BRIDGE_CFG="${BRIDGE_CFG:-$TOOLS_DATA_ROOT/tools/discord/bridge.cfg}"
BRIDGE_CFG_EXAMPLE="${BRIDGE_CFG_EXAMPLE:-$TOOLS_CODE_DIR/tools/discord/bridge.cfg.example}"
# Utilities with data. Every utility keeps its data at $TOOLS_DATA_DIR/tools/<name>,
# exactly like the Discord bridge: configuration, state and nothing executable.
# 'prepare' and 'update' guarantee the data folder of each one exists, which is
# all a utility that ships as plain files in the checkout needs on the host.
FILE_SYNC_DATA_DIR="${FILE_SYNC_DATA_DIR:-$TOOLS_DATA_ROOT/tools/file-sync}"
FILE_SYNC_CONFIG="${FILE_SYNC_CONFIG:-$FILE_SYNC_DATA_DIR/sync.conf}"
FILE_SYNC_CONFIG_EXAMPLE="${FILE_SYNC_CONFIG_EXAMPLE:-$TOOLS_CODE_DIR/tools/file-sync/sync.conf.example}"
# The utility's entry point (code, like the rest of the checkout).
FILE_SYNC_BIN="${FILE_SYNC_BIN:-$TOOLS_CODE_DIR/tools/file-sync/file-sync}"
# shellcheck disable=SC2034 # read by scripts/docker.sh and scripts/checks.sh
TOOLS_UTILITIES=("discord" "file-sync")
# Every path below that holds data uses TOOLS_DATA_ROOT, never the checkout.
ZORAXY_CONFIG_DIR="${ZORAXY_CONFIG_DIR:-$TOOLS_DATA_ROOT/zoraxy/config}"
ZORAXY_ROUTE_FILE="${ZORAXY_ROUTE_FILE:-$ZORAXY_CONFIG_DIR/conf/proxy/web-tools.local.config}"
ZORAXY_PROVISIONER="${ZORAXY_PROVISIONER:-$TOOLS_CODE_DIR/zoraxy/provision.py}"
ZORAXY_WWW_DIR="${ZORAXY_WWW_DIR:-$TOOLS_CODE_DIR/zoraxy/www}"
ZORAXY_WWW_INDEX="${ZORAXY_WWW_INDEX:-$ZORAXY_WWW_DIR/html/index.html}"
# shellcheck disable=SC2034 # read from the functions of scripts/checks.sh
ZORAXY_MARKER="managed-by-teeworlds-tools"

TOOLS_SERVICE_NAME="${TOOLS_SERVICE_NAME:-mmoteeworlds-tools.service}"
TOOLS_SERVICE_UNIT_PATH="${TOOLS_SERVICE_UNIT_PATH:-/etc/systemd/system/$TOOLS_SERVICE_NAME}"
SERVICE_USER="${SERVICE_USER:-root}"
SERVICE_GROUP="${SERVICE_GROUP:-root}"
TOOLS_SERVICES=(zoraxy skins-api editor-studio web-translate-editor discord-bridge)

# Systemd opens its log before ExecStart, so it lives with persistent data.
TOOLS_STATE_DIR="${TOOLS_STATE_DIR:-${LOG_DIR:-$TOOLS_DATA_ROOT/var}}"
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
TOOLS_CODE_DIR=$TOOLS_CODE_DIR
TOOLS_DATA_DIR=$TOOLS_DATA_DIR
TOOLS_DATA_ROOT=$TOOLS_DATA_ROOT
TOOLS_COMPOSE_FILE=$TOOLS_COMPOSE_FILE
TOOLS_ENV_FILE=$TOOLS_ENV_FILE
BRIDGE_CFG=$BRIDGE_CFG
FILE_SYNC_CONFIG=$FILE_SYNC_CONFIG
FILE_SYNC_BIN=$FILE_SYNC_BIN
ZORAXY_CONFIG_DIR=$ZORAXY_CONFIG_DIR
ZORAXY_ROUTE_FILE=$ZORAXY_ROUTE_FILE
TOOLS_SERVICE_NAME=$TOOLS_SERVICE_NAME
TOOLS_SERVICE_UNIT_PATH=$TOOLS_SERVICE_UNIT_PATH
SERVICE_USER=$SERVICE_USER
TOOLS_LOG_FILE=$TOOLS_LOG_FILE
DOCKER_BIN=${DOCKER_BIN:-docker}
DOCKER_SERVICE=${DOCKER_SERVICE:-auto}
TOOLS_UID=${TOOLS_UID:-owner of TOOLS_DATA_DIR}
TOOLS_GID=${TOOLS_GID:-owner of TOOLS_DATA_DIR}
INSTALL_DOCKER=$INSTALL_DOCKER
TOOLS_NO_SYSTEMD=$TOOLS_NO_SYSTEMD
SKIP_GIT_PULL=$SKIP_GIT_PULL
EOF2
}

validate_config() {
    [[ -n "$WEB_TOOLS_DIR" ]] || die "WEB_TOOLS_DIR is empty"
    [[ -d "$TOOLS_CODE_DIR" ]] || die "Code checkout not found: $TOOLS_CODE_DIR"
    [[ -f "$TOOLS_COMPOSE_FILE" ]] || die "Compose file not found: $TOOLS_COMPOSE_FILE — clone the full repository."
    [[ "$TOOLS_DATA_DIR" == /* ]] || die "TOOLS_DATA_DIR must be an absolute path, got: $TOOLS_DATA_DIR"
    [[ "$TOOLS_LOG_FILE" == /* ]] || die "TOOLS_LOG_FILE must be an absolute path, got: $TOOLS_LOG_FILE"
    log "Configuration validation passed."
}

check_dependencies() {
    local action="${1:-}"
    require_commands awk cat date grep head id rm sed stat tail tr

    case "$action" in
        install|prepare|start|restart|zoraxy|zoraxy-admin-reset)
            require_commands chmod chgrp chown cp mkdir ;;
    esac
    case "$action" in
        install|update|test)
            require_commands mktemp ;;
    esac
    case "$action" in
        install|update)
            require_commands cp install ;;
        test)
            require_commands ln mv readlink touch ;;
    esac
}

check_optional_dependencies() {
    local command
    for command in curl ss systemctl git logrotate; do
        command -v "$command" >/dev/null 2>&1 || warn "Optional command not found: $command"
    done
    if [[ -z "$DOCKER_BIN" ]] && ! command -v docker >/dev/null 2>&1; then
        warn "Optional command not found: docker"
    fi
}

env_value_unquote() {
    local value="$1" quote suffix
    value="${value#"${value%%[![:space:]]*}"}"
    quote="${value:0:1}"

    if [[ "$quote" == '"' || "$quote" == "'" ]]; then
        value="${value:1}"
        [[ "$value" == *"$quote"* ]] || return 1
        suffix="${value#*"$quote"}"
        suffix="${suffix#"${suffix%%[![:space:]]*}"}"
        case "$suffix" in
            ''|\#*) ;;
            *) return 1 ;;
        esac
        value="${value%%"$quote"*}"
    else
        case "$value" in
            *[[:space:]]#*) value="${value%%[[:space:]]#*}" ;;
        esac
        value="${value%"${value##*[![:space:]]}"}"
    fi

    printf '%s' "$value"
}

# Later assignments win; missing and empty values use the caller's default.
env_file_value() {
    local key="$1" default="${2-}" line raw='' value found=0
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "Invalid .env key: $key"
    [[ -f "$TOOLS_ENV_FILE" ]] || { printf '%s' "$default"; return; }

    while IFS= read -r line || [[ -n "$line" ]]; do
        [[ "$line" =~ ^[[:space:]]*# ]] && continue
        if [[ "$line" =~ ^[[:space:]]*${key}[[:space:]]*=(.*)$ ]]; then
            raw="${BASH_REMATCH[1]}"
            found=1
        fi
    done < "$TOOLS_ENV_FILE"

    if (( ! found )); then
        printf '%s' "$default"
        return
    fi
    if ! value="$(env_value_unquote "$raw")"; then
        die "Unclosed or malformed quoted value for $key in $TOOLS_ENV_FILE"
    fi
    printf '%s' "${value:-$default}"
}

# Match Compose's precedence: an explicitly set process environment variable
# wins over .env; `${VAR:-default}` treats that empty value as the default.
tools_setting() {
    local key="$1" default="${2-}" value
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "Invalid setting name: $key"
    if [[ ${!key+x} ]]; then
        value="${!key}"
        printf '%s' "${value:-$default}"
        return
    fi
    value="$(env_file_value "$key" "$default")"
    printf '%s' "$value"
}

guard_update_config() {
    local sync_config="${EDITOR_STUDIO_SYNC_CONFIG:-$(env_file_value EDITOR_STUDIO_SYNC_CONFIG 0)}"
    case "$sync_config" in
        1)
            warn "Update/rebuild aborted: EDITOR_STUDIO_SYNC_CONFIG=1 would reapply .env values to the existing Editor Studio database."
            warn "Set it to 0 for routine updates. Apply a deliberate sync separately with: tools.sh compose exec -e EDITOR_STUDIO_SYNC_CONFIG=1 editor-studio editor-studio-init"
            return 1
            ;;
        0|'') return 0 ;;
        *)
            warn "EDITOR_STUDIO_SYNC_CONFIG='$sync_config' is invalid; the Studio initializer treats it as 0 and preserves saved settings."
            return 0
            ;;
    esac
}

set_env_value() {
    local key="$1" value="$2" line temp mode owner group target="$TOOLS_ENV_FILE"
    local active=0 found=0
    [[ "$key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || die "Invalid .env key: $key"
    [[ -f "$TOOLS_ENV_FILE" ]] || die ".env file not found: $TOOLS_ENV_FILE"
    [[ "$value" != *$'\n'* && "$value" != *$'\r'* ]] || die "Newlines are not allowed in .env values ($key)"

    # Update the file behind a symlink, not the symlink itself. This keeps a
    # centrally managed .env link intact when paths or container IDs are fixed.
    if [[ -L "$TOOLS_ENV_FILE" ]]; then
        target="$(readlink -f -- "$TOOLS_ENV_FILE")" || die "Cannot resolve .env symlink: $TOOLS_ENV_FILE"
        [[ -f "$target" ]] || die ".env symlink does not point to a regular file: $TOOLS_ENV_FILE"
    fi

    grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$target" && active=1
    temp="$(mktemp "${target}.XXXXXX")" || die "Cannot create a temporary .env file"
    if ! {
        while IFS= read -r line || [[ -n "$line" ]]; do
            if (( active )) && [[ "$line" =~ ^[[:space:]]*${key}[[:space:]]*= ]]; then
                printf '%s=%s\n' "$key" "$value"
                found=1
            elif (( ! active && ! found )) && [[ "$line" =~ ^[[:space:]]*#[[:space:]]*${key}[[:space:]]*= ]]; then
                printf '%s=%s\n' "$key" "$value"
                found=1
            else
                printf '%s\n' "$line"
            fi
        done < "$target"
        if (( ! found )); then
            printf '%s=%s\n' "$key" "$value"
        fi
    } > "$temp"; then
        rm -f "$temp"
        die "Cannot update $TOOLS_ENV_FILE"
    fi

    mode="$(stat -c %a "$target")"
    owner="$(stat -c %u "$target")"
    group="$(stat -c %g "$target")"
    if [[ $EUID -eq 0 ]]; then
        chown "$owner:$group" "$temp" || { rm -f "$temp"; die "Cannot preserve .env ownership"; }
    fi
    chmod "$mode" "$temp" && mv -f "$temp" "$target" || {
        rm -f "$temp"
        die "Cannot save $TOOLS_ENV_FILE"
    }
    log "Updated $key in $TOOLS_ENV_FILE"
}

# The bridge image runs as uid/gid 10001. compose_tools adds a non-root config
# group when it has group-read access; private 0640 files stay non-world-readable.
bridge_cfg_unreadable() {
    [[ -f "$BRIDGE_CFG" ]] || return 1
    local owner group mode
    owner="$(stat -c %u "$BRIDGE_CFG" 2>/dev/null || echo 0)"
    group="$(stat -c %g "$BRIDGE_CFG" 2>/dev/null || echo 0)"
    mode="$(stat -c %a "$BRIDGE_CFG" 2>/dev/null || echo 0)"
    [[ "$mode" =~ ^[0-7]+$ ]] || return 0
    [[ "$owner" == "10001" ]] && (( (8#$mode & 8#400) != 0 )) && return 1
    [[ "$group" != "0" ]] && (( (8#$mode & 8#040) != 0 )) && return 1
    (( (8#$mode & 8#004) != 0 )) && return 1
    return 0
}

bridge_cfg_world_readable() {
    [[ -f "$BRIDGE_CFG" ]] || return 1
    local mode
    mode="$(stat -c %a "$BRIDGE_CFG" 2>/dev/null || echo 0)"
    [[ "$mode" =~ ^[0-7]+$ ]] || return 1
    (( (8#$mode & 8#004) != 0 ))
}

bridge_token_is_set() {
    local token=""
    token="$(tools_setting DISCORD_BOT_TOKEN '')"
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
        *)  printf '%s/%s' "$TOOLS_DATA_DIR" "${1#./}" ;;
    esac
}

tools_public_host() {
    local bind host
    bind="$(tools_setting BIND_ADDRESS 0.0.0.0)"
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
    port="$(tools_setting ZORAXY_HTTP_PORT 80)"
    [[ "$port" == "80" ]] || suffix=":$port"
    printf 'http://%s%s/' "$host" "$suffix"
}

tools_gateway_https_url() {
    local host port suffix=""
    host="$(tools_public_host)"
    port="$(tools_setting ZORAXY_HTTPS_PORT 443)"
    [[ "$port" == "443" ]] || suffix=":$port"
    printf 'https://%s%s/' "$host" "$suffix"
}

show_tools_urls() {
    local gateway https_gateway admin_port
    gateway="$(tools_gateway_url)"
    https_gateway="$(tools_gateway_https_url)"
    admin_port="$(tools_setting ZORAXY_ADMIN_PORT 8000)"
    printf '  Gateway:              %s\n' "$gateway"
    printf '  Gateway (HTTPS):      %s\n' "$https_gateway"
    printf '  Editor Studio:        %sstudio/\n' "$gateway"
    printf '  Translation editor:   %stranslations/\n' "$gateway"
    if [[ "$(tools_setting PHPMYADMIN 0)" == "1" ]]; then
        printf '  phpMyAdmin:          %sphpmyadmin/\n' "$gateway"
    fi
    printf '  Skins API health:     %sskins-api/health\n' "$gateway"
    printf '  Skins renderer:       %sskins-api/render?name=default\n' "$gateway"
    printf '  Zoraxy management:    http://127.0.0.1:%s/\n' "$admin_port"
    printf '\n  Remote management through an SSH tunnel:\n'
    printf '    ssh -L %s:127.0.0.1:%s user@server\n' "$admin_port" "$admin_port"
    printf '    then open http://127.0.0.1:%s/\n' "$admin_port"
}

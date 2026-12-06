#!/usr/bin/env bash
# Tools stack manager: every utility of the repository in Docker.
#
#   Editor Studio, skins_api, Discord bridge, web translation editor
#       web-tools/docker-compose.yml, systemd unit mmoteeworlds-tools (autostart)
#
# This script lives INSIDE web-tools on purpose: clone this repository (or the
# main repository with the web-tools submodule) on any server and manage the
# whole stack from here — no game-server deploy.sh, no git/cmake toolchain and
# no Python/Node/PHP on the host needed, only Docker (plus systemd for the
# autostart unit).
#
#   sudo ./tools.sh install     create the unit, enable autostart, build, start
#   sudo ./tools.sh update      git pull + rebuild the images + restart
#   sudo ./tools.sh doctor      check the whole stack and explain what to fix
#   sudo ./tools.sh test        Discord bridge unit tests + health endpoints
#   ./tools.sh start|stop|restart|status|logs|build|prepare|uninstall
#   ./tools.sh                  menu on a terminal; install (everything) without one
#
# Without systemd (a container, a dev machine) every command works through
# plain "docker compose": add --no-systemd or set TOOLS_NO_SYSTEMD=1.
#
# The game server itself (builds, C++ tests, mmoteeworlds-server/-relay units)
# is managed by ../deploy.sh in the main repository; it only delegates here.
#
# Contents
#    1. Configuration              every variable can be overridden from the environment
#    2. Common helpers             log/warn/die, run_sudo, validation, config summary
#    3. Docker + stack preparation .env, bridge.cfg, uid/gid, ports, images
#    4. Doctor                     check everything and explain what to fix
#    5. Systemd unit               mmoteeworlds-tools with autostart
#    6. Lifecycle                  start/stop/build/update/test/uninstall
#    7. CLI                        8. Menu   9. Main entry point
set -Eeuo pipefail

export LANG=C
export LC_ALL=C

# ============================================================
# 1. Configuration
# ============================================================
# Directory where this script lives — the web-tools checkout itself. Works the
# same as a subdirectory of the main repository, as a git submodule and as a
# standalone clone on a dedicated utilities server.
SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
WEB_TOOLS_DIR="${WEB_TOOLS_DIR:-$SCRIPT_DIR}"
# Parent directory: the main repository root when web-tools is its subdirectory.
PROJECT_DIR="${PROJECT_DIR:-$(dirname "$SCRIPT_DIR")}"

TOOLS_COMPOSE_FILE="${TOOLS_COMPOSE_FILE:-$WEB_TOOLS_DIR/docker-compose.yml}"
TOOLS_ENV_FILE="${TOOLS_ENV_FILE:-$WEB_TOOLS_DIR/.env}"
TOOLS_ENV_EXAMPLE="${TOOLS_ENV_EXAMPLE:-$WEB_TOOLS_DIR/.env.example}"
BRIDGE_CFG="${BRIDGE_CFG:-$WEB_TOOLS_DIR/tools/discord/bridge.cfg}"
BRIDGE_CFG_EXAMPLE="${BRIDGE_CFG_EXAMPLE:-$WEB_TOOLS_DIR/tools/discord/bridge.cfg.example}"

TOOLS_SERVICE_NAME="${TOOLS_SERVICE_NAME:-mmoteeworlds-tools.service}"
TOOLS_SERVICE_UNIT_PATH="${TOOLS_SERVICE_UNIT_PATH:-/etc/systemd/system/$TOOLS_SERVICE_NAME}"
SERVICE_USER="${SERVICE_USER:-root}"
SERVICE_GROUP="${SERVICE_GROUP:-root}"

LOG_DIR="${LOG_DIR:-/root/mmorpg/mmoteeworlds}"
TOOLS_LOG_FILE="${TOOLS_LOG_FILE:-$LOG_DIR/tools.log}"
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
# Launcher of the native tools stack (before Docker): removed on the first
# prepare. It lived in the main repository root, next to web-tools.
LEGACY_TOOLS_LAUNCHER="${TOOLS_LAUNCHER_SCRIPT:-$PROJECT_DIR/run_mmoteeworlds_tools.sh}"

# ============================================================
# 2. Common helpers
# ============================================================
print_header() {
    echo
    echo "============================================================"
    echo " $1"
    echo "============================================================"
}

log() {
    echo "[INFO] $(date '+%F %T') $*"
}

warn() {
    echo "[WARN] $*" >&2
}

die() {
    echo "[ERROR] $*" >&2
    exit 1
}

ensure_dir_exists() {
    local dir="$1"
    [[ -d "$dir" ]] || mkdir -p "$dir"
}

require_command() {
    command -v "$1" >/dev/null 2>&1 || die "Command not found: $1"
}

run_sudo() {
    if [[ $EUID -eq 0 ]]; then
        "$@"
    else
        sudo "$@"
    fi
}

validate_boolean_flag() {
    local name="$1"
    local value="$2"

    case "$value" in
        0|1) ;;
        *)
            die "$name must be 0 or 1, got: $value"
            ;;
    esac
}

# systemd mode: systemd is PID 1 (or at least its runtime directory exists)
# and the user did not ask for plain docker compose with --no-systemd.
has_systemd() {
    [[ "$TOOLS_NO_SYSTEMD" != "1" ]] || return 1
    command -v systemctl >/dev/null 2>&1 || return 1
    [[ -d "$SYSTEMD_RUNTIME_DIR" ]] || return 1
    return 0
}

show_config_summary() {
    print_header "CONFIG SUMMARY"
    cat <<EOF2
SCRIPT_DIR=$SCRIPT_DIR
WEB_TOOLS_DIR=$WEB_TOOLS_DIR
PROJECT_DIR=$PROJECT_DIR
TOOLS_COMPOSE_FILE=$TOOLS_COMPOSE_FILE
TOOLS_ENV_FILE=$TOOLS_ENV_FILE
BRIDGE_CFG=$BRIDGE_CFG
TOOLS_SERVICE_NAME=$TOOLS_SERVICE_NAME
TOOLS_SERVICE_UNIT_PATH=$TOOLS_SERVICE_UNIT_PATH
SERVICE_USER=$SERVICE_USER
SERVICE_GROUP=$SERVICE_GROUP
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
    log "Configuration validation passed."
}

# git is only needed by "update"; everything else works without a toolchain.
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
    )

    local cmd
    for cmd in "${optional[@]}"; do
        if ! command -v "$cmd" >/dev/null 2>&1; then
            warn "Optional command not found: $cmd"
        fi
    done
}

# Stops, disables and resets a unit that systemd still knows, so that the next
# start uses the new unit file.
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

# install_root_file PATH MODE < file text
# Installs the file read from stdin as root with the given mode.
install_root_file() {
    local target="$1" mode="$2" tmpfile
    tmpfile="$(mktemp)"
    cat > "$tmpfile"
    run_sudo install -m "$mode" "$tmpfile" "$target"
    rm -f "$tmpfile"
}

# write_unit_file UNIT_PATH < unit text
write_unit_file() {
    install_root_file "$1" 0644
}

tools_service_is_active() {
    run_sudo systemctl is-active --quiet "$TOOLS_SERVICE_NAME"
}

# ============================================================
# 3. Docker + stack preparation, 4. Doctor
# ============================================================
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
    if (( BASH_REMATCH[1] < 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] < 17) )); then
        die "Docker Compose $version is too old: 'docker compose up --wait' needs 2.17 or newer."
    fi
    log "Docker Compose $version ($bin)"
}

compose_tools() {
    ( cd "$WEB_TOOLS_DIR" && "${DOCKER_BIN:-docker}" compose "$@" )
}

# The compose file and .env must be valid before anything is built or started.
validate_tools_compose() {
    if ! compose_tools config -q; then
        warn "'docker compose config' failed in $WEB_TOOLS_DIR: check $TOOLS_COMPOSE_FILE and $TOOLS_ENV_FILE (see the messages above)."
        return 1
    fi
}

# Docker is missing: install Docker Engine + Compose v2 from the official
# repository of Docker (apt: Debian/Ubuntu, dnf/yum: Fedora/RHEL/CentOS).
# An interactive run asks; a non-interactive one needs INSTALL_DOCKER=1.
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

# Docker for the tools stack: use it when it runs, start a stopped daemon,
# install it when that is allowed. Returns 1 (with an explanation) when the
# stack cannot be managed; never aborts the script.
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

# True when the Discord bridge has a bot token (.env or [discord] of bridge.cfg).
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

# Ports of the stack that another process already listens on. Checked only when
# the stack is down: its own containers hold the ports while it runs.
check_tools_ports() {
    command -v ss >/dev/null 2>&1 || return 0
    if [[ -n "$(compose_tools ps -q 2>/dev/null)" ]]; then
        return 0
    fi

    local key port holders
    for key in STUDIO_PORT SKINS_API_PORT WEB_EDITOR_PORT; do
        port="$(env_file_value "$key" '')"
        [[ "$port" =~ ^[0-9]+$ ]] || continue
        holders="$(ss -ltnpH "sport = :$port" 2>/dev/null || true)"
        [[ -n "$holders" ]] || continue
        warn "Port $port ($key) is already in use: $(printf '%s' "$holders" | head -n 1)"
        warn "  Stop that process or change $key in $TOOLS_ENV_FILE."
    done
}

# Value of KEY in the .env of the stack (KEY=value lines; a comment, quotes and
# spaces around the value are dropped), or the default when it is absent/empty.
env_file_value() {
    local key="$1" default="${2:-}" value
    value="$(sed -n "s/^[[:space:]]*${key}[[:space:]]*=[[:space:]]*//p" "$TOOLS_ENV_FILE" 2>/dev/null | tail -n 1 || true)"
    value="$(printf '%s' "$value" | sed 's/[[:space:]]#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')"
    value="${value%\"}"; value="${value#\"}"
    value="${value%\'}"; value="${value#\'}"
    printf '%s' "${value:-$default}"
}

# Sets KEY=value in the .env of the stack unless the key already has a value.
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

# Sets KEY=value in the .env of the stack, replacing any existing value.
set_env_value() {
    local key="$1" value="$2"
    if grep -Eq "^[[:space:]]*${key}[[:space:]]*=" "$TOOLS_ENV_FILE"; then
        sed -i -E "s|^[[:space:]]*${key}[[:space:]]*=.*$|${key}=${value}|" "$TOOLS_ENV_FILE"
    else
        printf '%s=%s\n' "$key" "$value" >> "$TOOLS_ENV_FILE"
    fi
    log "Set $key=$value in $TOOLS_ENV_FILE"
}

# A directory of the host from .env: relative paths are relative to web-tools.
tools_host_path() {
    case "$1" in
        /*) printf '%s' "$1" ;;
        *)  printf '%s/%s' "$WEB_TOOLS_DIR" "$1" ;;
    esac
}

# True when web-tools is its own checkout (standalone clone, or a copy
# without the main repository): the parent directory has no deploy.sh +
# CMakeLists.txt pair marking the main repository root. Inside the main
# repository (subdirectory or submodule) this is false.
is_standalone_checkout() {
    if [[ -f "$PROJECT_DIR/deploy.sh" && -f "$PROJECT_DIR/CMakeLists.txt" ]]; then
        return 1
    fi
    return 0
}

# The native stack of an earlier deploy (uvicorn, the venv bridge, the Node
# editor) must not keep the ports the containers publish.
legacy_tools_patterns() {
    printf '%s\n' \
        'uvicorn main:app' \
        '\.venv/bin/python .*discord/main\.py' \
        'run_bridge_stack' \
        'web-editor-control.mjs' \
        'web-translate-editor/server/index.mjs'
}

# Prints the PIDs of the native tools stack that run on the host (one per line).
#
# The same command lines run inside the containers ("python -m uvicorn
# main:app", "node server/index.mjs"): those live in another PID namespace and
# must never be signalled. Only the interpreters of the stack are listed, so a
# file with such a name open in an editor or shown by grep stays untouched.
legacy_tools_pids() {
    local pattern pid comm self_ns
    self_ns="$(readlink /proc/self/ns/pid 2>/dev/null || true)"
    [[ -n "$self_ns" ]] || return 0
    while read -r pattern; do
        [[ -n "$pattern" ]] || continue
        while read -r pid; do
            [[ -n "$pid" ]] || continue
            comm="$(cat "/proc/$pid/comm" 2>/dev/null || true)"
            [[ "$comm" =~ ^(python[0-9.]*|uvicorn|node)$ ]] || continue
            [[ "$(run_sudo readlink "/proc/$pid/ns/pid" 2>/dev/null || true)" == "$self_ns" ]] || continue
            printf '%s\n' "$pid"
        done < <(run_sudo pgrep -f "$pattern" 2>/dev/null || true)
    done < <(legacy_tools_patterns)
}

stop_legacy_tools_processes() {
    local signal pid
    for signal in TERM KILL; do
        while read -r pid; do
            [[ -n "$pid" ]] || continue
            run_sudo kill "-$signal" "$pid" 2>/dev/null || true
        done < <(legacy_tools_pids | sort -u)
        if [[ "$signal" == TERM ]]; then
            sleep 1
        fi
    done
}

# Settings, config and permissions of the stack; idempotent.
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

    ensure_env_value HOST_UID "$TOOLS_UID"
    ensure_env_value HOST_GID "$TOOLS_GID"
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
        if [[ "$(env_file_value MAPS_DIR '')" == "../maps" && ! -d "$(tools_host_path "$(env_file_value MAPS_DIR ../maps)")" ]]; then
            set_env_value MAPS_DIR "maps"
            standalone_changed=1
        fi
        if [[ "$(env_file_value MAPRES_DIR '')" == "../data/mapres" && ! -d "$(tools_host_path "$(env_file_value MAPRES_DIR ../data/mapres)")" ]]; then
            set_env_value MAPRES_DIR "data/mapres"
            standalone_changed=1
        fi
        if [[ "$(env_file_value TRANSLATION_ROOT '')" == "../server_lang" && ! -d "$(tools_host_path "$(env_file_value TRANSLATION_ROOT ../server_lang)")" ]]; then
            set_env_value TRANSLATION_ROOT "server_lang"
            standalone_changed=1
        fi
        if [[ "$standalone_changed" == "1" ]]; then
            ensure_dir_exists "$WEB_TOOLS_DIR/maps"
            ensure_dir_exists "$WEB_TOOLS_DIR/data/mapres"
            ensure_dir_exists "$WEB_TOOLS_DIR/server_lang"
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

    stop_legacy_tools_processes
    check_tools_ports

    if [[ -f "$LEGACY_TOOLS_LAUNCHER" ]] && grep -q 'TOOLS-SUPERVISOR' "$LEGACY_TOOLS_LAUNCHER" 2>/dev/null; then
        rm -f "$LEGACY_TOOLS_LAUNCHER"
        log "Removed the launcher of the native tools stack: $LEGACY_TOOLS_LAUNCHER"
    fi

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

# Builds the four images. Returns 1 when the compose file is invalid or a
# build fails; the caller decides whether that is fatal.
build_tools_images() {
    print_header "BUILD TOOLS DOCKER IMAGES"
    require_docker
    validate_tools_compose || return 1
    if ! compose_tools build; then
        warn "Failed to build the images of the tools stack ($TOOLS_COMPOSE_FILE)."
        return 1
    fi
}

# Why did the stack not start? Everything that helps, in one place.
tools_diagnostics() {
    print_header "TOOLS SERVICE DIAGNOSTICS"
    run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager -n 20 2>&1 || true
    echo
    echo "--- $TOOLS_LOG_FILE (last 30 lines) ---"
    run_sudo tail -n 30 "$TOOLS_LOG_FILE" 2>/dev/null || true
    if docker_available; then
        echo
        echo "--- containers ---"
        compose_tools ps -a 2>&1 || true
        echo
        echo "--- container logs (last 30 lines) ---"
        compose_tools logs --tail=30 2>&1 || true
    fi
    echo
    echo "What to check: free ports (STUDIO_PORT, SKINS_API_PORT, WEB_EDITOR_PORT in $TOOLS_ENV_FILE),"
    echo "the permissions of the mounted directories, 'docker compose config' in $WEB_TOOLS_DIR."
    echo "Then run: sudo $0 install"
}

# Printed after a successful start: where the utilities are, the password of the
# administrator of the studio (only when it was just created) and the state of
# the Discord bridge.
tools_service_report() {
    local bind host password_line
    bind="$(env_file_value BIND_ADDRESS 127.0.0.1)"
    case "$bind" in
        127.0.0.1|localhost|::1|"") host="127.0.0.1" ;;
        0.0.0.0|::|"*")
            host="$(hostname -I 2>/dev/null | awk '{print $1}')"
            host="${host:-127.0.0.1}"
            ;;
        *) host="$bind" ;;
    esac

    echo
    log "The tools stack is running:"
    echo "  Editor Studio:        http://$host:$(env_file_value STUDIO_PORT 8080)/"
    echo "  skins_api:            http://$host:$(env_file_value SKINS_API_PORT 8000)/health"
    echo "  Web translate editor: http://$host:$(env_file_value WEB_EDITOR_PORT 3001)/"
    if [[ "$bind" == "127.0.0.1" ]]; then
        log "The ports are published on 127.0.0.1 only: set BIND_ADDRESS=0.0.0.0 in $TOOLS_ENV_FILE to reach them from another machine."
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
    log "Check everything: sudo $0 doctor"
}

# Result lines of the doctor: [ OK ] / [INFO] / [WARN] / [FAIL] and the counters.
DOCTOR_FAILURES=0
DOCTOR_WARNINGS=0
doctor_ok()   { printf '[ OK ] %s\n' "$*"; }
doctor_info() { printf '[INFO] %s\n' "$*"; }
doctor_warn() { printf '[WARN] %s\n' "$*"; DOCTOR_WARNINGS=$((DOCTOR_WARNINGS + 1)); }
doctor_fail() { printf '[FAIL] %s\n' "$*"; DOCTOR_FAILURES=$((DOCTOR_FAILURES + 1)); }

# doctor_check_dir LABEL DIR [EXPECTED_UID]
# The directory must exist; with EXPECTED_UID it must also belong to the user
# the container writes as.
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

# Checks the whole tools stack and explains every problem. Returns 1 when
# something is broken.
tools_doctor() {
    print_header "TOOLS STACK DOCTOR"
    DOCTOR_FAILURES=0
    DOCTOR_WARNINGS=0

    local version="" mode="" service="" state="" output=""
    local studio_uid="" host_uid=""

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
    if [[ "$version" =~ ^([0-9]+)\.([0-9]+) ]] && (( BASH_REMATCH[1] > 2 || (BASH_REMATCH[1] == 2 && BASH_REMATCH[2] >= 17) )); then
        doctor_ok "Docker Compose $version"
    else
        doctor_fail "Docker Compose v2.17 or newer is required (found: ${version:-none})"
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

    # ── containers ──
    for service in skins-api editor-studio web-translate-editor discord-bridge; do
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
        if output="$(compose_tools exec -T editor-studio php -r \
            '$p=getenv("EDITOR_DB_PORT");$c=@mysqli_connect(getenv("EDITOR_DB_HOST"),getenv("EDITOR_DB_USER"),getenv("EDITOR_DB_PASSWORD"),getenv("EDITOR_DB_NAME"),($p===false||$p==="")?null:(int)$p);if(!$c){fwrite(STDERR,mysqli_connect_error()."\n");exit(1);}echo "ok\n";' 2>&1)"; then
            doctor_ok "Editor Studio: the game database answers"
        else
            output="$(printf '%s\n' "$output" | tail -n 1)"
            doctor_warn "Editor Studio: the game database is not reachable ($output) — see DOCKER.md, \"Database\""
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

    # ── native processes of an earlier deploy ──
    if [[ -n "$(legacy_tools_pids | sort -u | head -n 1)" ]]; then
        doctor_warn "Native processes of an earlier deploy are still running: the next start stops them"
    fi

    echo
    if (( DOCTOR_FAILURES > 0 )); then
        log "Doctor: $DOCTOR_FAILURES problem(s), $DOCTOR_WARNINGS warning(s)."
        return 1
    fi
    log "Doctor: no problems, $DOCTOR_WARNINGS warning(s)."
    return 0
}

# ============================================================
# 5. Systemd unit (mmoteeworlds-tools, autostart)
# ============================================================
create_tools_logrotate_config() {
    print_header "CREATE TOOLS LOGROTATE CONFIG"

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

# Creates (or recreates) the systemd unit of the tools stack, enables it for
# autostart, builds the images and starts the stack. The tools are the point
# of this command: without Docker, without images or when the start fails the
# command fails.
install_tools_unit() {
    print_header "INSTALL TOOLS SYSTEMD SERVICE (DOCKER)"

    if ! ensure_docker; then
        die "Docker is required for the tools stack ($TOOLS_COMPOSE_FILE): nothing was installed. Install Docker, or run '$0 install --no-systemd' on a machine without systemd (Docker is still required)."
    fi
    require_docker
    prepare_tools_stack || die "Tools stack preparation failed (see the messages above)."
    create_tools_logrotate_config
    detect_docker_service

    if [[ "$SERVICE_USER" != "root" && $EUID -ne 0 ]] && ! sudo -u "$SERVICE_USER" "$DOCKER_BIN" info >/dev/null 2>&1; then
        warn "User '$SERVICE_USER' cannot use Docker: the service will fail. Add it to the docker group or set SERVICE_USER=root."
    fi

    stop_and_disable_unit "$TOOLS_SERVICE_NAME"

    # % is a specifier in unit files.
    local docker_bin="${DOCKER_BIN//%/%%}"
    local workdir="${WEB_TOOLS_DIR//%/%%}"
    local log_dir="${LOG_DIR//%/%%}"
    local log_file="${TOOLS_LOG_FILE//%/%%}"
    local docker_service="${DOCKER_SERVICE//%/%%}"

    write_unit_file "$TOOLS_SERVICE_UNIT_PATH" <<EOF2
[Unit]
Description=MMO Tee Worlds tools stack (Docker Compose: Editor Studio, skins_api, Discord bridge, translation editor)
After=network-online.target $docker_service
Wants=network-online.target
Requires=$docker_service

[Service]
Type=oneshot
RemainAfterExit=yes
User=$SERVICE_USER
Group=$SERVICE_GROUP
WorkingDirectory=$workdir
ExecStartPre=/usr/bin/mkdir -p "$log_dir"
ExecStartPre=/usr/bin/touch "$log_file"
# The three core services must be healthy. The Discord bridge is optional
# (it idles without a bot token): it is started afterwards and a failure
# there does not fail the unit — "tools.sh doctor" reports it.
ExecStart="$docker_bin" compose up -d --wait skins-api editor-studio web-translate-editor
ExecStartPost=-"$docker_bin" compose up -d --no-deps discord-bridge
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

# ============================================================
# 6. Lifecycle: start / stop / restart / build / update / test
# ============================================================
# Starts the core containers and waits until they are healthy; the Discord
# bridge is optional (it idles without a bot token) and is started afterwards
# without failing the command. $1 = --build to (re)build the images first.
compose_up_core() {
    local build_flag="${1:-}"
    require_docker
    validate_tools_compose || return 1
    if [[ "$build_flag" == "--build" ]]; then
        compose_tools up -d --build --wait skins-api editor-studio web-translate-editor || return 1
    else
        compose_tools up -d --wait skins-api editor-studio web-translate-editor || return 1
    fi
    if ! compose_tools up -d --no-deps discord-bridge; then
        warn "The Discord bridge did not start (optional): 'sudo $0 logs' shows why."
    fi
}

start_tools() {
    print_header "START TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        if run_sudo systemctl start "$TOOLS_SERVICE_NAME"; then
            log "Tools service started."
            tools_service_report
            return 0
        fi
        warn "Tools service did not start."
        tools_diagnostics
        return 1
    fi

    if has_systemd; then
        log "No systemd unit yet — starting the containers directly. For autostart run: sudo $0 install"
    fi
    ensure_docker || { warn "Docker is not available: the tools stack cannot start."; return 1; }
    require_docker
    prepare_tools_stack || return 1
    if ! compose_up_core --build; then
        warn "The tools stack did not start."
        tools_diagnostics
        return 1
    fi
    tools_service_report
}

stop_tools() {
    print_header "STOP TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo systemctl stop "$TOOLS_SERVICE_NAME"
        log "Tools service stopped."
        return 0
    fi

    if docker_available; then
        compose_tools down --remove-orphans
        log "Tools containers stopped (the data is kept)."
    else
        warn "Docker is not available: nothing to stop."
    fi
}

restart_tools() {
    print_header "RESTART TOOLS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        if ! run_sudo systemctl restart "$TOOLS_SERVICE_NAME"; then
            warn "Tools service restart failed."
            tools_diagnostics
            return 1
        fi
        if tools_service_is_active; then
            log "Tools service restarted."
            tools_service_report
            return 0
        fi
        warn "Tools service did not come up after the restart."
        tools_diagnostics
        return 1
    fi

    # No unit: "docker compose up" is idempotent — it starts what is down and
    # recreates what changed, which is exactly a restart here.
    start_tools
}

toggle_tools() {
    local running=0
    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        if tools_service_is_active; then
            running=1
        fi
    elif docker_available && [[ -n "$(compose_tools ps -q 2>/dev/null)" ]]; then
        running=1
    fi

    if [[ "$running" == "1" ]]; then
        stop_tools
    else
        start_tools
    fi
}

status_tools() {
    print_header "TOOLS STATUS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo systemctl status "$TOOLS_SERVICE_NAME" --no-pager || true
        echo
    fi
    if docker_available; then
        compose_tools ps -a || true
    else
        echo "Docker is not available."
    fi
}

# logs_tools [compose logs arguments, e.g. a service name or -f]
logs_tools() {
    print_header "TOOLS LOGS"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo journalctl -u "$TOOLS_SERVICE_NAME" -n 50 --no-pager || true
        echo
        echo "--- $TOOLS_LOG_FILE (last 50 lines) ---"
        run_sudo tail -n 50 "$TOOLS_LOG_FILE" 2>/dev/null || true
        echo
    fi

    print_header "TOOLS CONTAINERS"
    if docker_available; then
        compose_tools logs --tail=100 "$@" || true
    else
        echo "Docker is not available."
    fi
}

# Rebuilds the images and restarts the stack: through the systemd unit when
# it exists (creating it first on a systemd machine), otherwise directly
# through docker compose. Used by "build" and by "update" after the git pull.
rebuild_and_restart_tools() {
    print_header "REBUILD AND RESTART TOOLS (DOCKER)"

    if ! ensure_docker; then
        warn "Docker is not available: the tools stack is not updated."
        return 1
    fi
    require_docker

    if has_systemd && [[ ! -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        log "Tools service unit not found: $TOOLS_SERVICE_UNIT_PATH — creating."
        install_tools_unit
        return 0
    fi

    prepare_tools_stack || return 1
    if ! build_tools_images; then
        warn "The tools stack was not updated."
        return 1
    fi

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        run_sudo systemctl daemon-reload || true
        run_sudo systemctl enable "$TOOLS_SERVICE_NAME" || true
        if run_sudo systemctl restart "$TOOLS_SERVICE_NAME" && tools_service_is_active; then
            log "Tools service rebuilt, restarted and enabled for autostart."
            tools_service_report
            return 0
        fi
        warn "Tools service restart failed."
        tools_diagnostics
        return 1
    fi

    if ! compose_up_core; then
        warn "The tools stack did not start after the rebuild."
        tools_diagnostics
        return 1
    fi
    tools_service_report
}

# One-command update of the whole stack: pull the repository that contains
# web-tools (this clone, the submodule checkout or the main repository) and
# rebuild/restart everything. Set SKIP_GIT_PULL=1 to only rebuild/restart.
update_tools() {
    print_header "UPDATE TOOLS STACK"

    update_tools_git || return 1
    rebuild_and_restart_tools || return 1

    log "Tools update completed."
    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        tools_doctor || true
    fi
}

update_tools_git() {
    print_header "UPDATE GIT REPOSITORY (WEB-TOOLS)"

    if [[ "$SKIP_GIT_PULL" == "1" ]]; then
        log "Git pull skipped (SKIP_GIT_PULL=1)."
        return 0
    fi
    if ! command -v git >/dev/null 2>&1; then
        warn "git not found: skipping the pull (install git or clone fresh)."
        return 0
    fi

    local top_level=""
    top_level="$(git -C "$SCRIPT_DIR" rev-parse --show-toplevel 2>/dev/null || true)"
    if [[ -z "$top_level" ]]; then
        warn "Not a git checkout: $SCRIPT_DIR — skipping the pull. Update the files manually or clone the repository."
        return 0
    fi

    if [[ -n "$(git -C "$top_level" status --porcelain 2>/dev/null)" ]]; then
        warn "Local changes in $top_level — 'git pull --ff-only' may fail; commit or stash them first."
    fi

    # A submodule checkout sits on a detached HEAD: switch to the default
    # branch so the tools can move ahead of the pointer recorded in the main
    # repository. Bump that pointer in the main repo when you commit there.
    if ! git -C "$top_level" symbolic-ref -q HEAD >/dev/null 2>&1; then
        local branch=""
        branch="$(git -C "$top_level" symbolic-ref refs/remotes/origin/HEAD 2>/dev/null | sed 's|.*/||' || true)"
        branch="${branch:-main}"
        warn "Detached HEAD (submodule checkout?): switching to branch '$branch' before the pull."
        git -C "$top_level" checkout "$branch" \
            || die "Cannot switch to branch '$branch' in $top_level (local changes?): resolve manually, then run '$0 update' again."
    fi

    # Explicit origin/<branch>: a branch just created from a detached HEAD
    # (submodule checkout) may not have an upstream configured yet.
    local current_branch=""
    current_branch="$(git -C "$top_level" symbolic-ref --short -q HEAD || true)"
    git -C "$top_level" pull --ff-only origin "${current_branch:-main}" \
        || die "git pull failed in $top_level (diverged or local changes): resolve manually, then run '$0 update' again."
    log "Git repository updated: $top_level"
}

# install: with systemd — the autostart unit; without — containers directly.
install_tools() {
    if has_systemd; then
        install_tools_unit
    else
        log "No systemd detected (or TOOLS_NO_SYSTEMD=1): no autostart unit — the containers are started directly."
        rebuild_and_restart_tools
    fi
}

uninstall_tools() {
    print_header "UNINSTALL TOOLS SERVICE"

    if has_systemd && [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]]; then
        stop_and_disable_unit "$TOOLS_SERVICE_NAME"
        run_sudo rm -f "$TOOLS_SERVICE_UNIT_PATH"
        run_sudo systemctl daemon-reload || true
        log "Systemd unit removed: $TOOLS_SERVICE_UNIT_PATH"
    fi

    if docker_available; then
        compose_tools down --remove-orphans || true
    fi

    log "The tools stack is uninstalled. Data is kept: $TOOLS_ENV_FILE, $BRIDGE_CFG,"
    log "editor-studio/data and the Docker volumes. Full removal: 'docker compose down -v' in $WEB_TOOLS_DIR."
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

# Discord bridge unit tests (inside its image, or on the host with python3)
# plus the health endpoints of the running stack.
run_tools_tests() {
    print_header "RUN TOOLS TESTS"
    local rc=0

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
            local bind host
            bind="$(env_file_value BIND_ADDRESS 127.0.0.1)"
            case "$bind" in
                0.0.0.0|::|"") host="127.0.0.1" ;;
                *) host="$bind" ;;
            esac
            check_health_url "skins_api"            "http://$host:$(env_file_value SKINS_API_PORT 8000)/health" || rc=1
            check_health_url "editor-studio"        "http://$host:$(env_file_value STUDIO_PORT 8080)/api/ai.php?action=openapi" || rc=1
            check_health_url "web-translate-editor" "http://$host:$(env_file_value WEB_EDITOR_PORT 3001)/api/health" || rc=1
        else
            warn "curl not found: health checks skipped."
        fi
    else
        log "The stack is not running: health checks skipped (start it with '$0 start')."
    fi

    return "$rc"
}

# ============================================================
# 7. CLI
# ============================================================
print_usage() {
    cat <<EOF2
Usage:
  $0                      interactive menu on a terminal; without a terminal: install (everything)
  $0 install              create the systemd service mmoteeworlds-tools, enable autostart,
                          build the images and start (without systemd: start directly)
                          (git and cmake are not needed; without Docker:
                          sudo env INSTALL_DOCKER=1 $0 install installs Docker CE)
  $0 update               git pull + rebuild the images + restart (SKIP_GIT_PULL=1 skips the pull)
  $0 build                rebuild the images and restart
  $0 start|stop|restart|toggle
  $0 status|logs [service...]
  $0 test                  Discord bridge unit tests + health endpoints
  $0 doctor               check the whole stack and explain what to fix
  $0 prepare              only create .env/bridge.cfg and fix permissions/directories
  $0 uninstall            remove the systemd unit and stop the containers (data is kept)
  $0 compose <args...>    pass through to "docker compose" in web-tools
  $0 config
  --no-systemd            run through plain docker compose even when systemd exists
                          (env TOOLS_NO_SYSTEMD=1 does the same)
EOF2
}

handle_cli() {
    local command="${1:-menu}"
    shift || true

    case "$command" in
        menu)
            main_menu
            ;;
        config)
            show_config_summary
            ;;
        install)
            install_tools
            ;;
        prepare|setup)
            prepare_tools_stack
            ;;
        start|up)
            start_tools
            ;;
        stop|down)
            stop_tools
            ;;
        restart)
            restart_tools
            ;;
        toggle)
            toggle_tools
            ;;
        status|ps)
            status_tools
            ;;
        logs)
            logs_tools "$@"
            ;;
        build)
            rebuild_and_restart_tools
            ;;
        update)
            update_tools
            ;;
        test|tests)
            run_tools_tests
            ;;
        doctor|check)
            tools_doctor
            ;;
        uninstall|remove)
            uninstall_tools
            ;;
        compose)
            require_docker
            compose_tools "$@"
            ;;
        help|-h|--help)
            print_usage
            ;;
        *)
            print_usage >&2
            die "Unknown command: $command"
            ;;
    esac
}

# ============================================================
# 8. Menu
# ============================================================
main_menu() {
    while true; do
        print_header "TOOLS MENU (DOCKER)"

        echo "--- Stack ---"
        echo "1. Install (autostart service + build + start)"
        echo "2. Update (git pull + rebuild + restart)"
        echo "3. Rebuild images and restart"
        echo "4. Start"
        echo "5. Stop"
        echo "6. Restart"
        echo "7. Toggle start/stop"
        echo "8. Status"
        echo "9. Logs"

        echo "--- Checks ---"
        echo "10. Run tests (Discord bridge + health endpoints)"
        echo "11. Doctor (check the whole stack)"
        echo "12. Show config summary"

        echo "--- Other ---"
        echo "13. Uninstall the service (data is kept)"
        echo "0.  Exit"

        local choice=""
        read -r -p "Enter your choice: " choice || choice=""

        case "$choice" in
            1) install_tools || true ;;
            2) update_tools || true ;;
            3) rebuild_and_restart_tools || true ;;
            4) start_tools || true ;;
            5) stop_tools || true ;;
            6) restart_tools || true ;;
            7) toggle_tools || true ;;
            8) status_tools || true ;;
            9) logs_tools || true ;;
            10) run_tools_tests || true ;;
            11) tools_doctor || true ;;
            12) show_config_summary ;;
            13) uninstall_tools || true ;;
            0)
                echo "Goodbye."
                break
                ;;
            "")
                echo "[ERROR] No input (end of stdin) — exiting."
                break
                ;;
            *)
                echo "[ERROR] Invalid choice: $choice"
                ;;
        esac
    done
}

# ============================================================
# 9. Main entry point
# ============================================================
main() {
    # --no-systemd / --systemd may appear anywhere in the arguments.
    local args=()
    local arg
    for arg in "$@"; do
        case "$arg" in
            --no-systemd) TOOLS_NO_SYSTEMD=1 ;;
            --systemd) TOOLS_NO_SYSTEMD=0 ;;
            *) args+=("$arg") ;;
        esac
    done

    local command="${args[0]:-}"
    if [[ -z "$command" ]]; then
        if [[ -t 0 ]]; then
            command="menu"
        else
            # One-action launch (fresh server, cron, automation): without a
            # terminal, bare "tools.sh" installs and starts everything.
            command="install"
        fi
        # handle_cli defaults to "menu" on empty arguments — pass the
        # derived command explicitly.
        args=("$command")
    fi

    case "$command" in
        help|-h|--help)
            print_usage
            exit 0
            ;;
    esac

    check_dependencies
    check_optional_dependencies

    # doctor and config must work even on a broken checkout: they report.
    case "$command" in
        config|doctor) ;;
        *) validate_config ;;
    esac

    validate_boolean_flag "TOOLS_FIX_PERMISSIONS" "$TOOLS_FIX_PERMISSIONS"
    validate_boolean_flag "INSTALL_DOCKER" "$INSTALL_DOCKER"
    validate_boolean_flag "TOOLS_NO_SYSTEMD" "$TOOLS_NO_SYSTEMD"
    validate_boolean_flag "SKIP_GIT_PULL" "$SKIP_GIT_PULL"

    handle_cli "${args[@]}"
}

main "$@"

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
    local major="${BASH_REMATCH[1]}" minor="${BASH_REMATCH[2]}"
    (( major > 2 || (major == 2 && minor >= 20) )) || die "Docker Compose 2.20 or newer is required for safe bind mounts and --wait (found $version)."
    log "Docker Compose $version ($bin)"
}

# Resolve Compose IDs without editing the user's .env.
tools_container_ids() {
    local owner_uid owner_gid default_host_uid default_host_gid default_studio_uid default_studio_gid
    local owner_dir="$TOOLS_DATA_DIR"
    [[ -d "$owner_dir" ]] || owner_dir="$TOOLS_CODE_DIR"
    owner_uid="$(stat -c %u "$owner_dir" 2>/dev/null)" || {
        warn "Cannot determine the owner of $owner_dir."
        return 1
    }
    owner_gid="$(stat -c %g "$owner_dir" 2>/dev/null)" || {
        warn "Cannot determine the group of $owner_dir."
        return 1
    }

    local preferred_uid="${TOOLS_UID:-$owner_uid}" preferred_gid="${TOOLS_GID:-$owner_gid}"
    if [[ "$preferred_uid" == "0" ]]; then
        default_host_uid=1000
        default_studio_uid=33
    else
        default_host_uid="$preferred_uid"
        default_studio_uid="$preferred_uid"
    fi
    if [[ "$preferred_gid" == "0" ]]; then
        default_host_gid=1000
        default_studio_gid=33
    else
        default_host_gid="$preferred_gid"
        default_studio_gid="$preferred_gid"
    fi

    TOOLS_HOST_UID="$(tools_setting HOST_UID "$default_host_uid")"
    TOOLS_HOST_GID="$(tools_setting HOST_GID "$default_host_gid")"
    TOOLS_STUDIO_UID="$(tools_setting EDITOR_STUDIO_UID "$default_studio_uid")"
    TOOLS_STUDIO_GID="$(tools_setting EDITOR_STUDIO_GID "$default_studio_gid")"

    local key value
    for key in TOOLS_HOST_UID TOOLS_HOST_GID TOOLS_STUDIO_UID TOOLS_STUDIO_GID; do
        value="${!key}"
        if [[ ! "$value" =~ ^[0-9]+$ ]] || [[ "$value" =~ ^0+$ ]]; then
            warn "$key must be a positive numeric ID; got '$value'. Set HOST_UID/HOST_GID or EDITOR_STUDIO_UID/EDITOR_STUDIO_GID in $TOOLS_ENV_FILE."
            return 1
        fi
    done
}

compose_tools() {
    local bridge_gid=10001 bridge_group mode
    local compose_profiles="${COMPOSE_PROFILES:-}"
    if [[ "$(tools_setting PHPMYADMIN 0)" == "1" ]]; then
        [[ ",$compose_profiles," == *,phpmyadmin,* ]] || compose_profiles="${compose_profiles:+$compose_profiles,}phpmyadmin"
    fi
    tools_container_ids || return 1
    if [[ -f "$BRIDGE_CFG" ]]; then
        mode="$(stat -c %a "$BRIDGE_CFG" 2>/dev/null || true)"
        if [[ "$mode" =~ ^[0-7]+$ ]] && (( (8#$mode & 8#040) != 0 )); then
            bridge_group="$(stat -c %g "$BRIDGE_CFG" 2>/dev/null || echo 10001)"
            # Never add the container to the host's root group merely to read
            # a root:root 0640 file; prepare should move it to gid 10001.
            [[ "$bridge_group" != "0" ]] && bridge_gid="$bridge_group"
        fi
    fi
    (
        cd "$TOOLS_DATA_DIR" || exit 1
        WEB_TOOLS_DIR="$TOOLS_CODE_DIR" TOOLS_DATA_DIR="$TOOLS_DATA_DIR" \
            HOST_UID="$TOOLS_HOST_UID" HOST_GID="$TOOLS_HOST_GID" \
            EDITOR_STUDIO_UID="$TOOLS_STUDIO_UID" EDITOR_STUDIO_GID="$TOOLS_STUDIO_GID" \
            DISCORD_BRIDGE_GID="$bridge_gid" BRIDGE_CFG_PATH="$BRIDGE_CFG" \
            COMPOSE_PROFILES="$compose_profiles" "${DOCKER_BIN:-docker}" compose \
                --project-directory "$TOOLS_DATA_DIR" --env-file "$TOOLS_ENV_FILE" \
                -f "$TOOLS_COMPOSE_FILE" "$@"
    )
}

# Container state helpers shared by reports, doctor and lifecycle.
service_exists() {
    [[ -n "$(compose_tools ps -q "$1" 2>/dev/null)" ]]
}

service_running() {
    [[ -n "$(compose_tools ps -q --status running "$1" 2>/dev/null)" ]]
}

# True when at least one container of the stack exists.
stack_exists() {
    [[ -n "$(compose_tools ps -q 2>/dev/null)" ]]
}

validate_tools_compose() {
    local output rc qdir qenv qcompose qdocker
    if output="$(compose_tools config -q 2>&1)"; then
        return 0
    else
        rc=$?
    fi

    warn "docker compose config -q failed in $TOOLS_DATA_DIR (exit $rc). Exact diagnostic:"
    if [[ -n "$output" ]]; then
        printf '%s\n' "$output" >&2
    else
        warn "Compose returned no diagnostic output."
    fi
    printf -v qdir '%q' "$TOOLS_DATA_DIR"
    printf -v qenv '%q' "$TOOLS_ENV_FILE"
    printf -v qcompose '%q' "$TOOLS_COMPOSE_FILE"
    printf -v qdocker '%q' "${DOCKER_BIN:-docker}"
    warn "Reproduce with: cd $qdir && $qdocker compose --project-directory $qdir --env-file $qenv -f $qcompose config"
    warn "Fix the reported YAML, .env interpolation, or bind-mount path; configuration files are not rewritten automatically."
    return "$rc"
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
    if command -v systemctl >/dev/null 2>&1; then
        run_sudo systemctl enable --now "$DOCKER_SERVICE" || warn "Could not enable/start $DOCKER_SERVICE; start Docker manually before continuing."
    else
        warn "Docker is installed, but systemctl is unavailable; start the Docker daemon manually."
    fi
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

    if [[ -z "$(command -v "${DOCKER_BIN:-docker}" 2>/dev/null || true)" ]]; then
        install_docker
        return $?
    fi

    # Installed, but the daemon does not answer: it may simply be stopped.
    detect_docker_service
    if ! command -v systemctl >/dev/null 2>&1; then
        warn "Docker is installed but unavailable, and systemctl is not present to start $DOCKER_SERVICE."
        return 1
    fi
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

ensure_tools_docker() {
    ensure_docker || return 1
    require_docker
}

tools_port_value() {
    local key="$1" default="$2" value
    value="$(tools_setting "$key" "$default")"
    if [[ ! "$value" =~ ^[0-9]{1,5}$ ]] || [[ "$value" =~ ^0+$ ]] || (( 10#$value > 65535 )); then
        warn "$key must be a port from 1 to 65535; got '$value'."
        return 1
    fi
    printf '%s' "$((10#$value))"
}

check_tools_ports() {
    local -a keys=(ZORAXY_HTTP_PORT ZORAXY_HTTPS_PORT ZORAXY_ADMIN_PORT)
    local -a defaults=(80 443 8000)
    local -a ports=() checked_ports=()
    local index key port other holders containers conflict=0
    local bind_address

    for index in "${!keys[@]}"; do
        key="${keys[$index]}"
        if ! port="$(tools_port_value "$key" "${defaults[$index]}")"; then
            conflict=1
            ports+=("")
            continue
        fi
        ports+=("$port")
        for other in "${checked_ports[@]}"; do
            if [[ "$other" == "$port" ]]; then
                warn "$key=$port duplicates another Zoraxy published port. Give HTTP, HTTPS and admin distinct ports."
                conflict=1
            fi
        done
        checked_ports+=("$port")
    done
    (( conflict == 0 )) || return 1

    # A running gateway in this Compose project is expected to hold its ports.
    # Do not skip just because some unrelated stack container exists.
    if service_running zoraxy; then
        return 0
    fi

    local unchecked_ss="" unchecked_docker="" ss_inspected docker_inspected
    bind_address="$(tools_setting BIND_ADDRESS 0.0.0.0)"
    for index in "${!keys[@]}"; do
        key="${keys[$index]}"
        port="${ports[$index]}"
        holders=""
        ss_inspected=0
        if command -v ss >/dev/null 2>&1; then
            if holders="$(ss -ltnpH "sport = :$port" 2>/dev/null)"; then
                ss_inspected=1
            elif holders="$(ss -ltnH "sport = :$port" 2>/dev/null)"; then
                ss_inspected=1
            else
                holders=""
            fi
        fi
        containers=""
        docker_inspected=0
        if [[ -n "${DOCKER_BIN:-}" || -n "$(command -v docker 2>/dev/null || true)" ]]; then
            if containers="$("${DOCKER_BIN:-docker}" ps --filter "publish=$port" --format '{{.Names}} ({{.Ports}})' 2>/dev/null)"; then
                docker_inspected=1
            else
                containers=""
            fi
        fi
        if (( ! ss_inspected )); then
            unchecked_ss+="${unchecked_ss:+, }$key=$port"
        fi
        if (( ! docker_inspected )); then
            unchecked_docker+="${unchecked_docker:+, }$key=$port"
        fi
        [[ -n "$holders" && -n "$containers" ]] && holders+=$'\n'
        holders+="$containers"
        [[ -n "$holders" ]] || continue

        warn "Cannot publish Zoraxy port $port ($key, bind address $bind_address); it is already in use:"
        printf '  %s\n' "$holders" >&2
        if [[ "$key" == "ZORAXY_ADMIN_PORT" ]]; then
            warn "Stop the process/container above or change ZORAXY_ADMIN_PORT in $TOOLS_ENV_FILE."
        else
            warn "Stop the process/container above or change $key in $TOOLS_ENV_FILE."
        fi
        conflict=1
    done

    (( conflict == 0 )) || return 1
    if [[ -n "$unchecked_ss$unchecked_docker" ]]; then
        warn "Port preflight is incomplete; ss could not inspect ${unchecked_ss:-none}, Docker could not inspect ${unchecked_docker:-none}. Compose will perform the final bind check."
        return 2
    fi
    return 0
}

# Chown only when needed; recursive ownership changes can be expensive.
tools_chown_tree() {
    local dir="$1" uid="$2" gid="$3"
    [[ -d "$dir" ]] || return 0
    if [[ -L "$dir" ]]; then
        warn "$dir is a symlink; its target ownership is left unchanged."
        return 0
    fi
    [[ "$(stat -c %u "$dir" 2>/dev/null)" == "$uid" ]] &&
        [[ "$(stat -c %g "$dir" 2>/dev/null)" == "$gid" ]] && return 0
    if ! run_sudo chown -R "$uid:$gid" -- "$dir"; then
        warn "Cannot change the owner of $dir to $uid:$gid. Existing data was not removed; run 'sudo chown -R $uid:$gid -- '$dir'' only after checking the path."
        return 1
    fi
    log "Owner of $dir set to $uid:$gid."
}

tools_mount_inventory() {
    tools_container_ids || return 1

    TOOLS_MOUNT_LABELS=("Studio data" "Studio scenarios" "Maps" "Textures (read only)" \
        "Translations" "Zoraxy config" "Zoraxy plugins" "Zoraxy proxy config")
    TOOLS_MOUNT_PATHS=("$TOOLS_DATA_DIR/editor-studio/data" "$TOOLS_DATA_DIR/editor-studio/scenarios" \
        "$(tools_host_path "$(tools_setting MAPS_DIR ./maps)")" \
        "$(tools_host_path "$(tools_setting MAPRES_DIR ./data/mapres)")" \
        "$(tools_host_path "$(tools_setting TRANSLATION_ROOT ./server_lang)")" \
        "$ZORAXY_CONFIG_DIR" "$TOOLS_DATA_DIR/zoraxy/plugin" \
        "$ZORAXY_CONFIG_DIR/conf/proxy")
    TOOLS_MOUNT_UIDS=("$TOOLS_STUDIO_UID" "$TOOLS_STUDIO_UID" "$TOOLS_STUDIO_UID" "" \
        "$TOOLS_HOST_UID" "" "" "")
    TOOLS_MOUNT_GIDS=("$TOOLS_STUDIO_GID" "$TOOLS_STUDIO_GID" "$TOOLS_STUDIO_GID" "" \
        "$TOOLS_HOST_GID" "" "" "")
}

tools_ensure_mount_dir() {
    local label="$1" dir="$2" uid="${3:-}" gid="${4:-}"
    if [[ -d "$dir" ]]; then
        if [[ -n "$uid" ]]; then
            tools_chown_tree "$dir" "$uid" "$gid" || return 1
        fi
        return 0
    fi
    if [[ -e "$dir" || -L "$dir" ]]; then
        warn "$label mount path is not a directory: $dir"
        return 1
    fi
    if ! run_sudo mkdir -p -- "$dir"; then
        warn "Cannot create $label mount directory: $dir"
        return 1
    fi
    if [[ -n "$uid" ]] && ! run_sudo chown "$uid:$gid" -- "$dir"; then
        warn "Created $dir but could not set its owner to $uid:$gid; fix it before starting the container."
        return 1
    fi
    log "Created $label mount directory: $dir${uid:+ (owner $uid:$gid)}"
}

tools_ensure_mount_directories() {
    tools_mount_inventory || return 1
    local index
    for index in "${!TOOLS_MOUNT_PATHS[@]}"; do
        tools_ensure_mount_dir "${TOOLS_MOUNT_LABELS[$index]}" "${TOOLS_MOUNT_PATHS[$index]}" \
            "${TOOLS_MOUNT_UIDS[$index]}" "${TOOLS_MOUNT_GIDS[$index]}" || return 1
    done
}

tools_check_mount_directories() {
    tools_mount_inventory || return 1
    local index label dir uid gid owner group mode missing=0
    for index in "${!TOOLS_MOUNT_PATHS[@]}"; do
        label="${TOOLS_MOUNT_LABELS[$index]}"
        dir="${TOOLS_MOUNT_PATHS[$index]}"
        uid="${TOOLS_MOUNT_UIDS[$index]}"
        gid="${TOOLS_MOUNT_GIDS[$index]}"
        if [[ ! -d "$dir" ]]; then
            warn "$label bind mount is missing or not a directory: $dir. Run '$0 prepare' to create missing paths; Update does not create or change them."
            missing=1
            continue
        fi
        if [[ -n "$uid" ]]; then
            owner="$(stat -c %u "$dir" 2>/dev/null || echo '?')"
            group="$(stat -c %g "$dir" 2>/dev/null || echo '?')"
            mode="$(stat -c %a "$dir" 2>/dev/null || echo '?')"
            if [[ "$owner:$group" != "$uid:$gid" ]]; then
                warn "$label directory $dir is owned by $owner:$group (mode $mode); its container writer is $uid:$gid. Existing ownership is not changed by Update. If writes fail, back up first, then repair deliberately with 'sudo chown -R $uid:$gid -- $dir' or configure the matching IDs in $TOOLS_ENV_FILE."
            fi
        fi
    done
    return "$missing"
}

# Check configuration and bind paths without creating/changing user files.
preflight_tools_stack() {
    local port_status
    if [[ ! -f "$TOOLS_ENV_FILE" ]]; then
        warn ".env is missing: run '$0 prepare' or '$0 install' before starting the stack."
        return 1
    fi
    if [[ ! -f "$BRIDGE_CFG" ]]; then
        warn "Discord bridge config is missing: run '$0 prepare' or '$0 install' before starting the stack."
        return 1
    fi
    validate_tools_compose || return 1
    tools_check_mount_directories || return 1
    if check_tools_ports; then
        :
    else
        port_status=$?
        (( port_status == 2 )) || return 1
        warn "Port inspection is incomplete; proceeding to Compose, which will report a host bind conflict if one remains."
    fi
    if bridge_cfg_unreadable; then
        warn "$BRIDGE_CFG is not readable by the bridge container's uid 10001; the bridge will idle until its permissions are fixed."
        warn "For a private file, run: sudo chgrp 10001 -- '$BRIDGE_CFG' && sudo chmod 640 -- '$BRIDGE_CFG'"
    elif bridge_cfg_world_readable; then
        warn "$BRIDGE_CFG is world-readable and contains Discord/Econ secrets; run '$0 prepare' to restrict it to private group-readable mode 640."
    fi
}

# Guarantee the data folder of every utility under $TOOLS_DATA_DIR/tools/<name>.
# Code stays in the checkout; a utility's data (configuration, state) lives here,
# so a utility that ships as plain files, like file-sync, is usable after
# 'install' and after 'update' without a second installer.
tools_prepare_utility_data() {
    local name dir created=0
    for name in "${TOOLS_UTILITIES[@]}"; do
        dir="$TOOLS_DATA_DIR/tools/$name"
        if [[ ! -e $dir && ! -L $dir ]]; then
            run_sudo mkdir -p -- "$dir" || { warn "Cannot create the data folder of $name: $dir"; return 1; }
            run_sudo chown "$SERVICE_USER:${SERVICE_GROUP:-$SERVICE_USER}" "$dir" 2>/dev/null || true
            run_sudo chmod 0750 -- "$dir" 2>/dev/null || true
            created=1
            log "Created the data folder of $name: $dir"
        elif [[ ! -d $dir ]]; then
            warn "The data path of $name exists but is not a directory: $dir"
            return 1
        fi
    done

    # The file-sync configuration is a template with ROOT = @DATA@; the placeholder
    # is the data dir, so the synchronized folders live with the rest of the data.
    # An existing configuration is never touched.
    if [[ ! -e $FILE_SYNC_CONFIG && ! -L $FILE_SYNC_CONFIG ]]; then
        if [[ ! -f $FILE_SYNC_CONFIG_EXAMPLE ]]; then
            warn "file-sync configuration example is missing: $FILE_SYNC_CONFIG_EXAMPLE"
            return 1
        fi
        local tmp
        tmp="$(mktemp)" || return 1
        sed "s|@DATA@|${TOOLS_DATA_DIR%/}|g" "$FILE_SYNC_CONFIG_EXAMPLE" >"$tmp" || { rm -f -- "$tmp"; return 1; }
        # 0600 owned by the service user: it is created as root, the service reads it.
        if ! ( umask 077; run_sudo install -m 0600 -o "$SERVICE_USER" -g "${SERVICE_GROUP:-$SERVICE_USER}" "$tmp" "$FILE_SYNC_CONFIG" ); then
            rm -f -- "$tmp"
            warn "Cannot create $FILE_SYNC_CONFIG"
            return 1
        fi
        rm -f -- "$tmp"
        log "Created the file-sync configuration: $FILE_SYNC_CONFIG (edit it, then restart the service)"
    elif [[ ! -f $FILE_SYNC_CONFIG ]]; then
        warn "The file-sync configuration path exists but is not a regular file: $FILE_SYNC_CONFIG"
        return 1
    fi

    if (( created )); then
        log "Utility data: $TOOLS_DATA_DIR/tools (${TOOLS_UTILITIES[*]})"
    fi
    return 0
}

# Copy the host scripts into the data dir, next to .env, so that folder carries a
# runnable set of scripts and not only data. The checkout is the code and always
# wins: the copies are replaced on every install/update and never read back. No
# configuration and no synchronized folder is touched. A failure only warns — the
# stack runs from the checkout — but a data dir that IS the checkout is refused,
# because writing there would stop the next 'tools.sh update'.
tools_copy_scripts() {
    # Derive every path here: the data dir may differ from the one seen at startup.
    local data=${TOOLS_DATA_DIR:-} code=${TOOLS_CODE_DIR:-}
    local src_dir="$code/scripts" fs_src="$code/tools/file-sync"
    local dst_tools="$data/tools.sh" dst_scripts="$data/scripts" dst_fs="$data/tools/file-sync"

    if [[ -z $data || $data == "/" ]]; then
        warn "Refusing to copy the scripts: no usable data dir (TOOLS_DATA_DIR=$data)."
        return 0
    fi
    if [[ ${data%/} == "${code%/}" ]]; then
        warn "Refusing to copy the scripts: the data dir is the code checkout ($data)."
        return 0
    fi
    if [[ ! -f $code/tools.sh || ! -d $src_dir || ! -d $fs_src ]]; then
        warn "Cannot copy the scripts: the code checkout is incomplete ($code)."
        return 0
    fi

    # tools.sh: one file, always replaced.
    if ! run_sudo install -m 0755 -- "$code/tools.sh" "$dst_tools"; then
        warn "Cannot copy $code/tools.sh to $dst_tools; the stack still runs from the checkout."
        return 0
    fi

    # scripts/: only copies ever live here, so the folder is rebuilt as a whole and
    # a module deleted upstream does not linger. tests/ are development material.
    if ! run_sudo rm -rf -- "$dst_scripts" ||
        ! run_sudo mkdir -p -- "$dst_scripts" ||
        ! ( cd "$src_dir" && tar -cf - --exclude=./tests . ) |
        run_sudo tar -xf - -C "$dst_scripts"; then
        warn "Cannot copy $src_dir into $dst_scripts; the stack still runs from the checkout."
        return 0
    fi

    # tools/file-sync/: the utility's code next to its own sync.conf. Files are
    # written over but nothing is deleted, so the configuration and the retry state
    # in that folder survive the copy.
    if ! run_sudo mkdir -p -- "$dst_fs" ||
        ! ( cd "$fs_src" && tar -cf - --exclude=./tests . ) |
        run_sudo tar -xf - -C "$dst_fs"; then
        warn "Cannot refresh the file-sync copy in $dst_fs; the checkout stays authoritative."
        return 0
    fi

    run_sudo chmod 0755 -- "$dst_tools" "$dst_scripts"/*.sh "$dst_fs/file-sync" \
        "$dst_fs"/*.sh 2>/dev/null || true
    log "Scripts copied into the data dir: $dst_tools, $dst_scripts/, $dst_fs/"
    log "They mirror $code and are replaced on every install/update."
    return 0
}

# The file-sync service systemd only starts if it exists; say so once.
tools_report_file_sync() {
    local unit=file-sync.service
    if ! command -v systemctl >/dev/null 2>&1; then
        return 0
    fi
    if systemctl list-unit-files "$unit" >/dev/null 2>&1 &&
        systemctl list-unit-files "$unit" 2>/dev/null | grep -q "^$unit"; then
        return 0
    fi
    log "file-sync is not a running service yet: sudo $TOOLS_CODE_DIR/tools/file-sync/install.sh (its configuration is ready at $FILE_SYNC_CONFIG)"
}

tools_prepare_bridge_cfg() {
    local created=0
    run_sudo mkdir -p "${BRIDGE_CFG%/*}" || return 1
    if [[ ! -e "$BRIDGE_CFG" && ! -L "$BRIDGE_CFG" ]]; then
        [[ -f "$BRIDGE_CFG_EXAMPLE" ]] || {
            warn "Neither $BRIDGE_CFG nor $BRIDGE_CFG_EXAMPLE exists."
            return 1
        }
        ( umask 027; cp -- "$BRIDGE_CFG_EXAMPLE" "$BRIDGE_CFG" ) || {
            warn "Cannot create $BRIDGE_CFG from $BRIDGE_CFG_EXAMPLE."
            return 1
        }
        created=1
    elif [[ ! -f "$BRIDGE_CFG" ]]; then
        warn "$BRIDGE_CFG exists but is not a regular file."
        return 1
    fi

    # Preserve user symlinks and only report target permissions.
    if [[ -L "$BRIDGE_CFG" ]]; then
        if bridge_cfg_unreadable; then
            warn "$BRIDGE_CFG is a symlink whose target is not readable by the bridge container; adjust the target group/mode yourself."
        elif bridge_cfg_world_readable; then
            warn "$BRIDGE_CFG is a symlink to a world-readable file; make its target private without changing the symlink."
        fi
        return 0
    fi

    # Keep contents intact and make regular config private to uid 10001's group.
    if [[ $EUID -eq 0 ]]; then
        chgrp 10001 -- "$BRIDGE_CFG" 2>/dev/null || true
    fi
    if ! chmod 640 -- "$BRIDGE_CFG"; then
        warn "Cannot set private mode 640 on $BRIDGE_CFG; fix its permissions before starting the bridge."
        return 1
    fi
    if (( created )); then
        log "Created private bridge config: $BRIDGE_CFG (mode 640)"
    else
        log "Ensured private bridge config permissions: $BRIDGE_CFG (mode 640)"
    fi
    if bridge_cfg_unreadable; then
        warn "$BRIDGE_CFG is still not readable by uid 10001; run 'sudo chgrp 10001 -- $BRIDGE_CFG' or use a readable non-root group."
    fi
}

# Create missing config/host paths; Update never calls this function.
prepare_tools_stack() {
    print_header "PREPARE TOOLS STACK (DOCKER)"

    if [[ ! -f "$TOOLS_COMPOSE_FILE" ]]; then
        warn "Compose file not found: $TOOLS_COMPOSE_FILE (set TOOLS_CODE_DIR)."
        return 1
    fi
    run_sudo mkdir -p "$TOOLS_DATA_DIR" || return 1

    if [[ ! -e "$TOOLS_ENV_FILE" && ! -L "$TOOLS_ENV_FILE" ]]; then
        [[ -f "$TOOLS_ENV_EXAMPLE" ]] || {
            warn "Neither $TOOLS_ENV_FILE nor $TOOLS_ENV_EXAMPLE exists."
            return 1
        }
        ( umask 077; cp -- "$TOOLS_ENV_EXAMPLE" "$TOOLS_ENV_FILE" ) || {
            warn "Cannot create $TOOLS_ENV_FILE from $TOOLS_ENV_EXAMPLE."
            return 1
        }
        chmod 600 -- "$TOOLS_ENV_FILE" || {
            warn "Cannot set private permissions on $TOOLS_ENV_FILE."
            return 1
        }
        log "Created private environment file: $TOOLS_ENV_FILE (mode 600)"
    elif [[ ! -f "$TOOLS_ENV_FILE" ]]; then
        warn ".env exists but is not a regular file: $TOOLS_ENV_FILE"
        return 1
    fi

    tools_prepare_bridge_cfg || return 1
    tools_prepare_utility_data || return 1
    tools_copy_scripts
    # Parse the exact Compose file before creating bind paths.
    validate_tools_compose || return 1
    tools_ensure_mount_directories || return 1

    if [[ ! -f "$ZORAXY_WWW_INDEX" ]]; then
        warn "Zoraxy landing page is missing: $ZORAXY_WWW_INDEX"
    fi
    log "Tools stack prepared: $TOOLS_COMPOSE_FILE"
}

build_tools_images() {
    print_header "BUILD TOOLS DOCKER IMAGES"
    if ! BUILDKIT_INLINE_CACHE=1 compose_tools build --pull --parallel; then
        warn "Failed to build the images of the tools stack ($TOOLS_COMPOSE_FILE)."
        return 1
    fi
}

pull_tools_images() {
    if ! compose_tools pull zoraxy; then
        warn "Could not pull the Zoraxy image; no containers were changed."
        return 1
    fi
}

tools_pull_and_build_images() {
    pull_tools_images || return 1
    build_tools_images
}

# Start (or update) every container and wait until they are healthy.
compose_up_core() {
    local build_flag="${1:-}"
    if ! docker_available; then
        warn "Docker daemon became unavailable before Compose reconciliation."
        return 1
    fi
    require_docker
    case "$build_flag" in
        ""|--build) ;;
        *) warn "Unknown compose_up_core option: $build_flag"; return 1 ;;
    esac
    preflight_tools_stack || return 1
    # Do not remove orphan containers: a shared Compose project may contain
    # user-added web services not declared in this checkout.
    if [[ "$build_flag" == "--build" ]]; then
        compose_tools up -d --build --wait || return 1
    else
        compose_tools up -d --wait || return 1
    fi
}

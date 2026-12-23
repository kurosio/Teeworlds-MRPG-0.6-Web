#!/usr/bin/env bash
# Roll back failed image/container changes without touching persistent data.
# Sourced by tools.sh.
TOOLS_RECOVERY_ACTIVE=0
TOOLS_RECOVERY_HAD_CONTAINERS=0
TOOLS_RECOVERY_ID=""
TOOLS_RECOVERY_TAGS=()
TOOLS_RECOVERY_REFS=()


tools_recovery_reset() {
    TOOLS_RECOVERY_ACTIVE=0
    TOOLS_RECOVERY_HAD_CONTAINERS=0
    TOOLS_RECOVERY_ID=""
    TOOLS_RECOVERY_TAGS=()
    TOOLS_RECOVERY_REFS=()
}

tools_recovery_discard() {
    local tag
    for tag in "${TOOLS_RECOVERY_TAGS[@]}"; do
        if ! "${DOCKER_BIN:-docker}" image rm "$tag" >/dev/null 2>&1; then
            warn "Could not remove temporary recovery tag: $tag"
        fi
    done
    tools_recovery_reset
}

# Tag the exact old image when it still exists. Docker can retain a container
# after its image was force-removed; in that case, commit the container's
# writable filesystem as a temporary recovery image before Compose replaces it.
# Bind mounts and named volumes are not part of a commit and remain untouched.
# Runtime database/bot credentials are cleared in the snapshot; Compose supplies
# them again when it recreates the service, so recovery tags do not store secrets.
tools_recovery_snapshot_image() {
    local image_id="$1" container="$2" backup="$3" service="$4"
    local docker_bin="${DOCKER_BIN:-docker}"

    if "$docker_bin" image inspect "$image_id" >/dev/null 2>&1; then
        if ! "$docker_bin" image tag "$image_id" "$backup"; then
            warn "Could not tag the previous $service image ($image_id); refusing a change without a rollback snapshot."
            return 1
        fi
        return 0
    fi

    warn "The previous $service image ($image_id) is missing locally; snapshotting its existing container instead."
    if ! "$docker_bin" commit --pause=true \
        --change 'ENV EDITOR_DB_PASSWORD=' \
        --change 'ENV DISCORD_BOT_TOKEN=' \
        --message "Teeworlds tools rollback snapshot for $service" \
        "$container" "$backup" >/dev/null; then
        warn "Could not snapshot the existing $service container; refusing a change without a rollback snapshot."
        return 1
    fi
    log "Captured a rollback image from the existing $service container."
}

tools_recovery_begin() {
    tools_recovery_reset
    TOOLS_RECOVERY_ID="${BASHPID:-$$}-${RANDOM}-${RANDOM}"

    local service container_output container image_data image_id image_ref backup index
    for service in "${TOOLS_SERVICES[@]}"; do
        if ! container_output="$(compose_tools ps -a -q "$service" 2>/dev/null)"; then
            warn "Could not inspect the existing $service container; refusing a change without a rollback snapshot."
            tools_recovery_discard
            return 1
        fi
        index=0
        while IFS= read -r container; do
            [[ -n "$container" ]] || continue
            TOOLS_RECOVERY_HAD_CONTAINERS=1
            if ! image_data="$("${DOCKER_BIN:-docker}" inspect --format '{{.Image}}|{{.Config.Image}}' "$container" 2>/dev/null)"; then
                warn "Could not inspect the previous $service image ($container); refusing a change without a rollback snapshot."
                tools_recovery_discard
                return 1
            fi
            image_id="${image_data%%|*}"
            image_ref="${image_data#*|}"
            if [[ "$image_data" == "$image_id" || -z "$image_id" || -z "$image_ref" ]]; then
                warn "Docker returned incomplete image details for $service ($container); refusing a change without a rollback snapshot."
                tools_recovery_discard
                return 1
            fi

            backup="teeworlds-tools/rollback-${TOOLS_RECOVERY_ID}-${service}-${index}:previous"
            if ! tools_recovery_snapshot_image "$image_id" "$container" "$backup" "$service"; then
                tools_recovery_discard
                return 1
            fi
            TOOLS_RECOVERY_TAGS+=("$backup")
            TOOLS_RECOVERY_REFS+=("$image_ref")
            index=$((index + 1))
        done <<< "$container_output"
    done

    TOOLS_RECOVERY_ACTIVE=1
    log "Captured rollback images for ${#TOOLS_RECOVERY_TAGS[@]} existing container(s)."
}

tools_recovery_restore_images() {
    local index image_ref backup failed=0
    for index in "${!TOOLS_RECOVERY_TAGS[@]}"; do
        image_ref="${TOOLS_RECOVERY_REFS[$index]}"
        backup="${TOOLS_RECOVERY_TAGS[$index]}"
        # A digest is immutable; the backup tag keeps its image available locally.
        [[ "$image_ref" == *@* ]] && continue
        if ! "${DOCKER_BIN:-docker}" image tag "$backup" "$image_ref"; then
            warn "Could not restore image tag $image_ref from $backup."
            failed=1
        fi
    done
    return "$failed"
}

tools_recovery_restore_stack() {
    local reconcile="${1:-1}"
    if ! tools_recovery_restore_images; then
        warn "Previous image tags could not all be restored; recovery snapshots are retained."
        return 1
    fi
    if [[ "$reconcile" != "1" ]]; then
        warn "Image tags were restored, but the stack was not restarted because the source rollback was unsafe."
        return 1
    fi

    if (( TOOLS_RECOVERY_HAD_CONTAINERS )); then
        if ! tools_activate_stack; then
            warn "The previous images were restored, but the containers did not become healthy; recovery snapshots are retained."
            return 1
        fi
    elif ! compose_tools down; then
        warn "Could not remove containers created by the failed first start; data and volumes were not removed."
        return 1
    fi

    tools_recovery_discard
    log "Previous container state restored; persistent data and volumes were left untouched."
}

tools_recovery_run_compose() {
    local build_flag="${1:-}"
    tools_recovery_begin || return 1
    if compose_up_core "$build_flag"; then
        tools_recovery_discard
        return 0
    fi

    warn "Compose reconciliation failed; restoring the previous container images and service state."
    tools_recovery_restore_stack 1 || true
    return 1
}

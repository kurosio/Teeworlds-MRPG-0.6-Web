#!/usr/bin/env bash
# One pass: compare every folder with every target and fix the differences.
# Sourced by file-sync after lib/transport.sh; never executed.
#
# Per file (the master is the folder under ROOT):
#   missing on the target       → send
#   size or mtime differ        → send
#   same size and mtime         → identical
#   same size, mtime differs    → CHECKSUM=1 compares sha256 before sending
#   only on the target          → delete (push) or fetch (two-way)
#
# A folder that fails is retried a few times inside the pass and then queued
# with a backoff, so one offline server never stops the other folders.

# ── one folder on one target ─────────────────────────────────────────────────
# Returns: 0 = done, 1 = the target was unreachable or unreadable.
sync_folder() {
    local idx=$1 dir=$2
    local label="${T_NAME[idx]}/$dir"
    local source remote_dir
    source=$(resolve_folder "$dir")
    remote_dir=$(target_folder "${T_PARENT[idx]}" "$dir")

    if [[ ! -d $source ]]; then
        warn "$label: the source folder does not exist, skipped: $source"
        return 0
    fi

    local workdir
    workdir=$(mktemp -d "${TMPDIR:-/tmp}/file-sync.XXXXXX") || die "Cannot create a temporary directory"
    local rc=0
    # Globals on purpose: compare_and_transfer reads them as namerefs (a local
    # array and a nameref with the same name would clash).
    # shellcheck disable=SC2034 # filled by load_manifest, read as namerefs
    declare -gA MANIFEST_SRC=() MANIFEST_DST=()
    if ! manifest_local "$source" "$workdir/source.list"; then
        err "$label: cannot read the source folder: $source"
        rc=0
    elif ! build_manifest "$idx" "$remote_dir" "$workdir/target.list" 2>"$workdir/stderr"; then
        err "$label: cannot list $remote_dir"
        rc=1
    else
        load_manifest "$workdir/source.list" MANIFEST_SRC "$dir"
        load_manifest "$workdir/target.list" MANIFEST_DST "$dir"
        compare_and_transfer "$idx" "$dir" "$label" MANIFEST_SRC MANIFEST_DST
        rc=0
    fi
    rm -rf -- "$workdir"
    return "$rc"
}

compare_and_transfer() {
    local idx=$1 dir=$2 label=$3
    local -n SRC=$4
    local -n DST=$5
    local -a push=() pull=() remove=()
    local rel src_info dst_info src_size src_mtime dst_size dst_mtime total=0
    local -a names=()
    mapfile -t names < <(
        {
            if (( ${#SRC[@]} )); then printf '%s\n' "${!SRC[@]}"; fi
            if (( ${#DST[@]} )); then printf '%s\n' "${!DST[@]}"; fi
        } | sort -u
    )

    for rel in ${names[@]+"${names[@]}"}; do
        src_info=${SRC[$rel]:-}
        dst_info=${DST[$rel]:-}

        if [[ -z $src_info ]]; then
            if [[ $MODE == two-way ]]; then
                pull+=("$rel")
            elif (( DELETE )); then
                remove+=("$rel")
            elif (( VERBOSE )); then
                log "$label: kept $rel (only on the target, DELETE=0)"
            fi
            continue
        fi

        src_size=${src_info%%$'\t'*}
        src_mtime=${src_info#*$'\t'}
        if [[ -z $dst_info ]]; then
            push+=("$rel")
            total=$((total + src_size))
            continue
        fi
        dst_size=${dst_info%%$'\t'*}
        dst_mtime=${dst_info#*$'\t'}

        [[ $src_size == "$dst_size" && $src_mtime == "$dst_mtime" ]] && continue
        if [[ $src_size == "$dst_size" ]] && same_content "$idx" "$dir" "$rel"; then
            (( VERBOSE )) && log "$label: $rel is identical (same sha256)"
            continue
        fi
        if [[ $MODE == two-way && -n $dst_mtime ]] && (( dst_mtime > src_mtime )); then
            pull+=("$rel")
        else
            push+=("$rel")
            total=$((total + src_size))
        fi
    done

    if (( ${#push[@]} == 0 && ${#pull[@]} == 0 && ${#remove[@]} == 0 )); then
        (( VERBOSE )) && log "$label: up to date (${#SRC[@]} file(s))"
        return 0
    fi

    local summary=""
    (( DRY_RUN )) && summary="dry run: "
    summary+="${#SRC[@]} file(s);"
    (( ${#push[@]} ))   && summary+=" $(human_size "$total") to send: ${#push[@]} file(s);"
    (( ${#pull[@]} ))   && summary+=" to fetch: ${#pull[@]} file(s);"
    (( ${#remove[@]} )) && summary+=" to delete: ${#remove[@]} file(s);"
    log "$label: ${summary%;}"

    # A failed transfer is reported and the folder is queued for a retry like an
    # unreachable one: a full disk or a permission change clears up the same way.
    if (( ${#push[@]} )) && ! push_files "$idx" "$dir" "${push[@]}"; then
        err "$label: sending ${#push[@]} file(s) failed"
        return 1
    fi
    if (( ${#pull[@]} )) && ! pull_files "$idx" "$dir" "${pull[@]}"; then
        err "$label: fetching ${#pull[@]} file(s) failed"
        return 1
    fi
    if (( ${#remove[@]} )) && ! delete_files "$idx" "$dir" "${remove[@]}"; then
        err "$label: deleting ${#remove[@]} file(s) failed"
        return 1
    fi
    (( DRY_RUN )) || CHANGED=$((CHANGED + ${#push[@]} + ${#pull[@]} + ${#remove[@]}))
    prune_empty_dirs "$idx" "$dir"
    return 0
}

# ── retries and backoff ──────────────────────────────────────────────────────
# Backoff after n failures: 30s, 1m, 2m, 4m … capped at 10 minutes.
backoff_seconds() {
    local failures=$1
    local delay=$((30 << (failures - 1)))
    (( delay > 600 )) && delay=600
    (( delay < 10 )) && delay=10
    printf '%s' "$delay"
}

# Is this queued folder due again?
state_due() {
    local next=$1 now
    now=$(date +%s)
    [[ -z $next ]] || (( now >= next ))
}

run_folder_with_retries() {
    local idx=$1 dir=$2
    local target=${T_NAME[idx]}
    local attempt=1
    while :; do
        if sync_folder "$idx" "$dir"; then
            state_clear "$target" "$dir"
            return 0
        fi
        if (( attempt >= RETRIES )); then
            break
        fi
        (( VERBOSE )) && log "${target}/$dir: attempt $attempt of $RETRIES failed, retrying in ${RETRY_DELAY}s"
        sleep "$RETRY_DELAY" 9>&- || true
        attempt=$((attempt + 1))
    done

    local failures next
    failures=$(state_get "$target" "$dir")
    failures=${failures%%$'\t'*}
    is_int "$failures" && (( failures > 0 )) || failures=0
    failures=$((failures + 1))
    next=$(( $(date +%s) + $(backoff_seconds "$failures") ))
    state_set "$target" "$dir" "$failures" "$next"
    err "${target}/$dir: unavailable, retrying in $(( next - $(date +%s) ))s (failure $failures)"
    return 1
}

# Queued folders that are due run first, so a recovered server catches up
# immediately instead of waiting for its original slot in the target list.
run_pending() {
    local target dir failures next
    local -a due=()
    while IFS=$'\t' read -r target dir failures next; do
        [[ -n $target && -n $dir ]] || continue
        if state_due "$next"; then
            due+=("$target|$dir")
        fi
    done < <(state_list)
    (( ${#due[@]} )) || return 0
    (( VERBOSE )) && log "${#due[@]} folder(s) left from an earlier pass"

    local entry idx folder
    for entry in ${due[@]+"${due[@]}"}; do
        target=${entry%%|*}
        folder=${entry#*|}
        idx=$(target_index "$target")
        if [[ -z $idx ]]; then
            state_clear "$target" "$folder"
            continue
        fi
        log "Target $target (retry)"
        run_folder_with_retries "$idx" "$folder" || true
    done
}

target_index() {
    local name=$1 idx
    for idx in "${!T_NAME[@]}"; do
        [[ ${T_NAME[idx]} == "$name" ]] && printf '%s' "$idx" && return 0
    done
    return 1
}

# ── the pass ─────────────────────────────────────────────────────────────────
run_pass() {
    RUN_ERRORS=0
    CHANGED=0
    local idx dir

    run_pending

    for idx in "${!T_NAME[@]}"; do
        (( VERBOSE )) && log "Target ${T_NAME[idx]} ($(target_label "$idx"))"
        for dir in "${PATH_ITEMS[@]}"; do
            if [[ -n $(state_get "${T_NAME[idx]}" "$dir") ]]; then
                continue # still backing off, handled by run_pending
            fi
            run_folder_with_retries "$idx" "$dir" || RUN_ERRORS=$((RUN_ERRORS + 1))
        done
    done

    if (( RUN_ERRORS )); then
        warn "Pass finished: $RUN_ERRORS folder(s) unavailable, $CHANGED change(s) applied."
        return 1
    fi
    if (( CHANGED )); then
        log "Pass finished: $CHANGED change(s) applied."
    elif [[ -n $(state_list) ]]; then
        log "Pass finished: everything reachable is up to date; the rest is waiting for a retry."
    else
        log "Pass finished: everything is up to date."
    fi
    return 0
}

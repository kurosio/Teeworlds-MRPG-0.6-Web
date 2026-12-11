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

# A connection that timed out, a rejected login and a remote find that cannot run
# all look like "unavailable" to the queue, but only the first one is worth a quick
# retry. The kind decides the pause before the folder is tried again.
failure_kind() {
    local text=${1:-}
    case $text in
        *"timed out"*|*"Timeout"*|*"timeout"*|*"Operation timed out"*) printf 'timeout' ;;
        *"Connection refused"*) printf 'refused' ;;
        *"No route to host"*|*"Network is unreachable"*|*"Could not resolve"*|*"Connection reset"*|*"Broken pipe"*|*"kex_exchange"*) printf 'network' ;;
        *"Permission denied"*|*"Host key verification failed"*|*"Too many authentication failures"*) printf 'access' ;;
        *"-printf"*|*"unrecognized"*|*"command not found"*|*"not found"*) printf 'remote-tool' ;;
        *"No such file or directory"*) printf 'missing' ;;
        *) printf 'unknown' ;;
    esac
}

# What the user can do about it, in one line.
failure_note() {
    local text=${1:-}
    case $(failure_kind "$text") in
        timeout) printf 'the server did not answer in time, the link is slow or down' ;;
        refused) printf 'the server refused the connection, is sshd listening?' ;;
        network) printf 'the network path to the server is broken' ;;
        access) printf 'the login was rejected, check the key in /root/.ssh/file-sync' ;;
        remote-tool) printf 'the remote find cannot run; install GNU findutils on the server' ;;
        missing) printf 'the folder does not exist on the server' ;;
        *) printf '' ;;
    esac
}

# ── one folder on one target ─────────────────────────────────────────────────
# Returns: 0 = done, 1 = the target was unreachable or unreadable.
sync_folder() {
    local idx=$1 dir=$2
    local label="${T_NAME[idx]}/$dir"
    # Read by run_folder_with_retries to explain the queue entry.
    FAILURE_NOTE="" FAILURE_KIND="unknown"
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
    elif ! build_manifest "$idx" "$remote_dir" "$workdir/target.list" "$workdir/stderr"; then
        # Name the real reason: a slow link, a permission problem or BusyBox find
        # all used to look the same.
        local reason
        reason=$(tr '\n\r' '  ' <"$workdir/stderr" 2>/dev/null | sed 's/  */ /g;s/ $//' | cut -c1-200)
        # failure_kind works on the raw ssh/find text, failure_note on the kind.
        FAILURE_KIND=$(failure_kind "$reason")
        FAILURE_NOTE=$(failure_note "$reason")
        err "$label: cannot list $remote_dir${reason:+ — $reason}"
        rc=1
    else
        load_manifest "$workdir/source.list" MANIFEST_SRC "$dir"
        load_manifest "$workdir/target.list" MANIFEST_DST "$dir"
        # How many files of the master survive EXCLUDE/INCLUDE: a filter that
        # hides everything is otherwise indistinguishable from "up to date".
        local master_total kept_here
        master_total=$(manifest_count "$workdir/source.list")
        kept_here=${#MANIFEST_SRC[@]}
        if (( master_total > 0 && kept_here == 0 )); then
            # A filter that hides everything looks exactly like "up to date";
            # say so instead of silently syncing nothing.
            warn "$label: EXCLUDE/INCLUDE hides all $master_total file(s) of this folder, nothing is copied"
        fi
        compare_and_transfer "$idx" "$dir" "$label" MANIFEST_SRC MANIFEST_DST "$remote_dir"
        rc=0
    fi
    rm -rf -- "$workdir"
    return "$rc"
}

compare_and_transfer() {
    local idx=$1 dir=$2 label=$3
    local -n SRC=$4
    local -n DST=$5
    local remote_dir=$6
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
        # Name both sides: "nothing to do" is only believable when the log shows
        # what was compared and where — that is how a wrong remote path or a
        # filter that hides files becomes visible instead of silent.
        log "$label: up to date — ${#SRC[@]} file(s) on the master, ${#DST[@]} at $remote_dir"
        return 0
    fi

    local summary=""
    (( DRY_RUN )) && summary="dry run: "
    summary+="${#SRC[@]} file(s);"
    (( ${#push[@]} ))   && summary+=" $(human_size "$total") to send: ${#push[@]} file(s);"
    (( ${#pull[@]} ))   && summary+=" to fetch: ${#pull[@]} file(s);"
    (( ${#remove[@]} )) && summary+=" to delete: ${#remove[@]} file(s);"
    log "$label: ${summary%;} → $remote_dir"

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
# A slow or briefly unreachable server comes back on its own, so it is retried
# sooner (10s, 20s, 40s … at most 2m) than a real error that needs somebody to
# fix the server (1m, 2m, 4m … at most 10m).
backoff_seconds() {
    local failures=$1 kind=${2:-unknown}
    local base=60 cap=600
    case $kind in
        timeout|network|refused) base=10 cap=120 ;;
    esac
    local delay=$((base << (failures - 1)))
    (( delay > cap )) && delay=$cap
    (( delay < 5 )) && delay=5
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
    # A slow link needs more patience than a neighbour: per-target overrides.
    local retries=${T_RETRIES[idx]:-$RETRIES}
    local delay=${T_RETRY_DELAY[idx]:-$RETRY_DELAY}
    while :; do
        if sync_folder "$idx" "$dir"; then
            state_clear "$target" "$dir"
            return 0
        fi
        if (( attempt >= retries )); then
            break
        fi
        (( VERBOSE )) && log "${target}/$dir: attempt $attempt of $retries failed, retrying in ${delay}s"
        sleep "$delay" 9>&- || true
        attempt=$((attempt + 1))
    done

    local failures next kind
    failures=$(state_get "$target" "$dir")
    failures=${failures%%$'\t'*}
    is_int "$failures" && (( failures > 0 )) || failures=0
    failures=$((failures + 1))
    kind=${FAILURE_KIND:-unknown}
    next=$(( $(date +%s) + $(backoff_seconds "$failures" "$kind") ))
    state_set "$target" "$dir" "$failures" "$next" "$FAILURE_NOTE"
    err "${target}/$dir: not updated, retrying in $(( next - $(date +%s) ))s (failure $failures)${FAILURE_NOTE:+ — $FAILURE_NOTE}"
    return 1
}

# Queued folders that are due run first, so a recovered server catches up
# immediately instead of waiting for its original slot in the target list.
folder_in_paths() {
    local folder=$1 item
    for item in ${PATH_ITEMS[@]+"${PATH_ITEMS[@]}"}; do
        [[ $item == "$folder" ]] && return 0
    done
    return 1
}

run_pending() {
    local target dir failures next
    local -a due=()
    while IFS=$'\t' read -r target dir failures next _note; do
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
        if ! folder_in_paths "$folder"; then
            state_clear "$target" "$folder" # dropped from PATH since it failed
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
        # Name what was covered: the same sentence used to appear even when a
        # target had no files at all, which hid a wrong remote path.
        log "Pass finished: everything is up to date (${#T_NAME[@]} target(s) × ${#PATH_ITEMS[@]} folder(s))."
    fi
    return 0
}

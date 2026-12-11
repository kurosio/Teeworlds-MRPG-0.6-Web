#!/usr/bin/env bash
# One synchronization pass: compare a folder with every target and fix differences.
# Sourced by file-sync; this file is not a standalone command.
#
# Decision per file (the master is the folder under ROOT):
#   missing on the target       → send
#   size or mtime differ        → send, unless CONFLICT protects a newer target copy
#   same size and mtime         → identical
#   same size, mtime differs    → CHECKSUM=1 compares sha256 before sending
#   only on the target          → delete (push) or fetch (two-way)

# Does the master copy win over the target copy? The conflict policy decides
# first; a size difference is simply a reason to transfer when it allows it.
file_needs_push() {
    local src_mtime=$1 dst_mtime=$2
    case $CONFLICT in
        source) return 0 ;;
        target) return 1 ;;
        newer)
            if [[ -n $dst_mtime ]] && (( dst_mtime > src_mtime )); then
                return 1
            fi
            return 0
            ;;
    esac
}

sync_folder() {
    local idx=$1 folder=$2
    local workdir rc=0
    workdir=$(mktemp -d "${TMPDIR:-/tmp}/file-sync.XXXXXX") || die "Cannot create a temporary directory"
    sync_folder_impl "$idx" "$folder" "$workdir" || rc=$?
    rm -rf -- "$workdir"
    return "$rc"
}

sync_folder_impl() {
    local idx=$1 folder=$2 workdir=$3
    local name=${T_NAME[$1]} parent=${T_PARENT[$1]} label
    label="$name/$folder"
    local source dir
    source=$(resolve_folder "$folder")
    dir=$(target_base "$parent" "$folder")

    if [[ ! -d $source ]]; then
        warn "$label: the source folder does not exist, skipped: $source"
        return 0
    fi
    if ! ensure_target_folder "$idx" "$parent" "$folder"; then
        err "$label: cannot create $dir on the target"
        return 0
    fi

    if ! manifest_local "$source" "$workdir/source.list"; then
        err "$label: cannot read the source folder: $source"
        return 0
    fi
    if ! build_manifest "$idx" "$dir" "$workdir/target.list" 2>"$workdir/stderr"; then
        err "$label: cannot list $dir ($(head -n 1 "$workdir/stderr" 2>/dev/null))"
        return 0
    fi

    local -A SRC=() DST=()
    load_manifest "$workdir/source.list" SRC
    load_manifest "$workdir/target.list" DST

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
        if [[ $src_size == "$dst_size" ]] && same_content "$idx" "$parent" "$folder" "$rel"; then
            (( VERBOSE )) && log "$label: $rel is identical (same sha256)"
            continue
        fi
        if file_needs_push "$src_mtime" "$dst_mtime"; then
            push+=("$rel")
            total=$((total + src_size))
        elif [[ $MODE == two-way ]]; then
            pull+=("$rel")
        else
            log "$label: kept $rel (newer on the target, CONFLICT=$CONFLICT)"
        fi
    done

    if (( ${#push[@]} == 0 && ${#pull[@]} == 0 && ${#remove[@]} == 0 )); then
        if (( VERBOSE )); then
            log "$label: up to date (${#SRC[@]} file(s) in the master)"
        fi
        return 0
    fi

    local summary=""
    (( DRY_RUN )) && summary="dry run: "
    summary+="${#SRC[@]} file(s);"
    (( ${#push[@]} ))   && summary+=" $(human_size "$total") to send:"
    (( ${#push[@]} ))   && summary+=" ${#push[@]} file(s);"
    (( ${#pull[@]} ))   && summary+=" to fetch: ${#pull[@]} file(s);"
    (( ${#remove[@]} )) && summary+=" to delete: ${#remove[@]} file(s);"
    log "$label: ${summary%;}"

    if (( ${#push[@]} )) && ! push_files "$idx" "$parent" "$folder" "${push[@]}"; then
        err "$label: sending ${#push[@]} file(s) failed"
        return 0
    fi
    if (( ${#pull[@]} )) && ! pull_files "$idx" "$parent" "$folder" "${pull[@]}"; then
        err "$label: fetching ${#pull[@]} file(s) failed"
        return 0
    fi
    if (( ${#remove[@]} )) && ! delete_files "$idx" "$parent" "$folder" "${remove[@]}"; then
        err "$label: deleting ${#remove[@]} file(s) failed"
        return 0
    fi
    (( DRY_RUN )) || CHANGED=$((CHANGED + ${#push[@]} + ${#pull[@]} + ${#remove[@]}))
    prune_empty_dirs "$idx" "$parent" "$folder"
    return 0
}

sync_target() {
    local idx=$1 folder
    (( VERBOSE )) && log "Target ${T_NAME[idx]} ($(target_label "$idx"))"
    for folder in "${PATH_ITEMS[@]}"; do
        sync_folder "$idx" "$folder"
    done
}

run_pass() {
    RUN_ERRORS=0
    CHANGED=0
    local idx
    for idx in "${!T_NAME[@]}"; do
        sync_target "$idx"
    done
    if (( RUN_ERRORS )); then
        warn "Pass finished with $RUN_ERRORS error(s), $CHANGED change(s) applied."
        return 1
    fi
    if (( CHANGED )); then
        log "Pass finished: $CHANGED change(s) applied."
    else
        log "Pass finished: everything is up to date."
    fi
    return 0
}

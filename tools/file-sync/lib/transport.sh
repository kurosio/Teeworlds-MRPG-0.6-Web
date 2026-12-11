#!/usr/bin/env bash
# Talking to a target: manifests, tar streams, deletions and hashing.
# Sourced by file-sync; this file is not a standalone command.
#
# Files travel as one tar stream over stdin/stdout of a single SSH connection,
# so a host without rsync still works and every transfer is one login. A
# manifest has three NUL-terminated fields per file: path, size, mtime.

# Quote a value for the remote POSIX shell.
shq() { printf "'%s'" "${1//\'/\'\\\'\'}"; }

target_ssh() { [[ ${T_KIND[$1]} == ssh ]]; }

target_dest() {
    local idx=$1
    printf '%s%s' "${T_USER[idx]:+${T_USER[idx]}@}" "${T_HOST[idx]}"
}

ssh_run() {
    local idx=$1
    shift
    local -a args=("${SSH_OPTIONS[@]}")
    [[ -n ${T_PORT[idx]} ]] && args+=(-p "${T_PORT[idx]}")
    ssh "${args[@]}" -- "$(target_dest "$idx")" "$@"
}

# <parent folder on the target>/<folder>
target_base() { printf '%s/%s' "${1%/}" "$2"; }

# ── exclusions ───────────────────────────────────────────────────────────────
# A pattern with a slash matches the relative path, otherwise the file name.
path_excluded() {
    local rel=$1 pattern
    for pattern in "${EXCLUDES[@]}"; do
        [[ -n $pattern ]] || continue
        # shellcheck disable=SC2254 # patterns are globs on purpose
        case $rel in
            $pattern|*/$pattern) return 0 ;;
        esac
        # shellcheck disable=SC2254
        case ${rel##*/} in
            $pattern) return 0 ;;
        esac
    done
    return 1
}

# ── manifests ────────────────────────────────────────────────────────────────
# A folder that does not exist yet is an empty folder, not an error: the first
# pass creates it on the target.
manifest_local() {
    local dir=$1 out=$2
    if [[ -d $dir ]]; then
        { cd -- "$dir" && find . -type f -printf '%P\t%s\t%T@\0'; } >"$out"
    else
        : >"$out"
    fi
}

manifest_remote() {
    local idx=$1 dir=$2 out=$3
    ssh_run "$idx" "{ cd $(shq "$dir") 2>/dev/null || exit 0; } && find . -type f -printf '%P\t%s\t%T@\0'" >"$out"
}

build_manifest() {
    local idx=$1 dir=$2 out=$3
    if target_ssh "$idx"; then
        manifest_remote "$idx" "$dir" "$out"
    else
        manifest_local "$dir" "$out"
    fi
}

# Load a manifest into an associative array: relative path → "size<TAB>mtime".
load_manifest() {
    local file=$1
    # shellcheck disable=SC2034 # the caller reads the resulting array
    local -n store=$2
    store=()
    local record rel size mtime
    while IFS= read -r -d '' record; do
        rel=${record%%$'\t'*}
        record=${record#*$'\t'}
        size=${record%%$'\t'*}
        mtime=${record#*$'\t'}
        mtime=${mtime%%.*}
        [[ -n $rel && $rel != "." ]] || continue
        path_excluded "$rel" && continue
        # shellcheck disable=SC2034 # the caller reads the resulting array
        store["$rel"]=$size$'\t'$mtime
    done <"$file"
}

# One NUL-terminated record per file.
manifest_count() {
    local count
    count=$(tr -cd '\0' <"$1" | wc -c)
    printf '%s' "$count"
}

# ── transfers ────────────────────────────────────────────────────────────────
# Archive exactly the named files (relative to <dir>) to stdout.
tar_create() {
    local dir=$1
    shift
    ( cd -- "$dir" && printf '%s\0' "$@" |
        tar --null --files-from=- --create --file=- )
}

# GNU tar warns when a mtime is slightly in the future (clock skew between two
# hosts). Such a file is valid: silence only that warning, when it exists.
TAR_WARN_OPTS=()
if tar --warning=no-timestamp --version >/dev/null 2>&1; then
    TAR_WARN_OPTS=(--warning=no-timestamp)
fi

tar_extract() {
    local dir=$1
    tar "${TAR_WARN_OPTS[@]}" --extract --file=- --directory="$dir" \
        --no-same-owner --no-overwrite-dir
}

push_files() {
    local idx=$1 parent=$2 folder=$3
    shift 3
    (( $# )) || return 0
    local source
    source=$(resolve_folder "$folder")
    if (( DRY_RUN )); then
        printf '  [%s] would send %d file(s)\n' "${T_NAME[idx]}/$folder" "$#"
        return 0
    fi
    if target_ssh "$idx"; then
        tar_create "$source" "$@" |
            ssh_run "$idx" "tar ${TAR_WARN_OPTS[*]} --extract --file=- --directory=$(shq "$(target_base "$parent" "$folder")") --no-same-owner --no-overwrite-dir"
    else
        mkdir -p -- "$(target_base "$parent" "$folder")"
        tar_create "$source" "$@" | tar_extract "$(target_base "$parent" "$folder")"
    fi
}

pull_files() {
    local idx=$1 parent=$2 folder=$3
    shift 3
    (( $# )) || return 0
    local destination
    destination=$(resolve_folder "$folder")
    if (( DRY_RUN )); then
        printf '  [%s] would fetch %d file(s)\n' "${T_NAME[idx]}/$folder" "$#"
        return 0
    fi
    if target_ssh "$idx"; then
        printf '%s\0' "$@" |
            ssh_run "$idx" "cd $(shq "$(target_base "$parent" "$folder")") && tar --null --files-from=- --create --file=-" |
            tar_extract "$destination"
    else
        tar_create "$(target_base "$parent" "$folder")" "$@" | tar_extract "$destination"
    fi
}

delete_files() {
    local idx=$1 parent=$2 folder=$3
    shift 3
    (( $# )) || return 0
    local dir
    dir=$(target_base "$parent" "$folder")
    if (( DRY_RUN )); then
        printf '  [%s] would delete %d file(s)\n' "${T_NAME[idx]}/$folder" "$#"
        return 0
    fi
    if target_ssh "$idx"; then
        printf '%s\0' "$@" |
            ssh_run "$idx" "cd $(shq "$dir") && xargs -0 -r rm -f --"
    else
        local rel
        for rel in "$@"; do
            rm -f -- "$dir/$rel"
        done
    fi
}

prune_empty_dirs() {
    local idx=$1 parent=$2 folder=$3
    (( PRUNE_DIRS && !DRY_RUN )) || return 0
    local dir
    dir=$(target_base "$parent" "$folder")
    if target_ssh "$idx"; then
        ssh_run "$idx" "cd $(shq "$dir") && find . -mindepth 1 -type d -empty -delete" || true
    else
        find "$dir" -mindepth 1 -type d -empty -delete 2>/dev/null || true
    fi
}

ensure_target_folder() {
    local idx=$1 parent=$2 folder=$3
    local dir
    dir=$(target_base "$parent" "$folder")
    (( DRY_RUN )) && return 0
    if target_ssh "$idx"; then
        ssh_run "$idx" "mkdir -p -- $(shq "$dir")"
    else
        mkdir -p -- "$dir"
    fi
}

# ── hashing ──────────────────────────────────────────────────────────────────
file_hash() {
    local idx=$1 parent=$2 folder=$3 rel=$4
    local path
    path="$(target_base "$parent" "$folder")/$rel"
    if target_ssh "$idx"; then
        ssh_run "$idx" "sha256sum -- $(shq "$path")" | cut -d' ' -f1
    else
        sha256sum -- "$path" | cut -d' ' -f1
    fi
}

# CHECKSUM=1: same size but a different mtime — do the bytes really differ?
same_content() {
    local idx=$1 parent=$2 folder=$3 rel=$4
    (( CHECKSUM )) || return 1
    local source src_hash dst_hash
    source="$(resolve_folder "$folder")/$rel"
    [[ -f $source ]] || return 1
    src_hash=$(sha256sum -- "$source" 2>/dev/null | cut -d' ' -f1) || return 1
    dst_hash=$(file_hash "$idx" "$parent" "$folder" "$rel" 2>/dev/null) || return 1
    [[ -n $src_hash && $src_hash == "$dst_hash" ]]
}

# Remote commands the sync itself needs (setup-server.sh and check-server.sh
# install and test the same list; keep the three in step).
remote_required_commands() {
    printf '%s' "tar find stat xargs mkdir sha256sum"
}

missing_remote_commands() {
    local idx=$1 commands=$2 cmd missing=""
    for cmd in $commands; do
        ssh_run "$idx" "command -v $cmd >/dev/null 2>&1" || missing+="$cmd "
    done
    printf '%s' "$missing"
}

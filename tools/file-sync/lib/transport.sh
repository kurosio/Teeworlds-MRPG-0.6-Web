#!/usr/bin/env bash
# Talking to a target: manifests, transfers, deletions, hashing.
# Sourced by file-sync after lib/config.sh; never executed.
#
# Files travel as one tar stream over one SSH call per folder, so a minimal
# server without rsync works. A manifest has one NUL-terminated record per
# file with three TAB-separated fields: relative path, size, mtime.

# The same shell code runs locally (executed by script_shell) and remotely
# (executed by the remote login shell). Keep it POSIX: a server may use sh.
# shellcheck disable=SC2016 # "$1" is expanded by that shell, not here
MANIFEST_SH='cd "$1" 2>/dev/null || exit 0; find . -type f -printf "%P\t%s\t%T@\0"'
# shellcheck disable=SC2016 # "$1" is expanded by that shell, not here
CHECK_SH='c=$1; command -v "$c" >/dev/null 2>&1'

# Run a snippet locally under sh (never bash: the remote side is sh too).
script_shell() { sh -c "$@"; }

target_ssh() { [[ ${T_KIND[$1]} == ssh ]]; }

target_dest() {
    local idx=$1
    printf '%s%s' "${T_USER[idx]:+${T_USER[idx]}@}" "${T_HOST[idx]}"
}

# A distant server (China → Europe is ~250 ms) needs a longer connect timeout than a
# neighbour; a per-target TIMEOUT replaces the global ConnectTimeout.
target_ssh_options() {
    local idx=$1
    local option
    # Separate lines: a combined "local idx=$1 timeout=${T_TIMEOUT[idx]}" expands
    # before idx is set.
    local timeout=${T_TIMEOUT[idx]:-}
    local -a options=()
    local -a global=(${SSH_OPTIONS[@]+"${SSH_OPTIONS[@]}"})
    local i
    for ((i = 0; i < ${#global[@]}; i++)); do
        option=${global[i]}
        # "-o ConnectTimeout=N" arrives as two words.
        if [[ -n $timeout && $option == -o && ${global[i+1]:-} == ConnectTimeout=* ]]; then
            options+=(-o "ConnectTimeout=$timeout")
            i=$((i + 1))
            continue
        fi
        if [[ -n $timeout && $option == ConnectTimeout=* ]]; then
            options+=("ConnectTimeout=$timeout")
            continue
        fi
        options+=("$option")
    done
    if [[ -n $timeout ]] && [[ " ${options[*]} " != *" ConnectTimeout="* ]]; then
        options+=(-o "ConnectTimeout=$timeout")
    fi
    printf '%s\n' ${options[@]+"${options[@]}"}
}

ssh_run() {
    local idx=$1
    shift
    local -a args=()
    mapfile -t args < <(target_ssh_options "$idx")
    mapfile -t -O "${#args[@]}" args < <(ssh_identity_args)
    [[ -n ${T_PORT[idx]} ]] && args+=(-p "${T_PORT[idx]}")
    ssh "${args[@]}" -- "$(target_dest "$idx")" "$@"
}

# Same call with stdin closed: a target that asks for a password or a host key
# fails at once instead of waiting forever. Used for all read-only work
# (counts, doctor, status) so a pass can never hang.
ssh_probe() {
    local idx=$1
    shift
    local -a args=()
    mapfile -t args < <(target_ssh_options "$idx")
    args+=(-o PasswordAuthentication=no -o KbdInteractiveAuthentication=no)
    mapfile -t -O "${#args[@]}" args < <(ssh_identity_args)
    [[ -n ${T_PORT[idx]} ]] && args+=(-p "${T_PORT[idx]}")
    ssh "${args[@]}" -- "$(target_dest "$idx")" "$@" </dev/null
}

# ── exclusions and allow-list ────────────────────────────────────────────────
# The same matching rule for both: a pattern with a slash matches the relative
# path, otherwise the file name at any depth.
matches_pattern() {
    local pattern=$1 rel=$2
    # shellcheck disable=SC2254 # patterns are globs on purpose
    case $rel in
        $pattern|*/$pattern) return 0 ;;
    esac
    # shellcheck disable=SC2254
    case ${rel##*/} in
        $pattern) return 0 ;;
    esac
    return 1
}

# With INCLUDE lines, only the matching paths travel; the relative path is matched
# both inside the folder and relative to ROOT, so "server_data/wiki_content.txt"
# works for PATH=server_data too.
path_included() {
    local rel=$1 folder=$2 pattern
    (( ${#INCLUDES[@]} )) || return 0
    for pattern in "${INCLUDES[@]}"; do
        matches_pattern "$pattern" "$rel" && return 0
        [[ -n $folder ]] && matches_pattern "$pattern" "${folder%/}/$rel" && return 0
    done
    return 1
}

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
# A folder that does not exist yet is an empty folder: the first pass creates it.
manifest_local() {
    local dir=$1 out=$2
    script_shell "$MANIFEST_SH" sh "$dir" >"$out"
}

manifest_remote() {
    local idx=$1 dir=$2 out=$3 err=${4:-/dev/null}
    ssh_run "$idx" "sh -c $(shq "$MANIFEST_SH") sh $(shq "$dir")" >"$out" 2>"$err"
}

# 0 = the folder was read, 1 = the target could not be read.
# $4 receives the error text of a failing remote call, so the caller can show the
# real reason (unreachable, permission, BusyBox find) instead of only "unavailable".
build_manifest() {
    local idx=$1 dir=$2 out=$3 err=${4:-/dev/null}
    if target_ssh "$idx"; then
        manifest_remote "$idx" "$dir" "$out" "$err"
    else
        manifest_local "$dir" "$out" 2>"$err"
    fi
}

# Load a manifest into an associative array: path → "size<TAB>mtime".
load_manifest() {
    local file=$1
    local folder=${3:-}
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
        path_included "$rel" "${3:-}" || continue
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
TAR_EXTRACT_OPTS=(--extract --file=- --no-same-owner --no-overwrite-dir)
# GNU tar warns when a mtime is slightly in the future (clock skew); the file is
# fine, so silence only that warning when this tar knows the option.
if tar --warning=no-timestamp --version >/dev/null 2>&1; then
    TAR_EXTRACT_OPTS+=(--warning=no-timestamp)
fi
TAR_EXTRACT_ARGS="${TAR_EXTRACT_OPTS[*]}"

# Archive exactly the named files (relative to <dir>) to stdout.
tar_create() {
    local dir=$1
    shift
    ( cd -- "$dir" && printf '%s\0' "$@" |
        tar --null --files-from=- --create --file=- )
}

push_files() {
    local idx=$1 dir=$2
    shift 2
    (( $# )) || return 0
    local source
    source=$(resolve_folder "$dir")
    if (( DRY_RUN )); then
        printf '  [%s] would send %d file(s)\n' "${T_NAME[idx]}/$dir" "$#" >&2
        return 0
    fi
    if target_ssh "$idx"; then
        local remote_dir
        remote_dir=$(target_folder "${T_PARENT[idx]}" "$dir")
        tar_create "$source" "$@" |
            ssh_run "$idx" "mkdir -p -- $(shq "$remote_dir") && tar $TAR_EXTRACT_ARGS --directory=$(shq "$remote_dir")"
    else
        mkdir -p -- "$(target_folder "${T_PARENT[idx]}" "$dir")"
        tar_create "$source" "$@" | tar "${TAR_EXTRACT_OPTS[@]}" --directory="$(target_folder "${T_PARENT[idx]}" "$dir")"
    fi
}

pull_files() {
    local idx=$1 dir=$2
    shift 2
    (( $# )) || return 0
    local destination remote_dir
    destination=$(resolve_folder "$dir")
    remote_dir=$(target_folder "${T_PARENT[idx]}" "$dir")
    if (( DRY_RUN )); then
        printf '  [%s] would fetch %d file(s)\n' "${T_NAME[idx]}/$dir" "$#" >&2
        return 0
    fi
    if target_ssh "$idx"; then
        printf '%s\0' "$@" |
            ssh_run "$idx" "cd $(shq "$remote_dir") && tar --null --files-from=- --create --file=-" |
            tar "${TAR_EXTRACT_OPTS[@]}" --directory="$destination"
    else
        tar_create "$remote_dir" "$@" | tar "${TAR_EXTRACT_OPTS[@]}" --directory="$destination"
    fi
}

delete_files() {
    local idx=$1 dir=$2
    shift 2
    (( $# )) || return 0
    local remote_dir
    remote_dir=$(target_folder "${T_PARENT[idx]}" "$dir")
    if (( DRY_RUN )); then
        printf '  [%s] would delete %d file(s)\n' "${T_NAME[idx]}/$dir" "$#" >&2
        return 0
    fi
    if target_ssh "$idx"; then
        printf '%s\0' "$@" |
            ssh_run "$idx" "cd $(shq "$remote_dir") && xargs -0 -r rm -f --"
    else
        local rel
        for rel in "$@"; do
            rm -f -- "$remote_dir/$rel"
        done
    fi
}

prune_empty_dirs() {
    local idx=$1 dir=$2 remote_dir
    (( PRUNE_DIRS && !DRY_RUN )) || return 0
    remote_dir=$(target_folder "${T_PARENT[idx]}" "$dir")
    if target_ssh "$idx"; then
        ssh_run "$idx" "cd $(shq "$remote_dir") && find . -mindepth 1 -type d -empty -delete" || true
    else
        find "$remote_dir" -mindepth 1 -type d -empty -delete 2>/dev/null || true
    fi
}

ensure_target_folder() {
    local idx=$1 dir=$2 remote_dir
    remote_dir=$(target_folder "${T_PARENT[idx]}" "$dir")
    (( DRY_RUN )) && return 0
    if target_ssh "$idx"; then
        ssh_run "$idx" "mkdir -p -- $(shq "$remote_dir")"
    else
        mkdir -p -- "$remote_dir"
    fi
}

# ── hashing ──────────────────────────────────────────────────────────────────
# CHECKSUM=1: same size but a different mtime — do the bytes really differ?
same_content() {
    local idx=$1 dir=$2 rel=$3
    (( CHECKSUM )) || return 1
    local source remote_path src_hash dst_hash
    source="$(resolve_folder "$dir")/$rel"
    remote_path="$(target_folder "${T_PARENT[idx]}" "$dir")/$rel"
    [[ -f $source ]] || return 1
    src_hash=$(sha256sum -- "$source" 2>/dev/null | cut -d' ' -f1) || return 1
    if target_ssh "$idx"; then
        dst_hash=$(ssh_probe "$idx" "sha256sum -- $(shq "$remote_path")" 2>/dev/null | cut -d' ' -f1) || return 1
    else
        dst_hash=$(sha256sum -- "$remote_path" 2>/dev/null | cut -d' ' -f1) || return 1
    fi
    [[ -n $src_hash && $src_hash == "$dst_hash" ]]
}

# ── remote readiness ─────────────────────────────────────────────────────────
remote_required_commands() { printf '%s' "tar find stat xargs mkdir sha256sum"; }

missing_remote_commands() {
    local idx=$1 cmd missing=""
    for cmd in $(remote_required_commands); do
        ssh_probe "$idx" "sh -c $(shq "$CHECK_SH") sh $cmd" >/dev/null 2>&1 || missing+="$cmd "
    done
    printf '%s' "$missing"
}

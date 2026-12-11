#!/usr/bin/env bash
# sync.conf parsing and validation.
# Sourced by file-sync after lib/conf-read.sh; this file is not a standalone command.
#
# The file is parsed, never sourced: a malformed line can not run commands.
# Directives:
#   SETTING = value
#   PATH <folder>                  folder under ROOT to synchronize
#   TARGET <name> <destination> [<parent>]
#   EXCLUDE <pattern>              file name (skins/*.png) or shell glob (*.log)
#   SSH_OPTION <option>            passed to every ssh call

# ── defaults (sync.conf replaces them) ───────────────────────────────────────
# shellcheck disable=SC2034 # the values are read by the other sourced modules
ROOT=$SELF_DIR
MODE="push"                 # push = the master overwrites targets; two-way = newest wins
CONFLICT="newer"            # newer | source | target
DELETE=1                    # 1 = propagate deletions from the master
PRUNE_DIRS=1                # 1 = remove directories that became empty
CHECKSUM=0                  # 1 = sha256 when size matches but mtime differs
INTERVAL=60                 # seconds between passes; 0 = exit after one pass
LOG_FILE=""                 # empty = stderr only (the journal keeps it)
MAX_LOG_SIZE="5M"
MAX_LOG_BYTES=5242880
VERBOSE=0
LOCK_FILE=""                # empty = $TMPDIR or /tmp; one lock per configuration
DRY_RUN=0
RUN_ERRORS=0
CHANGED=0
# shellcheck disable=SC2034 # read by lib/transport.sh and lib/sync.sh
declare -a EXCLUDES=(".DS_Store" "*.swp" "*.tmp" "*~" "Thumbs.db")
declare -a SSH_OPTIONS=(-o BatchMode=yes -o ConnectTimeout=10 -o ServerAliveInterval=30)
declare -a PATH_ITEMS=()
declare -a T_NAME=() T_KIND=() T_HOST=() T_PORT=() T_USER=() T_PARENT=()

valid_abs_dir() {
    local value=$1 part
    [[ $value == /* ]] || return 1
    local -a parts=()
    IFS=/ read -r -a parts <<<"$value"
    for part in ${parts[@]+"${parts[@]}"}; do
        [[ $part != ".." ]] || return 1
    done
    [[ $value != *$'\n'* && $value != *$'\t'* ]] || return 1
    [[ $value != *'"'* ]] || return 1
    return 0
}

valid_folder() {
    local value=$1
    [[ -n $value && $value != "." && $value != "/" ]] || return 1
    [[ $value != /* && $value != *".."* ]] || return 1
    [[ $value != */ ]] || return 1
    [[ $value != -* ]] || return 1
    [[ $value != *$'\n'* && $value != *$'\t'* ]] || return 1
    return 0
}

load_config() {
    [[ -f $SYNC_CONFIG ]] ||
        cfg_die "Configuration not found: $SYNC_CONFIG — copy $SYNC_EXAMPLE to sync.conf and edit it."

    local line line_no=0 value directive rest
    local -a words=()
    while IFS= read -r line || [[ -n $line ]]; do
        line_no=$((line_no + 1))
        line=$(strip_ws "$line")
        [[ -z $line || $line == \#* ]] && continue
        directive=$(line_directive "$line")
        rest=$(directive_rest "${line#"$directive"}")

        case $directive in
            TARGET)
                read_words_into words "$rest"
                (( ${#words[@]} >= 2 )) || cfg_die "sync.conf:$line_no: TARGET <name> <destination> [<parent>]"
                (( ${#words[@]} <= 3 )) || cfg_die "sync.conf:$line_no: TARGET takes at most three values"
                add_target "${words[0]}" "${words[1]}" "${words[2]:-}" "$line_no"
                continue
                ;;
            PATH)
                read_words_into words "$rest"
                (( ${#words[@]} == 1 )) || cfg_die "sync.conf:$line_no: PATH <folder> (one folder per line)"
                valid_folder "${words[0]}" ||
                    cfg_die "sync.conf:$line_no: PATH must be a relative folder without '..' and without a trailing slash: ${words[0]}"
                PATH_ITEMS+=("${words[0]}")
                continue
                ;;
            EXCLUDE)
                read_words_into words "$rest"
                (( ${#words[@]} == 1 )) || cfg_die "sync.conf:$line_no: EXCLUDE <pattern> (one pattern per line)"
                EXCLUDES+=("${words[0]}")
                continue
                ;;
            SSH_OPTION)
                read_words_into words "$rest"
                (( ${#words[@]} >= 1 )) || cfg_die "sync.conf:$line_no: SSH_OPTION <option>"
                SSH_OPTIONS+=("${words[@]}")
                continue
                ;;
        esac

        [[ $line == *=* ]] || cfg_die "sync.conf:$line_no: unknown line: $line"
        value=$(unquote "$rest")
        case $directive in
            ROOT)         ROOT=$value ;;
            MODE)         MODE=$value ;;
            CONFLICT)     CONFLICT=$value ;;
            DELETE)       DELETE=$value ;;
            PRUNE_DIRS)   PRUNE_DIRS=$value ;;
            CHECKSUM)     CHECKSUM=$value ;;
            INTERVAL)     INTERVAL=$value ;;
            LOG_FILE)     LOG_FILE=$value ;;
            MAX_LOG_SIZE) MAX_LOG_SIZE=$value ;;
            VERBOSE)      VERBOSE=$value ;;
            LOCK_FILE)    LOCK_FILE=$value ;;
            *) cfg_die "sync.conf:$line_no: unknown setting: $directive (see sync.conf.example)" ;;
        esac
    done <"$SYNC_CONFIG"
}

# TARGET <name> <destination> [<parent>]
#   destination ssh://[user@]host[:port]  → a remote server over SSH
#   destination /absolute/path            → another folder on this machine
# <parent> is the directory on that node holding the mirrored folders. It
# defaults to ROOT on this machine and to ROOT on the server.
#
# "PATH = ..." is the only way to write a folder: a bare "PATH /srv/maps" would
# silently become a setting.
add_target() {
    local name=$1 dest=$2 parent=$3 line_no=$4 idx existing

    [[ $name =~ ^[A-Za-z0-9][A-Za-z0-9._-]*$ ]] ||
        cfg_die "sync.conf:$line_no: target name must match [A-Za-z0-9._-]: $name"
    for existing in ${T_NAME[@]+"${T_NAME[@]}"}; do
        [[ $existing == "$name" ]] && cfg_die "sync.conf:$line_no: duplicate target name: $name"
    done

    idx=${#T_NAME[@]}
    T_NAME[idx]=$name

    if [[ $dest == ssh://* ]]; then
        T_KIND[idx]=ssh
        local rest=${dest#ssh://}
        rest=${rest%/}
        [[ $rest =~ ^([^@/:]+@)?([A-Za-z0-9._-]+)(:([0-9]+))?$ ]] ||
            cfg_die "sync.conf:$line_no: SSH destination must look like ssh://user@host or ssh://user@host:port: $dest"
        T_USER[idx]=${BASH_REMATCH[1]%?}
        T_HOST[idx]=${BASH_REMATCH[2]}
        T_PORT[idx]=${BASH_REMATCH[4]:-}
        T_PARENT[idx]=${parent:-$ROOT}
    elif [[ $dest == /* ]]; then
        T_KIND[idx]=local
        T_USER[idx]=""
        T_HOST[idx]=""
        T_PORT[idx]=""
        T_PARENT[idx]=$dest
        [[ -z $parent ]] ||
            cfg_die "sync.conf:$line_no: a local destination already is the parent folder; drop the third value: $parent"
    else
        cfg_die "sync.conf:$line_no: destination must be an absolute path or ssh://user@host[:port]: $dest"
    fi

    valid_abs_dir "${T_PARENT[idx]}" ||
        cfg_die "sync.conf:$line_no: parent folder must be absolute, without quotes or '..': ${T_PARENT[idx]}"
}

validate_config() {
    valid_abs_dir "$ROOT" || cfg_die "ROOT must be an absolute path without '..' or quotes: $ROOT"

    case $MODE in
        push|two-way) ;;
        *) cfg_die "MODE must be push or two-way: $MODE" ;;
    esac
    case $CONFLICT in
        newer|source|target) ;;
        *) cfg_die "CONFLICT must be newer, source or target: $CONFLICT" ;;
    esac
    [[ $MODE != two-way || $CONFLICT != source ]] ||
        cfg_die "MODE=two-way with CONFLICT=source would overwrite every newer remote file; use CONFLICT=newer"

    local name value
    for name in DELETE PRUNE_DIRS CHECKSUM; do
        value=${!name}
        [[ $value == 0 || $value == 1 ]] || cfg_die "$name must be 0 or 1: $value"
    done
    is_positive_int "$INTERVAL" || cfg_die "INTERVAL must be a number of seconds: $INTERVAL"
    [[ $VERBOSE == 0 || $VERBOSE == 1 ]] || cfg_die "VERBOSE must be 0 or 1: $VERBOSE"
    MAX_LOG_BYTES=$(parse_size "$MAX_LOG_SIZE") || cfg_die "MAX_LOG_SIZE must be a size such as 5M: $MAX_LOG_SIZE"

    if [[ -n $LOG_FILE ]]; then
        valid_abs_dir "$LOG_FILE" || cfg_die "LOG_FILE must be an absolute path or empty: $LOG_FILE"
    fi
    if [[ -n $LOCK_FILE ]]; then
        valid_abs_dir "$LOCK_FILE" || cfg_die "LOCK_FILE must be an absolute path or empty: $LOCK_FILE"
    fi

    (( ${#PATH_ITEMS[@]} )) || cfg_die "No PATH lines: list at least one folder to synchronize"
    (( ${#T_NAME[@]} )) || cfg_die "No TARGET lines: add at least one server or mirror folder"

    local folder abs
    local -A seen=()
    for folder in "${PATH_ITEMS[@]}"; do
        [[ -z ${seen[$folder]:-} ]] || cfg_die "PATH is listed twice: $folder"
        seen[$folder]=1
        abs=$(resolve_folder "$folder")
        if [[ -n $LOG_FILE && $LOG_FILE == "$abs"/* ]]; then
            cfg_die "LOG_FILE is inside the synchronized folder $folder; it would sync against itself"
        fi
    done

    local idx=0
    for name in "${T_NAME[@]}"; do
        if [[ ${T_KIND[idx]} == local ]]; then
            local dest=${T_PARENT[idx]}
            for folder in "${PATH_ITEMS[@]}"; do
                [[ $(resolve_folder "$folder") != "$dest/$folder" ]] ||
                    cfg_die "Target '$name' mirrors $folder onto itself"
            done
        fi
        idx=$((idx + 1))
    done
}

# Absolute path of a PATH item: absolute entries are used as they are.
resolve_folder() {
    local folder=$1
    if [[ $folder == /* ]]; then
        printf '%s' "${folder%/}"
    else
        printf '%s/%s' "${ROOT%/}" "${folder%/}"
    fi
}

target_label() {
    local idx=$1
    case ${T_KIND[idx]} in
        ssh)
            printf 'ssh://%s%s%s' "${T_USER[idx]:+${T_USER[idx]}@}" "${T_HOST[idx]}" \
                "${T_PORT[idx]:+:${T_PORT[idx]}}"
            ;;
        *) printf '%s' "${T_PARENT[idx]}" ;;
    esac
}

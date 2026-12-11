#!/usr/bin/env bash
# sync.conf parsing and validation.
# Sourced by file-sync after lib/common.sh; never executed.
#
# The file is data, never sourced: a malformed line can not run a command.
# Directives:
#   SETTING = value                (see sync.conf.example)
#   PATH <folder>                  a folder to synchronize, relative to ROOT
#   TARGET <name> <destination> [<parent>]
#   EXCLUDE <pattern>              file name or glob, e.g. *.log or cache/*
#   INCLUDE <pattern>              only paths matching one of these (allow-list)
#   SSH_OPTION <option>            added to every ssh call

# ── defaults (sync.conf replaces them) ───────────────────────────────────────
# shellcheck disable=SC2034 # these values are read by the other sourced modules
# ROOT is the parent of every synchronized folder. It defaults to the data dir,
# never to this checkout: the checkout is code, synchronized data is not.
ROOT=$(data_dir)
MODE=push                  # push: the master wins | two-way: newest file wins
DELETE=1                   # 1 = propagate deletions from the master
PRUNE_DIRS=1               # 1 = remove target folders that became empty
CHECKSUM=0                 # 1 = sha256 when size matches but mtime differs
INTERVAL=60                # seconds between passes
LOG_FILE=                  # empty = stderr only (the journal keeps it)
MAX_LOG_SIZE=5M
MAX_LOG_BYTES=5242880
VERBOSE=0
DRY_RUN=0
LOCK_FILE=""                # empty = the system temporary directory
RETRIES=3                  # attempts per folder in one pass (network hiccups)
RETRY_DELAY=15             # seconds between those attempts
RUN_ERRORS=0
CHANGED=0
declare -a EXCLUDES=(.DS_Store '*.swp' '*.tmp' '*~' Thumbs.db)
# Empty = every file of PATH. With one or more INCLUDE lines only the matching
# files are synchronized, which is how a single file of a folder travels.
declare -a INCLUDES=()
# ConnectTimeout=30 rather than OpenSSH's 10: a server on another continent can
# need more than ten seconds just to complete the handshake. ServerAliveCountMax
# keeps a slow but healthy session from being dropped mid-transfer.
declare -a SSH_OPTIONS=(-o BatchMode=yes -o ConnectTimeout=30
    -o ServerAliveInterval=30 -o ServerAliveCountMax=6 -o TCPKeepAlive=yes)
declare -a PATH_ITEMS=()
declare -a T_NAME=() T_KIND=() T_HOST=() T_PORT=() T_USER=() T_PARENT=()
# Per-target overrides: a distant server needs more patience than a neighbour.
# Empty = the global RETRIES / RETRY_DELAY / SSH_OPTIONS.
declare -a T_RETRIES=() T_RETRY_DELAY=() T_TIMEOUT=()

# An INCLUDE glob: relative to ROOT (and to PATH), no "..", no absolute path.
valid_include() {
    local value=$1
    [[ -n $value ]] || return 1
    [[ $value != /* && $value != *..* ]] || return 1
    [[ $value != *$'\n'* && $value != *$'\t'* ]] || return 1
    return 0
}

# A folder to synchronize: relative to ROOT, no "..", no trailing slash.
valid_folder() {
    local value=$1
    [[ -n $value && $value != "." && $value != "/" ]] || return 1
    [[ $value != /* && $value != *".."* && $value != */ ]] || return 1
    [[ $value != -* && $value != - ]] || return 1
    [[ $value != *$'\n'* && $value != *$'\t'* ]] || return 1
    return 0
}

# An absolute folder without a ".." component and without quotes.
valid_abs_dir() {
    local value=$1 part
    [[ $value == /* ]] || return 1
    [[ $value != *'"'* && $value != *$'\n'* && $value != *$'\t'* ]] || return 1
    local -a parts=()
    IFS=/ read -r -a parts <<<"$value"
    for part in ${parts[@]+"${parts[@]}"}; do
        [[ $part != ".." ]] || return 1
    done
    return 0
}

# A missing configuration must say where it looked and how to fix it: an
# installation that keeps its data in /root/web-tools (or anywhere else) only
# needs one flag, not a guess about which path the tool chose.
missing_config_message() {
    local candidate existing wanted="${SYNC_CONFIG:-$(sync_conf_path)}"
    printf 'Configuration not found: %s\n' "$wanted"
    printf 'Looked in:\n'
    while IFS= read -r candidate; do
        printf '  %s%s\n' "$candidate" "$([[ $candidate == "$wanted" ]] && printf '  <- used')"
    done < <(config_candidates)
    if existing=$(find_existing_config); then
        printf 'A configuration exists there: %s\n' "$existing"
        printf 'Use it:  ./file-sync --config %s doctor\n' "$existing"
        printf 'Or make it permanent for the service:  sudo ./install.sh   (it keeps an existing file)\n'
        return 0
    fi
    printf 'Create it, then edit the folders and the servers:\n'
    printf '  sudo ./tools.sh prepare                                  (writes it next to .env)\n'
    printf '  sudo ./install.sh                                        (or let the installer do it)\n'
    printf 'Template: %s\n' "${SYNC_EXAMPLE:-${SELF_DIR:-.}/sync.conf.example}"
    printf 'If the file is somewhere else, point at it directly:  ./file-sync --config /path/to/sync.conf doctor\n'
}

load_config() {
    if [[ ! -f $SYNC_CONFIG ]]; then
        missing_config_message >&2
        exit 2
    fi
    # The configuration is 0600 for the service user; another user gets a message
    # instead of a raw shell error.
    if [[ ! -r $SYNC_CONFIG ]]; then
        cfg_die "Cannot read $SYNC_CONFIG — it belongs to the service user (mode 0600). Run this command with sudo."
    fi

    local line line_no=0 value directive rest
    local -a words=()
    while IFS= read -r line || [[ -n $line ]]; do
        line_no=$((line_no + 1))
        line=$(strip_ws "$line")
        [[ -z $line || $line == \#* ]] && continue
        directive=$(line_directive "$line")
        rest=$(directive_rest "${line#"$directive"}")

        case $directive in
            PATH)
                read_words_into words "$rest"
                (( ${#words[@]} == 1 )) || cfg_die "sync.conf:$line_no: PATH <folder> (one folder per line)"
                valid_folder "${words[0]}" ||
                    cfg_die "sync.conf:$line_no: PATH must be relative to ROOT, without '..' and without a trailing slash: ${words[0]}"
                PATH_ITEMS+=("${words[0]}")
                continue
                ;;
            TARGET)
                read_words_into words "$rest"
                (( ${#words[@]} >= 2 )) || cfg_die "sync.conf:$line_no: TARGET <name> <destination> [<parent>] [OPTION=value …]"
                (( ${#words[@]} <= 6 )) || cfg_die "sync.conf:$line_no: TARGET takes at most six values"
                # The parent is the third value only when it is a path, so a target
                # without a parent can still be tuned: TARGET = eu ssh://… TIMEOUT=120
                local tparent="" tindex=2
                if (( ${#words[@]} > 2 )) && [[ ${words[2]} != *=* ]]; then
                    tparent=${words[2]}
                    tindex=3
                fi
                add_target "${words[0]}" "${words[1]}" "$tparent" "$line_no" \
                    "${words[@]:tindex}"
                continue
                ;;
            EXCLUDE)
                read_words_into words "$rest"
                (( ${#words[@]} == 1 )) || cfg_die "sync.conf:$line_no: EXCLUDE <pattern> (one pattern per line)"
                EXCLUDES+=("${words[0]}")
                continue
                ;;
            INCLUDE)
                read_words_into words "$rest"
                (( ${#words[@]} == 1 )) || cfg_die "sync.conf:$line_no: INCLUDE <pattern> (one pattern per line)"
                valid_include "${words[0]}" ||
                    cfg_die "sync.conf:$line_no: INCLUDE must be a relative glob without '..': ${words[0]}"
                INCLUDES+=("${words[0]}")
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
            ROOT)
                if [[ $value == "@DATA@" ]]; then
                    ROOT=$(data_dir)
                else
                    ROOT=$value
                fi
                ;;
            MODE)         MODE=$value ;;
            DELETE)       DELETE=$value ;;
            PRUNE_DIRS)   PRUNE_DIRS=$value ;;
            CHECKSUM)     CHECKSUM=$value ;;
            INTERVAL)     INTERVAL=$value ;;
            KEY_FILE)     FILE_SYNC_KEY=$value ;;
            LOG_FILE)     LOG_FILE=$value ;;
            MAX_LOG_SIZE) MAX_LOG_SIZE=$value ;;
            VERBOSE)      VERBOSE=$value ;;
            LOCK_FILE)    LOCK_FILE=$value ;;
            RETRIES)      RETRIES=$value ;;
            RETRY_DELAY)  RETRY_DELAY=$value ;;
            *) cfg_die "sync.conf:$line_no: unknown setting: $directive (see sync.conf.example)" ;;
        esac
    done <"$SYNC_CONFIG"
}

# TARGET <name> <destination> [<parent>]
#   destination ssh://[user@]host[:port]  → a remote server over SSH
#   destination /absolute/path            → another folder on this machine
# <parent> is the folder on that node that holds the mirrored folders. It
# defaults to ROOT on this machine and to ROOT on every server.
add_target() {
    local name=$1 dest=$2 parent=$3 line_no=$4
    shift 4
    local idx existing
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

    # Per-target tuning after the parent: RETRIES=… RETRY_DELAY=… TIMEOUT=…
    local option key value
    for option in "$@"; do
        [[ -n $option ]] || continue
        key=${option%%=*}
        value=${option#*=}
        case $key in
            RETRIES) is_int "$value" && (( value > 0 )) ||
                cfg_die "sync.conf:$line_no: RETRIES must be a positive number: $option" ;;
            RETRY_DELAY) is_int "$value" && (( value >= 0 )) ||
                cfg_die "sync.conf:$line_no: RETRY_DELAY must be seconds: $option" ;;
            TIMEOUT) is_int "$value" && (( value > 0 )) ||
                cfg_die "sync.conf:$line_no: TIMEOUT must be seconds: $option" ;;
            *) cfg_die "sync.conf:$line_no: unknown target option: $option (RETRIES=, RETRY_DELAY=, TIMEOUT=)" ;;
        esac
        case $key in
            RETRIES) T_RETRIES[idx]=$value ;;
            RETRY_DELAY) T_RETRY_DELAY[idx]=$value ;;
            TIMEOUT) T_TIMEOUT[idx]=$value ;;
        esac
    done

    valid_abs_dir "${T_PARENT[idx]}" ||
        cfg_die "sync.conf:$line_no: parent folder must be absolute, without quotes or '..': ${T_PARENT[idx]}"
}

validate_config() {
    valid_abs_dir "$ROOT" || cfg_die "ROOT must be an absolute path without '..' or quotes: $ROOT"

    case $MODE in
        push|two-way) ;;
        *) cfg_die "MODE must be push or two-way: $MODE" ;;
    esac
    local name value
    for name in DELETE PRUNE_DIRS CHECKSUM VERBOSE; do
        value=${!name}
        [[ $value == 0 || $value == 1 ]] || cfg_die "$name must be 0 or 1: $value"
    done
    is_int "$INTERVAL" || cfg_die "INTERVAL must be a number of seconds: $INTERVAL"
    is_int "$RETRIES" || cfg_die "RETRIES must be a number: $RETRIES"
    is_int "$RETRY_DELAY" || cfg_die "RETRY_DELAY must be a number of seconds: $RETRY_DELAY"
    MAX_LOG_BYTES=$(parse_size "$MAX_LOG_SIZE") || cfg_die "MAX_LOG_SIZE must be a size such as 5M: $MAX_LOG_SIZE"
    [[ -z $LOG_FILE || $LOG_FILE == /* ]] || cfg_die "LOG_FILE must be an absolute path or empty: $LOG_FILE"
    [[ -z $LOCK_FILE || $LOCK_FILE == /* ]] || cfg_die "LOCK_FILE must be an absolute path or empty: $LOCK_FILE"
    [[ -z $LOG_FILE ]] || valid_abs_dir "$LOG_FILE" || cfg_die "LOG_FILE must be absolute and without '..': $LOG_FILE"

    (( ${#PATH_ITEMS[@]} )) || cfg_die "No PATH lines: list at least one folder to synchronize"
    (( ${#T_NAME[@]} )) || cfg_die "No TARGET lines: add at least one server or mirror folder"

    local folder abs seen_folder
    local -A seen=()
    for folder in "${PATH_ITEMS[@]}"; do
        [[ -z ${seen[$folder]:-} ]] || cfg_die "PATH is listed twice: $folder"
        seen[$folder]=1
        abs=$(resolve_folder "$folder")
        if [[ -n $LOG_FILE && ( $LOG_FILE == "$abs"/* || $LOG_FILE == "$abs" ) ]]; then
            cfg_die "LOG_FILE is inside the synchronized folder $folder; it would sync against itself"
        fi
    done

    local idx
    for idx in "${!T_NAME[@]}"; do
        if [[ ${T_KIND[idx]} == local ]]; then
            for folder in "${PATH_ITEMS[@]}"; do
                [[ $(resolve_folder "$folder") != "${T_PARENT[idx]}/$folder" ]] ||
                    cfg_die "Target '${T_NAME[idx]}' mirrors $folder onto itself"
            done
        fi
    done
}

resolve_folder() { printf '%s/%s' "${ROOT%/}" "${1%/}"; }

target_label() {
    local idx=$1
    case ${T_KIND[idx]} in
        ssh) printf 'ssh://%s%s%s' "${T_USER[idx]:+${T_USER[idx]}@}" "${T_HOST[idx]}" \
                "${T_PORT[idx]:+:${T_PORT[idx]}}" ;;
        *) printf '%s' "${T_PARENT[idx]}" ;;
    esac
}

# The full folder path on a target node.
target_folder() { printf '%s/%s' "${1%/}" "$2"; }

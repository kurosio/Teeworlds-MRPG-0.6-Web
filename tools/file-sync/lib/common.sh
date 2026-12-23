#!/usr/bin/env bash
# Logging, the config reader, the process lock and the retry state.
# Sourced by file-sync, install.sh and setup-server.sh; never executed.

# ── where the configuration and the data live ───────────────────────────────
# The utility folder is CODE: it is a Git checkout, and 'tools.sh update' refuses
# to run when the checkout has untracked files. Nothing is ever written there.
# The configuration lives with the rest of the stack's persistent data, exactly
# like .env and tools/discord/bridge.cfg:
#
#   <data dir>/tools/file-sync/sync.conf
#
# The data dir is the one tools.sh uses, in the same order:
#   1. TOOLS_DATA_DIR from the environment (tools.sh exports it, and the systemd
#      unit bakes it in),
#   2. the data dir this copy of the tool lives in, when it runs from
#      <data dir>/tools/file-sync: the copy that 'tools.sh prepare/update' makes,
#      which must read the data of THAT folder and not the default,
#   3. the tools.dataDir value saved in the code checkout by tools.sh
#      (/root/web-tools on older installs, /var/lib/... on new ones),
#   4. /var/lib/teeworlds-mrpg-0.6-web.
# SYNC_CONFIG overrides the file and --config overrides both.
DEFAULT_DATA_DIR=/var/lib/teeworlds-mrpg-0.6-web

data_dir() {
    local dir=${TOOLS_DATA_DIR:-}
    if [[ -z $dir || $dir == "." ]]; then
        dir=$(self_data_dir)
    fi
    if [[ -z $dir ]]; then
        dir=$(checkout_data_dir)
    fi
    if [[ -z $dir ]]; then
        dir=$DEFAULT_DATA_DIR
    fi
    # The data dir may be a Git checkout itself: a legacy install keeps its data
    # in /root/web-tools, which is an old clone of this repository and is never
    # pulled again. Only the checkout that 'tools.sh update' fast-forwards is off
    # limits, because data there makes the worktree dirty and stops the update.
    local code=${TOOLS_CODE_DIR:-${WEB_TOOLS_DIR:-}}
    if [[ -n $code && $dir == "${code%/}" ]]; then
        # Say it once, from the main shell: data_dir also runs inside $(...) and
        # a warning repeated by every subshell would only be noise.
        if (( BASH_SUBSHELL == 0 )) && [[ ${_DATA_DIR_WARNED:-0} == 0 ]]; then
            warn "The data dir is the checkout this tool updates ($dir); using $DEFAULT_DATA_DIR instead."
            warn "Run ./tools.sh from outside the checkout (it keeps code in /opt and data here)."
            _DATA_DIR_WARNED=1
        fi
        dir=$DEFAULT_DATA_DIR
    fi
    printf '%s' "${dir%/}"
}

# <data dir>/tools/file-sync is the standard place of this utility, so a copy that
# runs there belongs to that data dir — that is how a legacy /root/web-tools
# install keeps reading its own sync.conf. The marker is the configuration: a
# plain source checkout of this repository has none, so running the tests in it
# still resolves to the default data dir.
self_data_dir() {
    local self=${SELF_DIR:-}
    [[ $self == */tools/file-sync ]] || return 0
    local dir=${self%/tools/file-sync}
    [[ -n $dir && $dir != "/" ]] || return 0
    [[ -f $dir/tools/file-sync/sync.conf ]] || return 0
    printf '%s' "$dir"
}

# The persistent data path tools.sh stored in the code checkout, if any.
checkout_data_dir() {
    # tools.sh exports both; the tool itself sits in <checkout>/tools/file-sync.
    local root=${TOOLS_CODE_DIR:-${WEB_TOOLS_DIR:-}}
    [[ -n $root ]] || root="${SELF_DIR%/tools/file-sync}"
    [[ -f $root/.git/config ]] || return 0
    command -v git >/dev/null 2>&1 || return 0
    git -C "$root" config --local --get tools.dataDir 2>/dev/null || true
}

sync_conf_path() { printf '%s/tools/file-sync/sync.conf' "$(data_dir)"; }

# Every place a configuration can legitimately be, most likely first. The tool
# never guesses silently: when the default file is missing it names these, so a
# legacy install is one --config (or one SYNC_CONFIG) away instead of a dead end.
config_candidates() {
    local -a dirs=()
    local dir
    # Most likely first: the selected data dir, then the well-known installs.
    for dir in "${TOOLS_DATA_DIR:-}" "$(self_data_dir)" "$DEFAULT_DATA_DIR" /root/web-tools \
        /var/lib/teeworlds-mrpg-0.6-web "$(checkout_data_dir)"; do
        [[ -n $dir && $dir != "." ]] || continue
        dir=${dir%/}
        [[ " ${dirs[*]:-} " == *" $dir "* ]] && continue
        [[ -n ${TOOLS_CODE_DIR:-} && $dir == "${TOOLS_CODE_DIR%/}" ]] && continue
        dirs+=("$dir")
    done
    for dir in "${dirs[@]}"; do
        printf '%s/tools/file-sync/sync.conf\n' "$dir"
    done
}

# The first candidate that exists, so 'file-sync config' can point at it.
find_existing_config() {
    local candidate
    while IFS= read -r candidate; do
        [[ -f $candidate ]] && { printf '%s' "$candidate"; return 0; }
    done < <(config_candidates)
    return 1
}

# Where the configuration actually is: the explicit path, or the data dir.
resolve_sync_config() {
    printf '%s' "${SYNC_CONFIG:-$(sync_conf_path)}"
}

# Is this path inside a Git checkout? Synchronized data must never live in one:
# 'tools.sh update' refuses to pull into a worktree with untracked files, and the
# checkout itself would be mirrored to the servers.
path_in_git_checkout() {
    local path=$1 top
    [[ -d $path ]] || path=${path%/*}
    command -v git >/dev/null 2>&1 || return 1
    top=$(git -C "$path" rev-parse --show-toplevel 2>/dev/null) || return 1
    [[ -n $top ]]
}

# install.sh and doctor: a configuration or data folder inside a checkout is a
# mistake that silently breaks 'tools.sh update', so say it clearly.
warn_if_in_checkout() {
    local label=$1 path=$2 top
    [[ -e $path || -n $path ]] || return 0
    command -v git >/dev/null 2>&1 || return 0
    top=$(git -C "${path%/*}" rev-parse --show-toplevel 2>/dev/null) || return 0
    warn "$label is inside the Git checkout ($top): $path"
    warn "That makes the checkout dirty, so 'tools.sh update' will refuse to run."
    warn "Move it to the data dir: $(data_dir)/..."
    return 1
}

# ── logging ──────────────────────────────────────────────────────────────────
now_ts() { date '+%F %T'; }

rotate_log() {
    local size
    [[ -n ${LOG_FILE:-} && -f ${LOG_FILE:-} ]] || return 0
    size=$(stat -c %s "$LOG_FILE" 2>/dev/null || printf 0)
    (( size >= MAX_LOG_BYTES )) || return 0
    mv -f -- "$LOG_FILE" "$LOG_FILE.1" 2>/dev/null || true
}

write_log() {
    local level=$1
    shift
    printf '[%s] %-5s %s\n' "$(now_ts)" "$level" "$*" >&2
    [[ -n ${LOG_FILE:-} && -w $LOG_FILE ]] || return 0
    rotate_log
    printf '[%s] %-5s %s\n' "$(now_ts)" "$level" "$*" >>"$LOG_FILE" 2>/dev/null || true
}

# Create the log and lock files once, before the first line is written. A log
# path the user cannot write to never breaks a pass: the journal still has it.
log_init() {
    if [[ -n ${LOG_FILE:-} ]]; then
        mkdir -p -- "${LOG_FILE%/*}" 2>/dev/null || true
        : >>"$LOG_FILE" 2>/dev/null || true
    fi
    [[ -z ${LOCK_FILE:-} ]] || mkdir -p -- "${LOCK_FILE%/*}" 2>/dev/null || true
}

log()  { write_log INFO "$*"; }
warn() { write_log WARN "$*"; }
err()  { write_log ERROR "$*"; }

die() { printf '[%s] ERROR %s\n' "$(now_ts)" "$*" >&2; exit 1; }
# A configuration error exits 2, so a bad sync.conf is never mistaken for a
# transfer failure.
cfg_die() { printf '[%s] ERROR %s\n' "$(now_ts)" "$*" >&2; exit 2; }

# ── small helpers ────────────────────────────────────────────────────────────
# "5M" → 5242880
parse_size() {
    local value=$1 number suffix
    [[ $value =~ ^([0-9]+)([KkMmGg]?)$ ]] || return 1
    number=${BASH_REMATCH[1]}
    suffix=${BASH_REMATCH[2]}
    case ${suffix^^} in
        K) number=$((number * 1024)) ;;
        M) number=$((number * 1024 * 1024)) ;;
        G) number=$((number * 1024 * 1024 * 1024)) ;;
    esac
    printf '%s' "$number"
}

human_size() {
    local bytes=${1:-0}
    if (( bytes >= 1073741824 )); then
        awk -v b="$bytes" 'BEGIN { printf "%.1f GiB", b / 1073741824 }'
    elif (( bytes >= 1048576 )); then
        awk -v b="$bytes" 'BEGIN { printf "%.1f MiB", b / 1048576 }'
    elif (( bytes >= 1024 )); then
        awk -v b="$bytes" 'BEGIN { printf "%.1f KiB", b / 1024 }'
    else
        printf '%s B' "$bytes"
    fi
}

is_int() { [[ $1 =~ ^[0-9]+$ ]]; }

# ── sync.conf reader (the file is data, never sourced) ───────────────────────
strip_ws() {
    local value=$1
    value=${value%$'\r'}
    value="${value#"${value%%[![:space:]]*}"}"
    value="${value%"${value##*[![:space:]]}"}"
    printf '%s' "$value"
}

# "PATH = maps" and "PATH maps" both work: drop the optional "=".
directive_rest() {
    local rest
    rest=$(strip_ws "$1")
    if [[ $rest == =* ]]; then
        rest=$(strip_ws "${rest#=}")
    fi
    printf '%s' "$rest"
}

unquote() {
    local value=$1
    if [[ ${#value} -ge 2 && ${value:0:1} == '"' && ${value: -1} == '"' ]]; then
        value=${value:1:${#value}-2}
    elif [[ ${#value} -ge 2 && ${value:0:1} == "'" && ${value: -1} == "'" ]]; then
        value=${value:1:${#value}-2}
    fi
    printf '%s' "$value"
}

# ── SSH ──────────────────────────────────────────────────────────────────────
# One key, one place: the tool creates it (install.sh, setup-server.sh) and every
# SSH call uses it, so a server prepared by setup-server.sh always passes doctor.
# A machine that wants its own key sets FILE_SYNC_KEY or KEY_FILE, or ignores
# this one with an explicit "-o IdentitiesOnly=no" in SSH_OPTIONS.
ssh_key_file() {
    if [[ -n ${FILE_SYNC_KEY:-} ]]; then
        printf '%s' "${FILE_SYNC_KEY/#\~/$HOME}"
        return 0
    fi
    local default="$HOME/.ssh/file-sync"
    [[ -f $default || -f $default.pub ]] || return 1
    printf '%s' "$default"
}

# The -i option for the calls of lib/transport.sh, or nothing.
ssh_identity_args() {
    local key
    key=$(ssh_key_file) || return 0
    printf '%s\n' -i "$key"
}

# Quote a value for the remote POSIX shell. It lives here because every script
# that talks to a server needs it: setup-server.sh and check-server.sh source
# only this module (transport.sh adds the file-transfer parts on top).
shq() { printf "'%s'" "${1//\'/\'\\\'\'}"; }

# Split arguments into NUL-separated words; quotes keep spaces together.
split_words() {
    local rest=$1 word
    local -a words=()
    while [[ -n ${rest//[[:space:]]/} ]]; do
        rest="${rest#"${rest%%[![:space:]]*}"}"
        case $rest in
            \"*)
                rest=${rest#\"}
                word=${rest%%\"*}
                rest=${rest#*\"}
                ;;
            \'*)
                rest=${rest#\'}
                word=${rest%%\'*}
                rest=${rest#*\'}
                ;;
            *)
                word=${rest%%[[:space:]]*}
                rest=${rest#"$word"}
                ;;
        esac
        words+=("$word")
    done
    (( ${#words[@]} )) && printf '%s\0' "${words[@]}"
    return 0
}

read_words_into() {
    # shellcheck disable=SC2034 # the caller reads the resulting array
    local -n out=$1
    out=()
    # shellcheck disable=SC2034 # mapfile fills the nameref target
    mapfile -d '' -t out < <(split_words "$2")
    return 0
}

# "PATH = x" → PATH, "PATH=x" → PATH
line_directive() {
    local line=$1
    printf '%s' "${line%%[[:space:]=]*}"
}

# conf_value <file> <KEY> → the last value of a "KEY = value" line.
conf_value() {
    local file=$1 want=$2 line directive result=""
    [[ -f $file ]] || { printf ''; return 0; }
    while IFS= read -r line || [[ -n $line ]]; do
        line=$(strip_ws "$line")
        [[ -z $line || $line == \#* ]] && continue
        directive=$(line_directive "$line")
        [[ $directive == "$want" ]] || continue
        result=$(unquote "$(directive_rest "${line#"$directive"}")")
    done <"$file"
    printf '%s' "$result"
}

# conf_entries <file> <DIRECTIVE> → one line per entry, fields split by TAB.
conf_entries() {
    local file=$1 want=$2 line directive rest
    local -a words=()
    [[ -f $file ]] || return 0
    while IFS= read -r line || [[ -n $line ]]; do
        line=$(strip_ws "$line")
        [[ -z $line || $line == \#* ]] && continue
        directive=$(line_directive "$line")
        [[ $directive == "$want" ]] || continue
        rest=$(directive_rest "${line#"$directive"}")
        read_words_into words "$rest"
        (( ${#words[@]} )) || continue
        local IFS=$'\t'
        printf '%s\n' "${words[*]}"
    done <"$file"
}

# ── one pass per configuration at a time ─────────────────────────────────────
# The service skips a tick while the previous pass runs; a manual "once" waits.
acquire_lock() {
    local wait=${1:-0} tag=default
    if [[ -n ${SYNC_CONFIG:-} ]]; then
        tag=$(printf '%s' "$SYNC_CONFIG" | cksum | tr ' ' '-')
    fi
    local lock=${LOCK_FILE:-${XDG_RUNTIME_DIR:-/tmp}/file-sync.$(id -u).$tag.lock}
    mkdir -p -- "${lock%/*}" 2>/dev/null || true
    exec 9>"$lock" || die "Cannot open the lock file: $lock"
    if (( wait > 0 )); then
        flock -w "$wait" 9 && return 0
        warn "Another pass is still running after ${wait}s; nothing was done."
        exit 1
    fi
    flock -n 9 && return 0
    log "The previous pass is still running; skipped this round."
    exit 0
}

# ── retry state ──────────────────────────────────────────────────────────────
# A folder that failed (server offline, disk full) is remembered together with
# its failure count. The next attempts back off (30s, 60s, … max 10 min) instead
# of hammering a broken server, and the folder is retried first once it is due.
# The state lives in $ROOT/.file-sync, which is never synchronized.
state_dir() {
    local dir="${ROOT%/}/.file-sync"
    if mkdir -p -- "$dir" 2>/dev/null && [[ -w $dir ]]; then
        printf '%s' "$dir"
        return 0
    fi
    dir="${TMPDIR:-/tmp}/file-sync-state.$(id -u).$(printf '%s' "$ROOT" | cksum | tr ' ' '-')"
    mkdir -p -- "$dir" 2>/dev/null && printf '%s' "$dir"
}

state_file() { printf '%s/pending' "$(state_dir)"; }

# "failures<TAB>next_epoch" of a folder, empty when it is not queued.
state_get() {
    local target=$1 folder=$2 line
    local file
    file=$(state_file) || return 0
    [[ -f $file ]] || return 0
    while IFS= read -r line; do
        [[ ${line%%$'\t'*} == "$target" ]] || continue
        local rest=${line#*$'\t'}
        [[ ${rest%%$'\t'*} == "$folder" ]] || continue
        printf '%s' "${rest#*$'\t'}"
        return 0
    done <"$file"
    return 0
}

# The optional fifth value is the human reason shown by "status".
state_set() {
    local target=$1 folder=$2 failures=$3 next=$4 note=${5:-} file tmp line
    # One line per entry: the note is free text from ssh.
    note=${note//$'\t'/ }
    note=${note//$'\n'/ }
    file=$(state_file) || return 1
    [[ -n $file ]] || return 1
    tmp="$file.new"
    : >"$tmp" || return 1
    if [[ -f $file ]]; then
        while IFS= read -r line; do
            [[ ${line%%$'\t'*} == "$target" ]] || { printf '%s\n' "$line" >>"$tmp"; continue; }
            local rest=${line#*$'\t'}
            [[ ${rest%%$'\t'*} == "$folder" ]] || { printf '%s\n' "$line" >>"$tmp"; continue; }
        done <"$file"
    fi
    printf '%s\t%s\t%s\t%s\t%s\n' "$target" "$folder" "$failures" "$next" "$note" >>"$tmp"
    mv -f -- "$tmp" "$file" || return 1
}

state_clear() {
    local target=$1 folder=$2 file tmp line
    file=$(state_file) || return 0
    [[ -f $file ]] || return 0
    tmp="$file.new"
    : >"$tmp" || return 0
    while IFS= read -r line; do
        [[ ${line%%$'\t'*} == "$target" ]] || { printf '%s\n' "$line" >>"$tmp"; continue; }
        local rest=${line#*$'\t'}
        [[ ${rest%%$'\t'*} == "$folder" ]] || { printf '%s\n' "$line" >>"$tmp"; continue; }
    done <"$file"
    mv -f -- "$tmp" "$file" || true
}

# Every queued folder as "target<TAB>folder<TAB>failures<TAB>next_epoch".
state_list() {
    local file
    file=$(state_file) || return 0
    [[ -f $file ]] || return 0
    grep -v '^[[:space:]]*$' "$file" 2>/dev/null || true
}

#!/usr/bin/env bash
# Read-only check of a remote server: can file-sync write there?
# Nothing is changed, so it is safe to run at any time.
#
#   ./check-server.sh --from-config          every SSH target of sync.conf
#   ./check-server.sh game-eu                one target of sync.conf
#   ./check-server.sh root@host:2222         a server that is not in sync.conf
set -Eeuo pipefail
export LC_ALL=C

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SYNC_CONFIG=${SYNC_CONFIG:-$SELF_DIR/sync.conf}
KEY_FILE=${KEY_FILE:-$HOME/.ssh/file-sync}

# shellcheck source=lib/common.sh
source "$SELF_DIR/lib/common.sh"

log()  { printf '[ INFO] %s\n' "$*"; }
ok()   { printf '[ OK ] %s\n' "$*"; }
bad()  { printf '[FAIL] %s\n' "$*"; FAILURES=$((FAILURES + 1)); }
die()  { printf '[ERROR] %s\n' "$*" >&2; exit 1; }
FAILURES=0

usage() {
    cat <<EOF
Read-only check of a remote server: can file-sync write there?
Nothing is changed, so it is safe to run at any time.

Usage: $(basename "$0") --from-config | <target> | user@host[:port]
  ./check-server.sh --from-config          every SSH target of sync.conf
  ./check-server.sh game-eu                one target of sync.conf
  ./check-server.sh root@host:2222         a server that is not in sync.conf
EOF
}

config_root() {
    local root
    root=$(conf_value "$SYNC_CONFIG" ROOT)
    printf '%s' "${root:-/opt/teeworlds-sync}"
}

config_ssh_targets() {
    [[ -f $SYNC_CONFIG ]] || die "Configuration not found: $SYNC_CONFIG"
    local root name destination parent
    root=$(config_root)
    while IFS=$'\t' read -r name destination parent; do
        [[ -n $name && -n $destination ]] || continue
        [[ $destination == ssh://* ]] || continue
        printf '%s\t%s\t%s\n' "$name" "$destination" "${parent:-$root}"
    done < <(conf_entries "$SYNC_CONFIG" TARGET)
}

parse_destination() {
    local dest=${1#ssh://}
    dest=${dest%/}
    local user="" port=""
    if [[ $dest == *@* ]]; then
        user=${dest%%@*}
        dest=${dest#*@}
    fi
    if [[ $dest =~ ^(.+):([0-9]+)$ ]]; then
        dest=${BASH_REMATCH[1]}
        port=${BASH_REMATCH[2]}
    fi
    [[ -n $dest ]] || die "Cannot read the destination: $1"
    printf '%s\t%s\t%s\n' "${user:-root}" "$dest" "$port"
}

check_server() {
    local name=$1 destination=$2 parent=$3
    local user host port _unused
    IFS=$'\t' read -r user host port _unused < <(parse_destination "$destination")
    local -a ssh_args=(-o BatchMode=yes -o ConnectTimeout=10 -o PasswordAuthentication=no)
    [[ -n $port ]] && ssh_args+=(-p "$port")
    [[ -f $KEY_FILE ]] && ssh_args+=(-i "$KEY_FILE")
    local target="$user@$host"

    printf '\n══ %s — %s ══\n' "$name" "$target"
    if ! ssh "${ssh_args[@]}" -- "$target" true </dev/null >/dev/null 2>&1; then
        bad "$name: no SSH login (run ./setup-server.sh $name)"
        return 0
    fi
    ok "$name: SSH login works"

    local missing
    missing=$(ssh "${ssh_args[@]}" -- "$target" \
        'for c in tar find stat xargs mkdir sha256sum; do command -v "$c" >/dev/null 2>&1 || printf "%s " "$c"; done' </dev/null)
    if [[ -z ${missing// /} ]]; then
        ok "$name: tar, find, stat, xargs, mkdir, sha256sum are present"
    else
        bad "$name: missing commands:$missing (run ./setup-server.sh $name)"
    fi

    if ssh "${ssh_args[@]}" -- "$target" "mkdir -p -- $(shq "$parent") && [ -w $(shq "$parent") ]" </dev/null 2>/dev/null; then
        ok "$name: writable folder: $parent"
    else
        bad "$name: cannot create or write the folder: $parent"
    fi

    local count
    count=$(ssh "${ssh_args[@]}" -- "$target" "find $(shq "$parent") -type f 2>/dev/null | wc -l" </dev/null 2>/dev/null || printf '?')
    log "$name: $count file(s) currently under $parent"

    if ssh "${ssh_args[@]}" -- "$target" "find . -maxdepth 0 -printf '' >/dev/null 2>&1" </dev/null 2>/dev/null; then
        ok "$name: find supports -printf (GNU findutils)"
    else
        bad "$name: find does not support -printf (install GNU findutils; BusyBox is not enough)"
    fi
}

main() {
    if [[ -z ${1:-} || $1 == help || $1 == -h || $1 == --help ]]; then
        usage
        [[ -n ${1:-} ]] && exit 0
        die "Give --from-config, a target name or user@host"
    fi

    local -a names=()
    if [[ $1 == --from-config ]]; then
        mapfile -t names < <(config_ssh_targets | cut -f1)
        (( ${#names[@]} )) || die "No ssh:// TARGET lines in $SYNC_CONFIG"
    else
        names=("$1")
    fi

    local name
    for name in "${names[@]}"; do
        if [[ $name == *@* || $name == ssh://* ]]; then
            check_server "$name" "$name" "${2:-$(config_root)}"
            continue
        fi
        local found=0
        while IFS=$'\t' read -r tname tdest tparent; do
            [[ $tname == "$name" ]] || continue
            found=1
            check_server "$name" "$tdest" "$tparent"
        done < <(config_ssh_targets)
        (( found )) || die "Target '$name' is not an ssh:// TARGET in $SYNC_CONFIG"
    done

    printf '\n'
    if (( FAILURES )); then
        printf '%d problem(s) found.\n' "$FAILURES"
        return 1
    fi
    printf 'Every server is ready.\n'
}

main "$@"

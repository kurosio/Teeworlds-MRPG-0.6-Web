#!/usr/bin/env bash
# Prepare a remote server for file-sync: create the folders, install the tools
# and let this machine log in with a key instead of a password.
#
#   ./setup-server.sh --from-config                 all SSH targets from sync.conf
#   ./setup-server.sh game-eu                       one target of sync.conf
#   ./setup-server.sh root@host                     a server that is not in sync.conf
#   ./setup-server.sh root@host:2222 "/srv/game"    custom SSH port and parent folder
#
# Safe to run again: folders, keys and permissions are kept.
set -Eeuo pipefail
export LC_ALL=C

SELF_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
SSH_DIR=${SSH_DIR:-$HOME/.ssh}

# shellcheck source=lib/common.sh
source "$SELF_DIR/lib/common.sh"
SYNC_CONFIG=$(resolve_sync_config)

# The key of this installation: KEY_FILE from the environment, else the one the
# configuration names, else ~/.ssh/file-sync — the same order as 'file-sync'.
if [[ -z ${KEY_FILE:-} ]]; then
    KEY_FILE=$(conf_value "$SYNC_CONFIG" KEY_FILE 2>/dev/null || true)
fi
KEY_FILE=${KEY_FILE:-$SSH_DIR/file-sync}
FILE_SYNC_KEY=$KEY_FILE
# An explicit SYNC_CONFIG may point at another data dir; keep the tool honest.
[[ -f $SYNC_CONFIG ]] || {
    if existing=$(find_existing_config); then
        printf '[ERROR] Configuration not found: %s\n' "$SYNC_CONFIG" >&2
        printf '        A configuration exists here: %s\n' "$existing" >&2
        printf '        Use it:  SYNC_CONFIG=%s sudo ./setup-server.sh --from-config\n' "$existing" >&2
        exit 2
    fi
}

log()  { printf '[ INFO] %s\n' "$*"; }
warn() { printf '[ WARN] %s\n' "$*" >&2; }
die()  { printf '[ERROR] %s\n' "$*" >&2; exit 1; }

usage() {
    cat <<EOF
Prepare a remote server for file-sync: create the folders, install the tools
and let this machine log in with a key instead of a password.

Usage: $(basename "$0") --from-config | <target> | user@host[:port] [<parent>]
  ./setup-server.sh --from-config                 all SSH targets from sync.conf
  ./setup-server.sh game-eu                       one target of sync.conf
  ./setup-server.sh root@host                     a server that is not in sync.conf
  ./setup-server.sh root@host:2222 "/srv/game"    custom SSH port and parent folder

Safe to run again: folders, keys and permissions are kept.
EOF
}

# The parent folder default and every SSH target of sync.conf:
# name<TAB>destination<TAB>parent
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

# ssh://user@host:port → USER HOST PORT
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

ensure_key() {
    mkdir -p -- "$SSH_DIR"
    chmod 700 -- "$SSH_DIR"
    if [[ -f $KEY_FILE ]]; then
        log "SSH key already exists: $KEY_FILE"
        return 0
    fi
    log "Creating an SSH key without a passphrase (the service has no terminal): $KEY_FILE"
    ssh-keygen -t ed25519 -N "" -C "file-sync@$(hostname)" -f "$KEY_FILE" >/dev/null
    chmod 600 -- "$KEY_FILE"
}

# Record the key in the configuration once, so the service uses the same one.
remember_key() {
    local existing
    existing=$(conf_value "$SYNC_CONFIG" KEY_FILE 2>/dev/null || true)
    [[ -n $existing ]] && return 0
    [[ -w $SYNC_CONFIG ]] || return 0
    printf '\n# SSH key for every server (written by setup-server.sh).\nKEY_FILE = %s\n' "$KEY_FILE" >>"$SYNC_CONFIG" &&
        log "SSH key recorded in the configuration: $KEY_FILE"
}

# Runs on the server: prints the tools that are missing.
# shellcheck disable=SC2016 # expanded by the remote shell, not here
REMOTE_PACKAGES_CHECK='
missing=""
for c in tar find stat xargs mkdir sha256sum; do
    command -v "$c" >/dev/null 2>&1 || missing="$missing $c"
done
printf "%s" "$missing"
'

setup_server() {
    local name=$1 destination=$2 parent=$3
    local user host port _unused
    IFS=$'\t' read -r user host port _unused < <(parse_destination "$destination")
    local -a ssh_args=(-o BatchMode=yes -o ConnectTimeout=10 -o StrictHostKeyChecking=accept-new)
    [[ -n $port ]] && ssh_args+=(-p "$port")
    [[ -f $KEY_FILE ]] && ssh_args+=(-i "$KEY_FILE")
    local target="$user@$host"

    if ! ssh "${ssh_args[@]}" -- "$target" true </dev/null >/dev/null 2>&1; then
        # A brand-new server usually has only a password. Ask for it once and
        # install the key; after that no password is needed.
        if [[ ! -t 0 ]]; then
            die "Cannot log in as $target with the key $KEY_FILE and there is no terminal to ask for a password.
  Run it again in an interactive terminal:  sudo ./setup-server.sh --from-config
  Or copy the public key once, then retry here:  ssh-copy-id -i $KEY_FILE.pub ${port:+-p $port }$target"
        fi
        command -v ssh-copy-id >/dev/null 2>&1 ||
            die "ssh-copy-id is missing: install openssh-client, or add $KEY_FILE.pub to ~/.ssh/authorized_keys on $target yourself."
        log "$name: no key yet — logging in with the password once to install it"
        local -a copy_args=(-o StrictHostKeyChecking=accept-new)
        [[ -n $port ]] && copy_args+=(-p "$port")
        ssh-copy-id "${copy_args[@]}" -i "$KEY_FILE.pub" -- "$target" ||
            die "Could not install the key on $target."
        ssh "${ssh_args[@]}" -- "$target" true </dev/null >/dev/null 2>&1 ||
            die "The key was copied but logging in as $target still fails. Check sshd_config (PubkeyAuthentication yes) and the permissions of ~/.ssh."
    fi
    log "$name: SSH login to $target works"

    # 1. The tools the sync uses; tar/find/coreutils ship with any Linux, so this
    #    only runs on a minimal image.
    local missing
    missing=$(ssh "${ssh_args[@]}" -- "$target" "$REMOTE_PACKAGES_CHECK" </dev/null)
    if [[ -n ${missing// /} ]]; then
        log "$name: installing missing tools:$missing"
        ssh "${ssh_args[@]}" -- "$target" \
            "if command -v apt-get >/dev/null 2>&1; then DEBIAN_FRONTEND=noninteractive apt-get install -y tar findutils coreutils; \
             elif command -v dnf >/dev/null 2>&1; then dnf install -y tar findutils coreutils; \
             elif command -v yum >/dev/null 2>&1; then yum install -y tar findutils coreutils; \
             elif command -v apk >/dev/null 2>&1; then apk add --no-cache tar findutils coreutils; \
             else echo 'no supported package manager' >&2; exit 1; fi" </dev/null
    else
        log "$name: tar, find, stat, xargs, mkdir, sha256sum are present"
    fi

    # 2. The parent folder that receives the mirrored folders.
    ssh "${ssh_args[@]}" -- "$target" "mkdir -p -- $(shq "$parent")" </dev/null
    log "$name: folder ready: $parent"

    # 3. The public key, so the service logs in without a password.
    [[ -f $KEY_FILE.pub ]] || die "Missing public key: $KEY_FILE.pub"
    local quoted_key
    quoted_key=$(printf '%q' "$(cat "$KEY_FILE.pub")")
    ssh "${ssh_args[@]}" -- "$target" \
        "mkdir -p ~/.ssh && chmod 700 ~/.ssh && touch ~/.ssh/authorized_keys && \
         chmod 600 ~/.ssh/authorized_keys && \
         grep -qxF -- $quoted_key ~/.ssh/authorized_keys || printf '%s\n' $quoted_key >> ~/.ssh/authorized_keys" </dev/null
    log "$name: public key installed in ~/.ssh/authorized_keys"

    # 4. Prove that the key alone is enough (no password, no prompt).
    if ssh -o BatchMode=yes -o PasswordAuthentication=no -o ConnectTimeout=10 \
        ${port:+-p "$port"} -i "$KEY_FILE" -- "$target" true </dev/null >/dev/null 2>&1; then
        log "$name: key login works"
        return 0
    fi
    warn "$name: key login did not work yet. Add the key to ~/.ssh/config:"
    printf '   Host %s\n     IdentityFile %s\n' "$host" "$KEY_FILE" >&2
    return 1
}

main() {
    local -a names=()
    case ${1:-} in
        ""|help|-h|--help)
            usage
            [[ -n ${1:-} ]] && exit 0
            die "Give --from-config, a target name or user@host"
            ;;
        --from-config)
            mapfile -t names < <(config_ssh_targets | cut -f1)
            (( ${#names[@]} )) || die "No ssh:// TARGET lines in $SYNC_CONFIG"
            ;;
        *) names=("$1") ;;
    esac

    ensure_key
    remember_key
    local rc=0 name
    local -a seen=()
    for name in "${names[@]}"; do
        [[ " ${seen[*]:-} " == *" $name "* ]] && continue
        seen+=("$name")

        if [[ $name == *@* || $name == ssh://* ]]; then
            setup_server "$name" "$name" "${2:-$(config_root)}" || rc=1
            continue
        fi

        local found=0
        while IFS=$'\t' read -r tname tdest tparent; do
            [[ $tname == "$name" ]] || continue
            found=1
            setup_server "$name" "$tdest" "$tparent" || rc=1
        done < <(config_ssh_targets)
        (( found )) || die "Target '$name' is not an ssh:// TARGET in $SYNC_CONFIG"
    done

    (( rc == 0 )) && log "Done. Check with: ./file-sync doctor"
    return "$rc"
}

main "$@"

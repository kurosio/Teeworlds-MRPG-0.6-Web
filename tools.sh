#!/usr/bin/env bash
# Manage the web-tools stack; see DOCKER.md for usage.
set -Eeuo pipefail

export LANG=C
export LC_ALL=C

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"

# shellcheck source=scripts/common.sh
source "$SCRIPT_DIR/scripts/common.sh"

TOOLS_CODE_DIR="${TOOLS_CODE_DIR:-/opt/teeworlds-mrpg-0.6-web}"
[[ "$TOOLS_CODE_DIR" == /* ]] || die "TOOLS_CODE_DIR must be absolute: $TOOLS_CODE_DIR"
TOOLS_REPO_URL="https://github.com/kurosio/Teeworlds-MRPG-0.6-Web.git"
case "${1:-}" in test|tests|help|-h|--help) local_command=1 ;; *) local_command=0 ;; esac
if (( ! local_command )) && [[ "$SCRIPT_DIR" != "$TOOLS_CODE_DIR" ]]; then
    if git -C "$SCRIPT_DIR" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        TOOLS_REPO_URL="$(git -C "$SCRIPT_DIR" remote get-url origin 2>/dev/null || printf '%s' "$TOOLS_REPO_URL")"
    fi
    stored_data_dir="$(git -C "$TOOLS_CODE_DIR" config --local --get tools.dataDir 2>/dev/null || true)"
    TOOLS_DATA_DIR="${TOOLS_DATA_DIR:-${stored_data_dir:-$SCRIPT_DIR}}"
    [[ "$TOOLS_DATA_DIR" == /* ]] || die "TOOLS_DATA_DIR must be absolute: $TOOLS_DATA_DIR"
    if [[ -e "$TOOLS_CODE_DIR" ]]; then
        [[ -d "$TOOLS_CODE_DIR/.git" ]] || die "Code checkout path is occupied, refusing to overwrite it: $TOOLS_CODE_DIR"
        [[ "$(git -C "$TOOLS_CODE_DIR" remote get-url origin 2>/dev/null || true)" == "$TOOLS_REPO_URL" ]] ||
            die "Code checkout has a different Git origin; refusing to replace it: $TOOLS_CODE_DIR"
    else
        command -v git >/dev/null 2>&1 || die "git is required to create the clean code checkout."
        run_sudo mkdir -p "${TOOLS_CODE_DIR%/*}" || die "Cannot create the parent of $TOOLS_CODE_DIR"
        run_sudo git clone -- "$TOOLS_REPO_URL" "$TOOLS_CODE_DIR" || die "Could not clone the clean code checkout to $TOOLS_CODE_DIR"
    fi
    if [[ -z "$stored_data_dir" ]]; then
        run_sudo git -C "$TOOLS_CODE_DIR" config --local tools.dataDir "$TOOLS_DATA_DIR" || die "Could not save the persistent data path in the code checkout."
    fi
    exec env TOOLS_CODE_DIR="$TOOLS_CODE_DIR" WEB_TOOLS_DIR="$TOOLS_CODE_DIR" TOOLS_DATA_DIR="$TOOLS_DATA_DIR" \
        "$TOOLS_CODE_DIR/tools.sh" "$@"
fi

if [[ "$SCRIPT_DIR" == "$TOOLS_CODE_DIR" ]]; then
    TOOLS_DATA_DIR="${TOOLS_DATA_DIR:-$(git -C "$SCRIPT_DIR" config --local --get tools.dataDir 2>/dev/null || true)}"
    if [[ -z "$TOOLS_DATA_DIR" ]]; then
        TOOLS_DATA_DIR="/var/lib/teeworlds-mrpg-0.6-web"
        run_sudo git -C "$SCRIPT_DIR" config --local tools.dataDir "$TOOLS_DATA_DIR" || die "Could not save the persistent data path."
    fi
    [[ "$TOOLS_DATA_DIR" == /* ]] || die "TOOLS_DATA_DIR must be absolute: $TOOLS_DATA_DIR"
    export TOOLS_CODE_DIR WEB_TOOLS_DIR="$TOOLS_CODE_DIR" TOOLS_DATA_DIR
else
    TOOLS_CODE_DIR="$SCRIPT_DIR"
    WEB_TOOLS_DIR="$SCRIPT_DIR"
    TOOLS_DATA_DIR="${TOOLS_DATA_DIR:-$SCRIPT_DIR}"
    export TOOLS_CODE_DIR WEB_TOOLS_DIR TOOLS_DATA_DIR
fi

# shellcheck source=scripts/config.sh
source "$SCRIPT_DIR/scripts/config.sh"
# shellcheck source=scripts/docker.sh
source "$SCRIPT_DIR/scripts/docker.sh"
# shellcheck source=scripts/recovery.sh
source "$SCRIPT_DIR/scripts/recovery.sh"
# shellcheck source=scripts/systemd.sh
source "$SCRIPT_DIR/scripts/systemd.sh"
# shellcheck source=scripts/lifecycle.sh
source "$SCRIPT_DIR/scripts/lifecycle.sh"
# shellcheck source=scripts/report.sh
source "$SCRIPT_DIR/scripts/report.sh"
# shellcheck source=scripts/checks.sh
source "$SCRIPT_DIR/scripts/checks.sh"
# shellcheck source=scripts/cli.sh
source "$SCRIPT_DIR/scripts/cli.sh"

main "$@"

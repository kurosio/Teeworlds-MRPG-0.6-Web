#!/usr/bin/env bash
set -euo pipefail
root="$(cd "$(dirname "$0")/../.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
source "$root/scripts/docker.sh"
export ZORAXY_ROUTE_FILE="$tmp/conf/proxy/web-tools.local.config"
unset STUDIO_UPSTREAM
log() { :; }
warn() { :; }
docker_available() { return 0; }
require_docker() { :; }
preflight_tools_stack() { :; }
compose_tools() {
    case "$*" in
        'up -d --wait'|'up -d --build --wait') ;;
        'exec -T zoraxy python3 /opt/zoraxy/provision.py --config-dir /opt/zoraxy/config')
            python3 -B "$root/zoraxy/provision.py" --config-dir "$tmp" ;;
        'up -d --no-deps --force-recreate --wait zoraxy') echo reload >> "$tmp/actions" ;;
        *) echo "Unexpected Compose invocation: $*" >&2; return 1 ;;
    esac
}

compose_up_core --build
grep -Fq '"/studio/"' "$ZORAXY_ROUTE_FILE"
grep -Fq '"editor-studio:80"' "$ZORAXY_ROUTE_FILE"
! grep -Fq '8787' "$ZORAXY_ROUTE_FILE" || exit 1
compose_up_core
printf '{"Tags":["managed-by-teeworlds-tools"],"VirtualDirectories":[]}\n' > "$ZORAXY_ROUTE_FILE"
compose_up_core
grep -Fq '"VirtualDirectories":[]' "$ZORAXY_ROUTE_FILE"
[[ "$(wc -l < "$tmp/actions")" == 1 ]]
echo "Studio route recovery OK"

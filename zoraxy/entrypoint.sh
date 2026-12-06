#!/bin/sh
# Entry point of the Zoraxy gateway container.
#
#   1. create/update the default route only if it has not been edited by a user;
#   2. start Zoraxy with the image's own entry point.
#
# The provisioner records a hash of the generated route. User-edited and
# user-owned routes are preserved on restarts and updates.
set -eu

log() { printf '[zoraxy] %s\n' "$*"; }

# Zoraxy reads conf/proxy from its working directory (/opt/zoraxy/config).
log "Checking the default routes (preserving Zoraxy UI edits)..."
python3 /opt/zoraxy/provision.py --config-dir /opt/zoraxy/config

log "Starting Zoraxy..."
exec python3 -u /opt/zoraxy/entrypoint.py "$@"

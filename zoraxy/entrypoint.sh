#!/bin/sh
# Entry point of the Zoraxy gateway container.
#
#   1. write the route file from the *_UPSTREAM values of the environment;
#   2. start Zoraxy with the image's own entry point.
#
# The route file is written on every start, so a changed .env needs only
# "docker compose restart zoraxy" (./tools.sh zoraxy).
set -eu

log() { printf '[zoraxy] %s\n' "$*"; }

# Zoraxy reads conf/proxy from its working directory (/opt/zoraxy/config).
log "Writing the routes of the tools stack..."
python3 /opt/zoraxy/provision.py --config-dir /opt/zoraxy/config

log "Starting Zoraxy..."
exec python3 -u /opt/zoraxy/entrypoint.py "$@"

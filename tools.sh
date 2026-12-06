#!/usr/bin/env bash
# Manage every Teeworlds MRPG web service through one Docker Compose stack.
#
#   sudo ./tools.sh install    install Docker if needed, configure and start
#   sudo ./tools.sh update     update GitHub sources/images and restart
#   sudo ./tools.sh urls       show gateway and service URLs
#   sudo ./tools.sh doctor     diagnose the installation
#   sudo ./tools.sh add ...    add an optional web service (see DOCKER.md)
#
# Implementation modules:
#   scripts/common.sh    logging and validation
#   scripts/config.sh    settings and paths
#   scripts/docker.sh    Compose, provisioning and service management
#   scripts/systemd.sh   autostart unit
#   scripts/lifecycle.sh start/stop/update/uninstall
#   scripts/checks.sh    tests and doctor
#   scripts/cli.sh       commands and interactive menu
set -Eeuo pipefail

export LANG=C
export LC_ALL=C

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# shellcheck source=scripts/common.sh
source "$SCRIPT_DIR/scripts/common.sh"
# shellcheck source=scripts/config.sh
source "$SCRIPT_DIR/scripts/config.sh"
# shellcheck source=scripts/docker.sh
source "$SCRIPT_DIR/scripts/docker.sh"
# shellcheck source=scripts/systemd.sh
source "$SCRIPT_DIR/scripts/systemd.sh"
# shellcheck source=scripts/lifecycle.sh
source "$SCRIPT_DIR/scripts/lifecycle.sh"
# shellcheck source=scripts/checks.sh
source "$SCRIPT_DIR/scripts/checks.sh"
# shellcheck source=scripts/cli.sh
source "$SCRIPT_DIR/scripts/cli.sh"

main "$@"

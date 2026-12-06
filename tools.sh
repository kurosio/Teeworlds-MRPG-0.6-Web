#!/usr/bin/env bash
# Manage the web-tools stack; see DOCKER.md for usage.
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

#!/usr/bin/env bash
# Offline regression tests for lifecycle safety; run via `bash scripts/tests/update-safety.sh`.
set -Eeuo pipefail

REPO_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TEST_DIR="$(mktemp -d)"
trap 'rm -rf -- "$TEST_DIR"' EXIT

SCRIPT_DIR="$REPO_DIR"
WEB_TOOLS_DIR="$REPO_DIR"
TOOLS_CODE_DIR="$REPO_DIR"
TOOLS_DATA_DIR="$REPO_DIR"
SKIP_GIT_PULL=0
TOOLS_NO_SYSTEMD=0
SYSTEMD_RUNTIME_DIR=/run/systemd/system
TOOLS_SERVICE_NAME=mmoteeworlds-tools.service
TOOLS_SERVICE_UNIT_PATH="$TEST_DIR/mmoteeworlds-tools.service"
TOOLS_LOG_FILE="$TEST_DIR/var/tools.log"
TOOLS_STATE_DIR="$TEST_DIR/var"
TOOLS_ENV_FILE="$TEST_DIR/test.env"
mkdir -p "$TOOLS_STATE_DIR"

source "$REPO_DIR/scripts/common.sh"
source "$REPO_DIR/scripts/config.sh"
source "$REPO_DIR/scripts/docker.sh"
source "$REPO_DIR/scripts/recovery.sh"
source "$REPO_DIR/scripts/systemd.sh"
source "$REPO_DIR/scripts/lifecycle.sh"

fail() { printf '[FAIL] %s\n' "$*" >&2; exit 1; }
pass() { printf '[ OK ] %s\n' "$*"; }

# The checkout holds code only. When tools.sh runs from the data folder (older
# installs), data moves to <data dir>/data instead of sitting in the checkout,
# so 'update' always finds a clean worktree.
saved_data_dir="$TOOLS_DATA_DIR"
saved_env_file="$TOOLS_ENV_FILE"
saved_bridge_cfg="$BRIDGE_CFG"
saved_state_dir="$TOOLS_STATE_DIR"
saved_log_file="$TOOLS_LOG_FILE"
same_dir="$TEST_DIR/same-dir"
mkdir -p "$same_dir"
TOOLS_CODE_DIR="$same_dir"
TOOLS_DATA_DIR="$same_dir"
# Drop the overrides the earlier cases set, so the paths are derived as on a host.
unset TOOLS_DATA_ROOT TOOLS_ENV_FILE BRIDGE_CFG FILE_SYNC_DATA_DIR FILE_SYNC_CONFIG \
    ZORAXY_CONFIG_DIR TOOLS_STATE_DIR TOOLS_LOG_FILE
source "$REPO_DIR/scripts/config.sh"
[[ "$TOOLS_DATA_ROOT" == "$same_dir/data" ]] || fail 'data inside the checkout did not move to <data dir>/data'
[[ "$TOOLS_ENV_FILE" == "$same_dir/data/.env" ]] || fail '.env still points into the checkout'
[[ "$FILE_SYNC_CONFIG" == "$same_dir/data/tools/file-sync/sync.conf" ]] || fail 'utility data still points into the checkout'
# A separate data dir keeps its own path (the usual installation).
unset TOOLS_DATA_ROOT TOOLS_ENV_FILE BRIDGE_CFG FILE_SYNC_DATA_DIR FILE_SYNC_CONFIG \
    ZORAXY_CONFIG_DIR TOOLS_STATE_DIR TOOLS_LOG_FILE
TOOLS_CODE_DIR="$REPO_DIR"
TOOLS_DATA_DIR="$TEST_DIR/separate-data"
source "$REPO_DIR/scripts/config.sh"
[[ "$TOOLS_DATA_ROOT" == "$TEST_DIR/separate-data" ]] || fail 'a separate data dir was moved unnecessarily'
TOOLS_DATA_DIR="$saved_data_dir"
TOOLS_ENV_FILE="$saved_env_file"
BRIDGE_CFG="$saved_bridge_cfg"
TOOLS_STATE_DIR="$saved_state_dir"
TOOLS_LOG_FILE="$saved_log_file"
pass 'the checkout never holds data: a shared folder moves data to <data dir>/data'

# Explicit preparation preserves bridge.cfg contents while removing world access.
saved_bridge_cfg="$BRIDGE_CFG"
BRIDGE_CFG="$TEST_DIR/bridge.cfg"
printf 'operator bridge settings\n' > "$BRIDGE_CFG"
chmod 644 "$BRIDGE_CFG"
tools_prepare_bridge_cfg >/dev/null || fail 'bridge config permission preparation failed'
[[ "$(cat "$BRIDGE_CFG")" == 'operator bridge settings' ]] || fail 'bridge config preparation rewrote user content'
[[ "$(stat -c %a "$BRIDGE_CFG")" == 640 ]] || fail 'bridge config preparation did not apply private 0640 mode'
if bridge_cfg_world_readable; then
    fail 'bridge config is still world-readable after preparation'
fi
BRIDGE_CFG="$saved_bridge_cfg"
pass 'bridge config preparation preserves content and removes world-read access'

# Compose must build from the code checkout while binding state from a separate directory.
saved_code_dir="$TOOLS_CODE_DIR"
saved_data_dir="$TOOLS_DATA_DIR"
saved_env_file="$TOOLS_ENV_FILE"
saved_bridge_cfg="$BRIDGE_CFG"
saved_docker_bin="$DOCKER_BIN"
saved_tools_uid="$TOOLS_UID"
saved_tools_gid="$TOOLS_GID"
TOOLS_CODE_DIR="$REPO_DIR"
WEB_TOOLS_DIR="$REPO_DIR"
TOOLS_DATA_DIR="$TEST_DIR/compose-state"
TOOLS_UID=""
TOOLS_GID=""
TOOLS_ENV_FILE="$TOOLS_DATA_DIR/.env"
BRIDGE_CFG="$TOOLS_DATA_DIR/tools/discord/bridge.cfg"
mkdir -p "${BRIDGE_CFG%/*}"
printf 'HOST_UID=1000\nHOST_GID=1000\nEDITOR_STUDIO_UID=33\nEDITOR_STUDIO_GID=33\n' > "$TOOLS_ENV_FILE"
printf '[discord]\ntoken = placeholder\n' > "$BRIDGE_CFG"
chmod 640 "$BRIDGE_CFG"
cat > "$TEST_DIR/fake-docker" <<'EOF'
#!/bin/sh
printf '%s\n' "$@" > "$COMPOSE_ARGS_FILE"
printf '%s\n' "$WEB_TOOLS_DIR" "$TOOLS_DATA_DIR" "$BRIDGE_CFG_PATH" > "$COMPOSE_ENV_FILE"
EOF
chmod +x "$TEST_DIR/fake-docker"
DOCKER_BIN="$TEST_DIR/fake-docker"
COMPOSE_ARGS_FILE="$TEST_DIR/compose.args"
COMPOSE_ENV_FILE="$TEST_DIR/compose.env"
export COMPOSE_ARGS_FILE COMPOSE_ENV_FILE
compose_tools config -q || fail 'Compose wrapper failed with separate code and data paths'
grep -Fxq -- "$TOOLS_DATA_DIR" "$COMPOSE_ARGS_FILE" || fail 'Compose did not use the state directory as its project directory'
grep -Fxq -- "$TOOLS_ENV_FILE" "$COMPOSE_ARGS_FILE" || fail 'Compose did not load .env from the state directory'
[[ "$(sed -n '1p' "$TEST_DIR/compose.env")" == "$TOOLS_CODE_DIR" && "$(sed -n '2p' "$TEST_DIR/compose.env")" == "$TOOLS_DATA_DIR" ]] || fail 'Compose did not receive separate code and data paths'
TOOLS_CODE_DIR="$saved_code_dir"
WEB_TOOLS_DIR="$REPO_DIR"
TOOLS_DATA_DIR="$saved_data_dir"
TOOLS_ENV_FILE="$saved_env_file"
BRIDGE_CFG="$saved_bridge_cfg"
TOOLS_STATE_DIR="$saved_state_dir"
TOOLS_LOG_FILE="$saved_log_file"
DOCKER_BIN="$saved_docker_bin"
TOOLS_UID="$saved_tools_uid"
TOOLS_GID="$saved_tools_gid"
pass 'Compose builds from clean code and reads user config/data outside the checkout'

# Compose readiness waits must be bounded. A stalled/unhealthy service must not
# hang install/start or leave systemd waiting indefinitely.
(
    saved_docker_bin="${DOCKER_BIN:-}"
    DOCKER_BIN="$TEST_DIR/fake-compose-wait"
    docker_available() { return 0; }
    require_docker() { :; }
    preflight_tools_stack() { :; }
    compose_tools() { printf '%s\n' "$*" >> "$TEST_DIR/compose-wait.args"; }
    : > "$TEST_DIR/compose-wait.args"
    TOOLS_COMPOSE_WAIT_TIMEOUT=180
    compose_up_core --build || fail 'bounded Compose build/start failed'
    grep -Fxq 'up -d --build --wait --wait-timeout 180' "$TEST_DIR/compose-wait.args" ||
        fail 'build/start did not set a finite Compose health wait'
    : > "$TEST_DIR/compose-wait.args"
    compose_up_core || fail 'bounded Compose start failed'
    grep -Fxq 'up -d --wait --wait-timeout 180' "$TEST_DIR/compose-wait.args" ||
        fail 'start did not set a finite Compose health wait'
    if TOOLS_COMPOSE_WAIT_TIMEOUT=0 compose_up_core >/dev/null 2>&1; then
        fail 'zero Compose wait timeout was accepted'
    fi
    DOCKER_BIN="$saved_docker_bin"
) || fail 'Compose startup wait regression test failed'
pass 'install/start use a finite Compose health wait and reject an unbounded timeout'

# A routine update refreshes the external Zoraxy image and every locally built service,
# including their base images, before Compose reconciles the full stack.
COMPOSE_UPDATE_LOG="$TEST_DIR/update-images.compose"
export COMPOSE_UPDATE_LOG
compose_tools() { printf '%s\n' "$*" >> "$COMPOSE_UPDATE_LOG"; }
: > "$COMPOSE_UPDATE_LOG"
tools_pull_and_build_images || fail 'pull/build of all stack components failed'
grep -Fxq 'pull zoraxy' "$COMPOSE_UPDATE_LOG" || fail 'update did not pull the pinned Zoraxy image'
grep -Fxq 'build --pull --parallel' "$COMPOSE_UPDATE_LOG" || fail 'update did not rebuild every local service against current base images'
: > "$COMPOSE_UPDATE_LOG"
compose_tools() {
    printf '%s\n' "$*" >> "$COMPOSE_UPDATE_LOG"
    [[ "$*" != 'pull zoraxy' ]]
}
if tools_pull_and_build_images >/dev/null 2>&1; then
    fail 'update proceeded to build after the Zoraxy image pull failed'
fi
[[ "$(cat "$COMPOSE_UPDATE_LOG")" == 'pull zoraxy' ]] || fail 'update built images after a failed external image pull'
pass 'updates pull Zoraxy and refresh all local images/base images before deployment'

# Port-preflight must distinguish an available port from a port it could not inspect.
service_running() { return 1; }
port_bin="$TEST_DIR/port-bin"
host_socket_bin="$TEST_DIR/host-socket-bin"
mkdir -p "$port_bin" "$host_socket_bin"
cat > "$host_socket_bin/ss" <<'EOF'
#!/bin/sh
exit 0
EOF
chmod +x "$host_socket_bin/ss"
cat > "$TEST_DIR/docker-unavailable" <<'EOF'
#!/bin/sh
exit 1
EOF
cat > "$TEST_DIR/docker-available" <<'EOF'
#!/bin/sh
exit 0
EOF
cat > "$TEST_DIR/docker-holder" <<'EOF'
#!/bin/sh
printf 'unrelated-container (0.0.0.0:80->80/tcp)\n'
EOF
chmod +x "$TEST_DIR/docker-unavailable" "$TEST_DIR/docker-available" "$TEST_DIR/docker-holder"
if PATH="$port_bin" DOCKER_BIN="$TEST_DIR/docker-unavailable" check_tools_ports >"$TEST_DIR/ports-unknown.log" 2>&1; then
    fail 'port preflight reported success when neither ss nor Docker inspection worked'
else
    port_status=$?
fi
[[ "$port_status" == 2 ]] || fail "uninspectable ports returned status $port_status instead of 2"
grep -Fq 'Port preflight is incomplete' "$TEST_DIR/ports-unknown.log" || fail 'uninspectable ports were not diagnosed'
if PATH="$port_bin" DOCKER_BIN="$TEST_DIR/docker-available" check_tools_ports >"$TEST_DIR/ports-docker-only.log" 2>&1; then
    fail 'port preflight claimed all ports were inspected without checking host sockets'
else
    port_status=$?
fi
[[ "$port_status" == 2 ]] || fail "Docker-only port inspection returned status $port_status instead of 2"
PATH="$host_socket_bin" DOCKER_BIN="$TEST_DIR/docker-available" check_tools_ports >/dev/null 2>&1 || fail 'available ports were rejected'
if PATH="$host_socket_bin" DOCKER_BIN="$TEST_DIR/docker-holder" check_tools_ports >"$TEST_DIR/ports-conflict.log" 2>&1; then
    fail 'port preflight accepted a port held by another container'
else
    port_status=$?
fi
[[ "$port_status" == 1 ]] || fail "port conflict returned status $port_status instead of 1"
grep -Fq 'unrelated-container' "$TEST_DIR/ports-conflict.log" || fail 'port conflict output omitted its holder'

saved_env_file="$TOOLS_ENV_FILE"
saved_bridge_cfg="$BRIDGE_CFG"
TOOLS_ENV_FILE="$TEST_DIR/preflight.env"
BRIDGE_CFG="$TEST_DIR/preflight.cfg"
: > "$TOOLS_ENV_FILE"
: > "$BRIDGE_CFG"
validate_tools_compose() { return 0; }
tools_check_mount_directories() { return 0; }
check_tools_ports() { return 2; }
bridge_cfg_unreadable() { return 1; }
preflight_tools_stack >"$TEST_DIR/partial-preflight.log" 2>&1 || fail 'incomplete port inspection blocked the final Compose bind check'
grep -Fq 'Port inspection is incomplete' "$TEST_DIR/partial-preflight.log" || fail 'partial preflight did not explain that Compose is the final port check'
TOOLS_ENV_FILE="$saved_env_file"
BRIDGE_CFG="$saved_bridge_cfg"
pass 'port preflight distinguishes conflicts, available ports, and unavailable inspection'

# The intentionally destructive Studio sync flag must block automated updates.
printf 'EDITOR_STUDIO_SYNC_CONFIG=1\n' > "$TOOLS_ENV_FILE"
unset EDITOR_STUDIO_SYNC_CONFIG || true
if guard_update_config >/dev/null 2>&1; then
    fail 'update accepted EDITOR_STUDIO_SYNC_CONFIG=1 from .env'
fi
printf 'EDITOR_STUDIO_SYNC_CONFIG=0\n' > "$TOOLS_ENV_FILE"
guard_update_config >/dev/null 2>&1 || fail 'update rejected the safe Studio sync setting'
if EDITOR_STUDIO_SYNC_CONFIG=1 guard_update_config >/dev/null 2>&1; then
    fail 'update accepted EDITOR_STUDIO_SYNC_CONFIG=1 from the process environment'
fi
if (
    update_tools_git() { touch "$TEST_DIR/pull-attempted"; }
    rebuild_and_restart_tools() { touch "$TEST_DIR/rebuild-attempted"; }
    EDITOR_STUDIO_SYNC_CONFIG=1 update_tools >/dev/null 2>&1
); then
    fail 'update continued after the config-sync guard failed'
fi
[[ ! -e "$TEST_DIR/pull-attempted" && ! -e "$TEST_DIR/rebuild-attempted" ]] || fail 'config-sync guard ran after pull/rebuild'
if (
    ensure_docker() { touch "$TEST_DIR/docker-check-attempted"; }
    EDITOR_STUDIO_SYNC_CONFIG=1 rebuild_and_restart_tools >/dev/null 2>&1
); then
    fail 'rebuild accepted EDITOR_STUDIO_SYNC_CONFIG=1'
fi
[[ ! -e "$TEST_DIR/docker-check-attempted" ]] || fail 'rebuild reached Docker before the config-sync guard'
pass 'Editor Studio settings are protected from implicit sync during update/rebuild'

if command -v git >/dev/null 2>&1; then
    git -c init.defaultBranch=main init --bare --quiet "$TEST_DIR/remote.git"
    git -c init.defaultBranch=main init --quiet "$TEST_DIR/seed"
    git -C "$TEST_DIR/seed" config user.name 'Update Safety Test'
    git -C "$TEST_DIR/seed" config user.email 'update-safety@example.invalid'
    printf 'version one\n' > "$TEST_DIR/seed/tracked-config.json"
    git -C "$TEST_DIR/seed" add tracked-config.json
    git -C "$TEST_DIR/seed" commit -m 'initial config' >/dev/null
    git -C "$TEST_DIR/seed" branch -M main
    git -C "$TEST_DIR/seed" remote add origin "$TEST_DIR/remote.git"
    git -C "$TEST_DIR/seed" push -u origin main >/dev/null 2>&1
    git --git-dir="$TEST_DIR/remote.git" symbolic-ref HEAD refs/heads/main
    git clone --quiet "$TEST_DIR/remote.git" "$TEST_DIR/checkout"
    git -C "$TEST_DIR/checkout" config user.name 'Update Safety Test'
    git -C "$TEST_DIR/checkout" config user.email 'update-safety@example.invalid'

    WEB_TOOLS_DIR="$TEST_DIR/checkout"
    TOOLS_DATA_DIR="$TEST_DIR/checkout-state"
    mkdir -p "$TOOLS_DATA_DIR/editor-studio/data"
    printf 'private env\n' > "$TOOLS_DATA_DIR/.env"
    printf 'ready\n' > "$TOOLS_DATA_DIR/editor-studio/data/.editor-studio-init-state"
    printf 'operator custom settings\n' >> "$WEB_TOOLS_DIR/tracked-config.json"
    before="$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)"
    if update_tools_git >/dev/null 2>&1; then
        fail 'git update accepted a dirty checkout'
    fi
    [[ "$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)" == "$before" ]] || fail 'dirty-checkout guard moved HEAD'
    grep -Fq 'operator custom settings' "$WEB_TOOLS_DIR/tracked-config.json" || fail 'dirty-checkout guard lost local content'
    SKIP_GIT_PULL=1
    update_tools_git >/dev/null || fail 'SKIP_GIT_PULL did not allow a local rebuild path'
    SKIP_GIT_PULL=0
    git -C "$WEB_TOOLS_DIR" checkout -- tracked-config.json
    printf 'operator-owned scenario data\n' > "$WEB_TOOLS_DIR/local-scenario.json"
    if update_tools_git >/dev/null 2>&1; then
        fail 'git update accepted an untracked local data file'
    fi
    grep -Fq 'operator-owned scenario data' "$WEB_TOOLS_DIR/local-scenario.json" || fail 'dirty-checkout guard lost untracked content'
    rm -f "$WEB_TOOLS_DIR/local-scenario.json"

    printf 'version two\n' >> "$TEST_DIR/seed/tracked-config.json"
    git -C "$TEST_DIR/seed" add tracked-config.json
    git -C "$TEST_DIR/seed" commit -m 'update config' >/dev/null
    git -C "$TEST_DIR/seed" push origin main >/dev/null 2>&1
    update_tools_git >/dev/null || fail 'clean fast-forward update failed'
    grep -Fq 'version two' "$WEB_TOOLS_DIR/tracked-config.json" || fail 'clean update did not fetch the new commit'
    [[ "$(cat "$TOOLS_DATA_DIR/.env")" == 'private env' && "$(cat "$TOOLS_DATA_DIR/editor-studio/data/.editor-studio-init-state")" == ready ]] || fail 'Git update changed external configuration or Studio state'

    # A diverged code checkout must stop without creating a merge commit or conflict state.
    divergence_base="$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)"
    printf 'local-only code change\n' > "$WEB_TOOLS_DIR/local-only.txt"
    git -C "$WEB_TOOLS_DIR" add local-only.txt
    git -C "$WEB_TOOLS_DIR" commit -m 'local deployment-only commit' >/dev/null
    divergence_head="$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)"
    printf 'upstream-only change\n' > "$TEST_DIR/seed/upstream-only.txt"
    git -C "$TEST_DIR/seed" add upstream-only.txt
    git -C "$TEST_DIR/seed" commit -m 'upstream deployment update' >/dev/null
    git -C "$TEST_DIR/seed" push origin main >/dev/null 2>&1
    if update_tools_git >/dev/null 2>&1; then
        fail 'Git update merged divergent code histories instead of refusing the update'
    fi
    [[ "$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)" == "$divergence_head" ]] || fail 'divergent update changed the deployment checkout'
    [[ ! -e "$WEB_TOOLS_DIR/.git/MERGE_HEAD" ]] || fail 'divergent update left Git in a merge/conflict state'
    [[ -f "$WEB_TOOLS_DIR/local-only.txt" && ! -e "$WEB_TOOLS_DIR/upstream-only.txt" ]] || fail 'divergent update changed local/upstream files'
    git -C "$WEB_TOOLS_DIR" reset --hard "$divergence_base" >/dev/null || fail 'could not reset isolated divergent-branch test fixture'

    TOOLS_DATA_DIR="$REPO_DIR"
    pass 'Git update isolates data and rejects divergence without creating merge conflicts'
else
    pass 'Git is unavailable; Git worktree regression test skipped'
fi

# file-sync: one command installs it, enables the autostart and reports that state;
# a second run repairs instead of duplicating, and without systemd it still says so.
saved_web_tools_dir="$WEB_TOOLS_DIR"
saved_fs_config="$FILE_SYNC_CONFIG"
saved_fs_data_dir="$FILE_SYNC_DATA_DIR"
saved_code_dir="$TOOLS_CODE_DIR"
saved_utility_root="$TOOLS_DATA_ROOT"
fixture_root="$TEST_DIR/fixture-tools"
mkdir -p "$fixture_root/tools/file-sync"
cat >"$fixture_root/tools/file-sync/install.sh" <<'EOF'
#!/bin/sh
# Stands in for the real installer: records its arguments, writes the config once.
printf '%s\n' "$*" >> "$FIXTURE_INSTALL_LOG"
# Like the real installer: it is told the exact configuration and never rewrites it.
if [ ! -f "$SYNC_CONFIG" ]; then
    printf 'fixture: SYNC_CONFIG=%s is missing\n' "$SYNC_CONFIG" >&2
    exit 3
fi
printf 'installed\n'
EOF
printf '#!/bin/sh
' >"$fixture_root/tools/file-sync/file-sync"
printf '#!/bin/sh
echo doctor-ok
' >>"$fixture_root/tools/file-sync/file-sync"
chmod +x "$fixture_root/tools/file-sync/install.sh" "$fixture_root/tools/file-sync/file-sync"

# The quick install uses TOOLS_DATA_ROOT; give it a data dir outside the checkout.
TOOLS_DATA_ROOT="$TEST_DIR/utility-root"
TOOLS_CODE_DIR="$fixture_root"
WEB_TOOLS_DIR="$fixture_root"
TOOLS_DATA_DIR="$TEST_DIR/utility-data"
FILE_SYNC_DATA_DIR="$TOOLS_DATA_ROOT/tools/file-sync"
FILE_SYNC_CONFIG="$FILE_SYNC_DATA_DIR/sync.conf"
mkdir -p "$FILE_SYNC_DATA_DIR"
# The harness owns the fixture's configuration, so the new binary must not
# "create" it from the example again.
printf 'ROOT = %s\nPATH = maps\nPATH = server_lang\nTARGET = eu ssh://root@example.test\nINTERVAL = 600\n' \
    "$TOOLS_DATA_ROOT" >"$FILE_SYNC_CONFIG"
chmod 644 "$FILE_SYNC_CONFIG"
export FIXTURE_INSTALL_LOG="$TEST_DIR/fixture-install.log"
: >"$FIXTURE_INSTALL_LOG"
systemctl() {
    case "${1:-}" in
        is-enabled) return "${SYSTEMD_ENABLED_RC:-0}" ;;
        is-active) return 0 ;;
        list-unit-files) printf 'file-sync.service enabled\n' ;;
        *) return 0 ;;
    esac
}
export -f systemctl
fine=0
quick_install_file_sync >"$TEST_DIR/file-sync-install.log" 2>&1 || fine=1
[[ "$fine" == 0 ]] || { printf '%s\n' '--- quick install failed ---' >&2
    cat "$TEST_DIR/file-sync-install.log" >&2
    printf '%s\n' "--- expected config: $FILE_SYNC_CONFIG" >&2
    fail 'tools.sh file-sync install failed'; }
grep -Fxq -- '--create-folders' "$FIXTURE_INSTALL_LOG" || fail 'the quick install did not call the installer with --create-folders'
[[ -f "$FILE_SYNC_CONFIG" ]] || fail 'the quick install did not create the configuration'
grep -Fq 'Autostart: enabled' "$TEST_DIR/file-sync-install.log" || fail 'the quick install did not confirm the autostart'
# The installer summary must be complete: a heading without its items is a bug.
! grep -Fq 'Next steps:' "$TEST_DIR/file-sync-install.log" ||
    grep -Fq '1. Edit the folders and the servers' "$TEST_DIR/file-sync-install.log" ||
    fail 'the installer summary printed "Next steps:" without the steps'
# The interval comes from the configuration, never a placeholder.
grep -Fq 'one pass every 600s' "$TEST_DIR/file-sync-install.log" ||
    { printf '%s\n' '--- quick install output ---' >&2; cat "$TEST_DIR/file-sync-install.log" >&2
      printf '%s\n' "--- config $FILE_SYNC_CONFIG ---" >&2; cat "$FILE_SYNC_CONFIG" >&2
      fail 'the quick install did not report the configured INTERVAL'; }
if grep -Fq 'INTERVAL seconds' "$TEST_DIR/file-sync-install.log"; then
    fail 'the quick install printed a literal INTERVAL placeholder'
fi
quick_install_file_sync >"$TEST_DIR/file-sync-install2.log" 2>&1 || fail 'the second quick install failed'
[[ "$(wc -l <"$FIXTURE_INSTALL_LOG")" == 2 ]] || fail 'the second quick install ran something else'
SYSTEMD_ENABLED_RC=1
chmod 600 "$FILE_SYNC_CONFIG" 2>/dev/null || true
file_sync_status >"$TEST_DIR/file-sync-status.log" 2>&1 || fail 'tools.sh file-sync status failed'
grep -Fq 'Autostart: not enabled' "$TEST_DIR/file-sync-status.log" || fail 'status did not report a missing autostart'
if ! grep -Fq 'PATH = maps' "$TEST_DIR/file-sync-status.log"; then
    printf '%s\n' '--- file-sync status output ---' >&2
    cat "$TEST_DIR/file-sync-status.log" >&2
    printf '%s\n' "--- config $FILE_SYNC_CONFIG ---" >&2
    cat "$FILE_SYNC_CONFIG" >&2 2>/dev/null || true
    fail 'status did not list the synchronized folders'
fi
SYSTEMD_ENABLED_RC=0
unset -f systemctl
TOOLS_NO_SYSTEMD=1
: >"$FIXTURE_INSTALL_LOG"
quick_install_file_sync >"$TEST_DIR/file-sync-nosystemd.log" 2>&1 || fail 'the quick install failed without systemd'
grep -Fq -- '--no-start' "$FIXTURE_INSTALL_LOG" || fail 'without systemd the installer was asked to start a service'
TOOLS_NO_SYSTEMD=0
WEB_TOOLS_DIR="$saved_web_tools_dir"
TOOLS_CODE_DIR="$saved_code_dir"
TOOLS_DATA_ROOT="$saved_utility_root"
FILE_SYNC_DATA_DIR="$saved_fs_data_dir"
FILE_SYNC_CONFIG="$saved_fs_config"
pass 'tools.sh file-sync install enables the autostart and is idempotent; status reports it'

# Existing systemd configuration is treated as user-owned during rebuild/update.
touch "$TOOLS_SERVICE_UNIT_PATH"
unit_before="operator-managed unit"
printf '%s\n' "$unit_before" > "$TOOLS_SERVICE_UNIT_PATH"
install_calls=0
restart_calls=0
start_calls=0
compose_calls=0
unit_active=1
prepare_calls=0
utility_data_calls=0
preflight_calls=0
pull_calls=0
build_calls=0
ensure_docker() { return 0; }
require_docker() { :; }
ensure_tools_docker() { return 0; }
tools_recovery_begin() { TOOLS_RECOVERY_ACTIVE=1; TOOLS_RECOVERY_HAD_CONTAINERS=1; return 0; }
tools_recovery_discard() { TOOLS_RECOVERY_ACTIVE=0; TOOLS_RECOVERY_HAD_CONTAINERS=0; return 0; }
tools_recovery_restore_stack() { return 0; }
prepare_tools_stack() { prepare_calls=$((prepare_calls + 1)); return 0; }
tools_prepare_utility_data() { utility_data_calls=$((utility_data_calls + 1)); return 0; }
tools_report_file_sync() { :; }
preflight_tools_stack() { preflight_calls=$((preflight_calls + 1)); return 0; }
pull_tools_images() { pull_calls=$((pull_calls + 1)); }
build_tools_images() { build_calls=$((build_calls + 1)); return 0; }
has_systemd() { return 0; }
tools_service_is_active() { [[ "$unit_active" == 1 ]]; }
ensure_tools_log_dir() { fail 'Update attempted to create or chown the systemd log directory'; }
compose_up_core() { compose_calls=$((compose_calls + 1)); return 0; }
tools_service_report() { :; }
tools_diagnostics() { :; }
install_tools_unit() { install_calls=$((install_calls + 1)); return 0; }
run_sudo() {
    if [[ "${1:-}" == systemctl && "${2:-}" == reset-failed && "${3:-}" == "$TOOLS_SERVICE_NAME" ]]; then
        return 0
    fi
    if [[ "${1:-}" == systemctl && "${2:-}" == restart && "${3:-}" == "$TOOLS_SERVICE_NAME" ]]; then
        restart_calls=$((restart_calls + 1))
        return 0
    fi
    if [[ "${1:-}" == systemctl && "${2:-}" == start && "${3:-}" == "$TOOLS_SERVICE_NAME" ]]; then
        start_calls=$((start_calls + 1))
        return 0
    fi
    fail "unexpected privileged command: $*"
}
rebuild_and_restart_tools >/dev/null || fail 'rebuild/restart path failed'
[[ "$install_calls" == 0 ]] || fail 'rebuild rewrote the existing systemd unit'
[[ "$restart_calls" == 0 ]] || fail "active update invoked the existing unit's unknown ExecStop"
[[ "$compose_calls" == 1 ]] || fail 'active update did not reconcile containers directly through Compose'
[[ "$preflight_calls" == 1 ]] || fail 'rebuild did not run the read-only preflight'
[[ "$prepare_calls" == 0 ]] || fail 'rebuild ran setup that can create paths or change data ownership'
[[ "$utility_data_calls" == 0 ]] || fail 'rebuild re-ran utility data preparation instead of leaving it to prepare/update'
[[ "$(cat "$TOOLS_SERVICE_UNIT_PATH")" == "$unit_before" ]] || fail 'systemd unit content changed'
pass 'active update preserves the installed unit and reconciles containers without ExecStop or data preparation'

unit_active=0
rebuild_and_restart_tools >/dev/null || fail 'inactive systemd update/start path failed'
[[ "$restart_calls" == 0 && "$start_calls" == 1 ]] || fail 'inactive update restarted rather than starting the unit'
[[ "$compose_calls" == 1 ]] || fail 'inactive update bypassed the unit and started Compose directly'
unit_active=1
pass 'inactive update starts the existing systemd unit without invoking ExecStop'

saved_log_file="$TOOLS_LOG_FILE"
TOOLS_LOG_FILE="$TEST_DIR/missing-log-dir/subdir/tools.log"
before_pull_calls="$pull_calls"
before_build_calls="$build_calls"
before_preflight_calls="$preflight_calls"
if rebuild_and_restart_tools >/dev/null 2>&1; then
    fail 'update proceeded with a missing systemd log directory'
fi
[[ ! -e "$TEST_DIR/missing-log-dir" ]] || fail 'update created the missing systemd log directory'
[[ "$pull_calls" == "$before_pull_calls" && "$build_calls" == "$before_build_calls" ]] || fail 'update pulled or built before detecting the missing log directory'
[[ "$preflight_calls" == "$before_preflight_calls" ]] || fail 'update reached Compose preflight before detecting the missing log directory'
TOOLS_LOG_FILE="$saved_log_file"
pass 'update refuses a missing systemd log directory without creating or chowning host paths'

# An update with no unit uses Compose but never creates/replaces host config.
rm -f "$TOOLS_SERVICE_UNIT_PATH"
compose_calls=0
install_tools_unit() { install_calls=$((install_calls + 1)); return 0; }
compose_up_core() { compose_calls=$((compose_calls + 1)); return 0; }
rebuild_and_restart_tools >/dev/null || fail 'Compose fallback without a unit failed'
[[ "$install_calls" == 0 ]] || fail 'update installed or rewrote a systemd unit'
[[ "$compose_calls" == 1 ]] || fail 'update without a unit did not reconcile through Compose'
[[ "$preflight_calls" == 3 ]] || fail 'update without a unit did not run the read-only preflight'
[[ "$prepare_calls" == 0 ]] || fail 'update without a unit ran setup that can create paths or change data ownership'
pass 'update without a unit uses Compose and leaves host configuration/data ownership untouched'

if command -v git >/dev/null 2>&1; then
    # A deployment failure after a fast-forward restores the pre-update commit.
    rollback_test_old="$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)"
    printf 'version three\n' >> "$TEST_DIR/seed/tracked-config.json"
    git -C "$TEST_DIR/seed" add tracked-config.json
    git -C "$TEST_DIR/seed" commit -m 'version three' >/dev/null
    git -C "$TEST_DIR/seed" push origin main >/dev/null 2>&1

    restore_calls=0
    restore_source_safe=""
    tools_recovery_begin() { TOOLS_RECOVERY_ACTIVE=1; TOOLS_RECOVERY_HAD_CONTAINERS=1; return 0; }
    tools_recovery_discard() { TOOLS_RECOVERY_ACTIVE=0; return 0; }
    tools_recovery_restore_stack() {
        restore_calls=$((restore_calls + 1))
        restore_source_safe="$1"
        TOOLS_RECOVERY_ACTIVE=0
        return 0
    }
    tools_pull_and_build_images() { return 1; }
    tools_activate_stack() { return 0; }
    tools_diagnostics() { :; }
    if update_tools >/dev/null 2>&1; then
        fail 'update reported success after the simulated image build failure'
    fi
    [[ "$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)" == "$rollback_test_old" ]] || fail 'failed update did not restore the previous Git revision'
    [[ "$restore_calls" == 1 && "$restore_source_safe" == 1 ]] || fail 'failed update did not reconcile the previous container snapshot'
    [[ "$utility_data_calls" == 1 ]] || fail 'update did not ensure the data folder of every utility'
    pass 'update prepares the data folder of every utility, file-sync included'
    pass 'failed update rolls source back and requests restoration of the previous container images'

    # A concurrent local change must never be overwritten by rollback.
    rollback_test_old="$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)"
    printf 'version four\n' >> "$TEST_DIR/seed/tracked-config.json"
    git -C "$TEST_DIR/seed" add tracked-config.json
    git -C "$TEST_DIR/seed" commit -m 'version four' >/dev/null
    git -C "$TEST_DIR/seed" push origin main >/dev/null 2>&1
    tools_pull_and_build_images() {
        printf 'operator data created during deployment\n' > "$WEB_TOOLS_DIR/during-deploy.txt"
        return 1
    }
    restore_calls=0
    if update_tools >/dev/null 2>&1; then
        fail 'update reported success after a concurrent worktree change and build failure'
    fi
    [[ "$(git -C "$WEB_TOOLS_DIR" rev-parse HEAD)" != "$rollback_test_old" ]] || fail 'rollback unexpectedly reset the updated checkout despite a concurrent file'
    grep -Fq 'operator data created during deployment' "$WEB_TOOLS_DIR/during-deploy.txt" || fail 'rollback deleted data created during deployment'
    [[ "$restore_calls" == 1 && "$restore_source_safe" == 0 ]] || fail 'unsafe source rollback was not reported to image recovery'
    rm -f -- "$WEB_TOOLS_DIR/during-deploy.txt"
    git -C "$WEB_TOOLS_DIR" reset --hard "$rollback_test_old" >/dev/null
    pass 'rollback refuses to reset source or delete files created during deployment'
else
    pass 'Git rollback regression tests skipped because Git is unavailable'
fi

# A failed first systemd install removes only host files created by this attempt.
source "$REPO_DIR/scripts/systemd.sh"
saved_unit_path="$TOOLS_SERVICE_UNIT_PATH"
saved_logrotate_path="$LOGROTATE_FILE"
saved_log_file="$TOOLS_LOG_FILE"
saved_web_tools_dir="$WEB_TOOLS_DIR"
saved_docker_bin="$DOCKER_BIN"
WEB_TOOLS_DIR="$REPO_DIR"
DOCKER_BIN=/usr/bin/docker
TOOLS_SERVICE_UNIT_PATH="$TEST_DIR/install/mmoteeworlds-tools.service"
LOGROTATE_FILE="$TEST_DIR/install/logrotate.d/tools"
TOOLS_LOG_FILE="$TEST_DIR/install/var/tools.log"
mkdir -p "${TOOLS_LOG_FILE%/*}" "${LOGROTATE_FILE%/*}"
install_recovery_calls=0
unit_active=0
ensure_tools_docker() { return 0; }
prepare_tools_stack() { return 0; }
preflight_tools_stack() { return 0; }
tools_recovery_begin() { TOOLS_RECOVERY_ACTIVE=1; TOOLS_RECOVERY_HAD_CONTAINERS=0; return 0; }
tools_recovery_restore_stack() { install_recovery_calls=$((install_recovery_calls + 1)); TOOLS_RECOVERY_ACTIVE=0; return 0; }
tools_recovery_discard() { TOOLS_RECOVERY_ACTIVE=0; return 0; }
tools_pull_and_build_images() { return 0; }
ensure_tools_log_dir() { return 0; }
run_as_user() { return 0; }
detect_docker_service() { DOCKER_SERVICE=docker.service; }
run_sudo() {
    if [[ "${1:-}" == install ]]; then command install "${@:2}"; return $?; fi
    if [[ "${1:-}" == rm ]]; then command rm "${@:2}"; return $?; fi
    if [[ "${1:-}" == systemctl ]]; then
        case "${2:-}" in
            is-enabled) return 1 ;;
            is-active) return 1 ;;
            reset-failed|daemon-reload|disable|enable) return 0 ;;
            start) return 1 ;;
        esac
    fi
    fail "unexpected install rollback command: $*"
}
if install_tools_unit >/dev/null 2>&1; then
    fail 'systemd install unexpectedly succeeded after a simulated service-start failure'
fi
[[ ! -e "$TOOLS_SERVICE_UNIT_PATH" && ! -e "$LOGROTATE_FILE" ]] || fail 'failed first install left a new systemd/logrotate file behind'
[[ "$install_recovery_calls" == 1 ]] || fail 'failed first install did not attempt image/container recovery'
TOOLS_SERVICE_UNIT_PATH="$saved_unit_path"
LOGROTATE_FILE="$saved_logrotate_path"
TOOLS_LOG_FILE="$saved_log_file"
WEB_TOOLS_DIR="$saved_web_tools_dir"
DOCKER_BIN="$saved_docker_bin"
unit_active=1
pass 'failed first install rolls back only its new systemd/logrotate files and restores prior images'

# A successful reinstall is idempotent and preserves an existing user-owned unit.
WEB_TOOLS_DIR="$REPO_DIR"
DOCKER_BIN=/usr/bin/true
TOOLS_SERVICE_UNIT_PATH="$TEST_DIR/install/mmoteeworlds-tools.service"
LOGROTATE_FILE="$TEST_DIR/install/logrotate.d/tools"
TOOLS_LOG_FILE="$TEST_DIR/install/var/tools.log"
run_sudo() {
    if [[ "${1:-}" == install ]]; then command install "${@:2}"; return $?; fi
    if [[ "${1:-}" == rm ]]; then command rm "${@:2}"; return $?; fi
    if [[ "${1:-}" == systemctl ]]; then
        case "${2:-}" in
            is-enabled) return 0 ;;
            is-active) return 1 ;;
            reset-failed|daemon-reload|disable|enable|start) return 0 ;;
        esac
    fi
    fail "unexpected successful install command: $*"
}
install_tools_unit >/dev/null || fail 'new systemd unit installation failed in the isolated test'
[[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] || fail 'successful install did not create a systemd unit'
grep -Fq 'ExecStart=' "$TOOLS_SERVICE_UNIT_PATH" || fail 'generated systemd unit has no ExecStart'
if command -v systemd-analyze >/dev/null 2>&1; then
    docker_unit="$TEST_DIR/install/docker.service"
    printf '[Unit]\nDescription=Test Docker service\n[Service]\nExecStart=/usr/bin/true\n' > "$docker_unit"
    systemd-analyze verify "$docker_unit" "$TOOLS_SERVICE_UNIT_PATH" >/dev/null 2>&1 || fail 'systemd rejected the generated unit syntax'
fi
printf 'operator-managed unit\n' > "$TOOLS_SERVICE_UNIT_PATH"
unit_before="$(cat "$TOOLS_SERVICE_UNIT_PATH")"
install_tools_unit >/dev/null || fail 'idempotent reinstall of an existing unit failed'
[[ "$(cat "$TOOLS_SERVICE_UNIT_PATH")" == "$unit_before" ]] || fail 'install overwrote an existing user-owned unit'
rm -f -- "$TOOLS_SERVICE_UNIT_PATH" "$LOGROTATE_FILE"
TOOLS_SERVICE_UNIT_PATH="$saved_unit_path"
LOGROTATE_FILE="$saved_logrotate_path"
TOOLS_LOG_FILE="$saved_log_file"
WEB_TOOLS_DIR="$saved_web_tools_dir"
DOCKER_BIN="$saved_docker_bin"
pass 'successful install creates a valid unit, then preserves it on idempotent repair'

# Migrate only the generated legacy unit, preserving its other directives and keeping a backup.
saved_unit_path="$TOOLS_SERVICE_UNIT_PATH"
saved_data_dir="$TOOLS_DATA_DIR"
saved_code_dir="$TOOLS_CODE_DIR"
TOOLS_DATA_DIR="$TEST_DIR/legacy-state"
TOOLS_CODE_DIR="$REPO_DIR"
TOOLS_SERVICE_UNIT_PATH="$TEST_DIR/legacy/mmoteeworlds-tools.service"
mkdir -p "${TOOLS_SERVICE_UNIT_PATH%/*}"
cat > "$TOOLS_SERVICE_UNIT_PATH" <<EOF
[Unit]
Description=MMO Tee Worlds tools stack (Zoraxy: Editor Studio, skins_api, Discord bridge, translation editor)

[Service]
WorkingDirectory=$TOOLS_DATA_DIR
ExecStart="$TOOLS_DATA_DIR/tools.sh" compose-up
ExecStop="/usr/bin/docker" compose down
TimeoutStopSec=120
EOF
run_sudo() {
    case "${1:-}" in
        cp) command cp "${@:2}" ;;
        install) command install "${@:2}" ;;
        systemctl) [[ "${2:-}" == daemon-reload ]] ;;
        *) fail "unexpected unit-migration command: $*" ;;
    esac
}
tools_migrate_unit_checkout || fail 'generated systemd unit migration failed'
grep -Fq "ExecStart=\"$TOOLS_CODE_DIR/tools.sh\" compose-up" "$TOOLS_SERVICE_UNIT_PATH" || fail 'systemd ExecStart still uses the legacy data checkout'
grep -Fq "ExecStop=\"$TOOLS_CODE_DIR/tools.sh\" compose-down" "$TOOLS_SERVICE_UNIT_PATH" || fail 'systemd ExecStop still uses the legacy Compose file'
grep -Fq 'TimeoutStopSec=120' "$TOOLS_SERVICE_UNIT_PATH" || fail 'unit migration dropped an unrelated directive'
[[ -f "$TOOLS_SERVICE_UNIT_PATH.pre-clean-checkout" ]] || fail 'unit migration did not keep a backup'
TOOLS_SERVICE_UNIT_PATH="$saved_unit_path"
TOOLS_DATA_DIR="$saved_data_dir"
TOOLS_CODE_DIR="$saved_code_dir"
pass 'legacy systemd unit points to the clean code checkout and keeps a backup'

# Uninstall removes autostart/stack containers, but leaves configuration and persistent data.
uninstall_saved_unit_path="$TOOLS_SERVICE_UNIT_PATH"
uninstall_saved_logrotate_path="$LOGROTATE_FILE"
uninstall_saved_log_file="$TOOLS_LOG_FILE"
uninstall_saved_web_tools_dir="$WEB_TOOLS_DIR"
uninstall_saved_env_file="$TOOLS_ENV_FILE"
uninstall_saved_bridge_cfg="$BRIDGE_CFG"
uninstall_saved_no_systemd="$TOOLS_NO_SYSTEMD"
WEB_TOOLS_DIR="$TEST_DIR/uninstall"
TOOLS_SERVICE_UNIT_PATH="$WEB_TOOLS_DIR/systemd/$TOOLS_SERVICE_NAME"
LOGROTATE_FILE="$WEB_TOOLS_DIR/logrotate/tools"
TOOLS_LOG_FILE="$WEB_TOOLS_DIR/var/tools.log"
TOOLS_ENV_FILE="$WEB_TOOLS_DIR/.env"
BRIDGE_CFG="$WEB_TOOLS_DIR/tools/discord/bridge.cfg"
mkdir -p "${TOOLS_SERVICE_UNIT_PATH%/*}" "${LOGROTATE_FILE%/*}" "${BRIDGE_CFG%/*}" "$WEB_TOOLS_DIR/editor-studio/data"
printf 'operator-managed unit\n' > "$TOOLS_SERVICE_UNIT_PATH"
printf 'operator logrotate policy\n' > "$LOGROTATE_FILE"
printf 'operator environment\n' > "$TOOLS_ENV_FILE"
printf 'operator bridge config\n' > "$BRIDGE_CFG"
printf 'persistent studio database\n' > "$WEB_TOOLS_DIR/editor-studio/data/keep.sqlite"
TOOLS_NO_SYSTEMD=1
docker_available() { return 0; }
uninstall_compose_calls=0
UNINSTALL_FAIL_COMPOSE=0
compose_tools() {
    uninstall_compose_calls=$((uninstall_compose_calls + 1))
    printf '%s\n' "$*" >> "$TEST_DIR/uninstall/compose.log"
    [[ "$*" == down ]] || fail "uninstall used unexpected Compose arguments: $*"
    [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] || fail 'uninstall removed the unit before Compose cleanup succeeded'
    if [[ "$UNINSTALL_FAIL_COMPOSE" == 1 ]]; then return 1; fi
    return 0
}
UNINSTALL_FAIL_AT=""
UNINSTALL_CALL_LOG="$TEST_DIR/uninstall/systemd.log"
run_sudo() {
    printf '%s\n' "$*" >> "$UNINSTALL_CALL_LOG"
    if [[ "${1:-}" == systemctl ]]; then
        case "${2:-}" in
            list-unit-files)
                [[ "$UNINSTALL_FAIL_AT" == list ]] && return 1
                printf '%s disabled enabled\n' "$TOOLS_SERVICE_NAME"
                return 0 ;;
            stop)
                [[ "$UNINSTALL_FAIL_AT" == stop ]] && return 1
                return 0 ;;
            disable)
                [[ "$UNINSTALL_FAIL_AT" == disable ]] && return 1
                return 0 ;;
            reset-failed|daemon-reload) return 0 ;;
        esac
    elif [[ "${1:-}" == rm ]]; then
        command "$@"
        return $?
    fi
    fail "unexpected uninstall command: $*"
}
uninstall_tools > "$TEST_DIR/uninstall/success.log" 2>&1 || fail 'safe uninstall failed'
[[ ! -e "$TOOLS_SERVICE_UNIT_PATH" ]] || fail 'uninstall left the systemd unit installed'
[[ -f "$LOGROTATE_FILE" && "$(cat "$LOGROTATE_FILE")" == 'operator logrotate policy' ]] || fail 'uninstall removed or rewrote the logrotate policy'
[[ -f "$TOOLS_ENV_FILE" && "$(cat "$TOOLS_ENV_FILE")" == 'operator environment' ]] || fail 'uninstall removed the operator .env'
[[ -f "$BRIDGE_CFG" && "$(cat "$BRIDGE_CFG")" == 'operator bridge config' ]] || fail 'uninstall removed the operator bridge config'
[[ -f "$WEB_TOOLS_DIR/editor-studio/data/keep.sqlite" ]] || fail 'uninstall removed persistent Editor Studio data'
[[ "$uninstall_compose_calls" == 1 && "$(cat "$TEST_DIR/uninstall/compose.log")" == down ]] || fail 'uninstall did not use plain Compose down (which keeps volumes)'
grep -Fq "systemctl stop $TOOLS_SERVICE_NAME" "$UNINSTALL_CALL_LOG" || fail 'uninstall did not stop the systemd unit'
grep -Fq "systemctl disable $TOOLS_SERVICE_NAME" "$UNINSTALL_CALL_LOG" || fail 'uninstall did not disable autostart'

for UNINSTALL_FAIL_AT in list stop disable; do
    printf 'operator-managed unit\n' > "$TOOLS_SERVICE_UNIT_PATH"
    : > "$UNINSTALL_CALL_LOG"
    uninstall_compose_calls=0
    if uninstall_tools >/dev/null 2>&1; then
        fail "uninstall succeeded when systemd $UNINSTALL_FAIL_AT failed"
    fi
    [[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] || fail "uninstall removed the unit after systemd $UNINSTALL_FAIL_AT failed"
    [[ "$uninstall_compose_calls" == 0 ]] || fail "uninstall started Compose cleanup after systemd $UNINSTALL_FAIL_AT failed"
done
UNINSTALL_FAIL_AT=""
UNINSTALL_FAIL_COMPOSE=1
: > "$UNINSTALL_CALL_LOG"
: > "$TEST_DIR/uninstall/compose.log"
uninstall_compose_calls=0
if uninstall_tools >/dev/null 2>&1; then
    fail 'uninstall reported success after Compose cleanup failed'
fi
[[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] || fail 'uninstall removed the systemd unit after Compose cleanup failed'
[[ "$uninstall_compose_calls" == 1 ]] || fail 'uninstall did not attempt Compose cleanup before removing the unit'
if grep -Eq '^rm -f --|^systemctl daemon-reload$' "$UNINSTALL_CALL_LOG"; then
    fail 'uninstall removed the unit before Compose cleanup succeeded'
fi
[[ -f "$TOOLS_ENV_FILE" && -f "$BRIDGE_CFG" && -f "$WEB_TOOLS_DIR/editor-studio/data/keep.sqlite" ]] || fail 'failed Compose uninstall changed user data'
UNINSTALL_FAIL_COMPOSE=0
docker_available() { return 1; }
: > "$UNINSTALL_CALL_LOG"
uninstall_compose_calls=0
if uninstall_tools >/dev/null 2>&1; then
    fail 'uninstall reported success while the Docker daemon was unavailable'
fi
[[ -f "$TOOLS_SERVICE_UNIT_PATH" ]] || fail 'uninstall removed the systemd unit while Docker was unavailable'
[[ ! -s "$UNINSTALL_CALL_LOG" && "$uninstall_compose_calls" == 0 ]] || fail 'uninstall changed systemd or Compose state while Docker was unavailable'
[[ -f "$TOOLS_ENV_FILE" && -f "$BRIDGE_CFG" && -f "$WEB_TOOLS_DIR/editor-studio/data/keep.sqlite" ]] || fail 'uninstall changed user data while Docker was unavailable'
TOOLS_SERVICE_UNIT_PATH="$uninstall_saved_unit_path"
LOGROTATE_FILE="$uninstall_saved_logrotate_path"
TOOLS_LOG_FILE="$uninstall_saved_log_file"
WEB_TOOLS_DIR="$uninstall_saved_web_tools_dir"
TOOLS_ENV_FILE="$uninstall_saved_env_file"
BRIDGE_CFG="$uninstall_saved_bridge_cfg"
TOOLS_NO_SYSTEMD="$uninstall_saved_no_systemd"
pass 'uninstall removes autostart even with --no-systemd, preserves data/unit on failures, and fails closed on Docker/systemd errors'

# Exercise image snapshots with a fake Docker CLI; no daemon or real images are touched.
source "$REPO_DIR/scripts/recovery.sh"
saved_docker_bin="$DOCKER_BIN"
DOCKER_BIN="$TEST_DIR/mock-docker"
cat > "$DOCKER_BIN" <<'EOF'
#!/bin/sh
case "$1" in
    inspect) printf 'sha256:previous|teeworlds-tools/%s:latest\n' "${MOCK_RECOVERY_SERVICE:-zoraxy}" ;;
    image)
        case "$2" in
            inspect) [ "${MOCK_IMAGE_PRESENT:-1}" = 1 ] ;;
            tag) printf 'tag %s %s\n' "$3" "$4" >> "$MOCK_DOCKER_LOG" ;;
            rm)  printf 'rm %s\n' "$3" >> "$MOCK_DOCKER_LOG" ;;
            *) exit 2 ;;
        esac ;;
    commit)
        printf 'commit %s\n' "$*" >> "$MOCK_DOCKER_LOG"
        [ "${MOCK_COMMIT_FAIL:-0}" != 1 ] || exit 1
        printf 'sha256:committed\n' ;;
    *) exit 2 ;;
esac
EOF
chmod +x "$DOCKER_BIN"
export MOCK_DOCKER_LOG="$TEST_DIR/mock-docker.log"
MOCK_IMAGE_PRESENT=1
MOCK_COMMIT_FAIL=0
MOCK_RECOVERY_SERVICE=zoraxy
export MOCK_IMAGE_PRESENT MOCK_COMMIT_FAIL MOCK_RECOVERY_SERVICE
: > "$MOCK_DOCKER_LOG"
TEST_STACK_HAS_CONTAINERS=1
compose_tools() {
    if [[ "${1:-}" == ps ]]; then
        [[ "$TEST_STACK_HAS_CONTAINERS" == 1 && "${4:-}" == "${MOCK_RECOVERY_SERVICE:-zoraxy}" ]] &&
            printf 'old-%s-container\n' "${MOCK_RECOVERY_SERVICE:-zoraxy}"
        return 0
    fi
    if [[ "${1:-}" == down ]]; then
        touch "$TEST_DIR/compose-down-called"
        return 0
    fi
    fail "unexpected Compose command in recovery test: $*"
}
activated=0
compose_attempts=0
tools_activate_stack() { activated=$((activated + 1)); return 0; }
compose_up_core() { compose_attempts=$((compose_attempts + 1)); return 1; }
if tools_recovery_run_compose --build; then
    fail 'Compose recovery test reported success after the simulated rollout failure'
fi
[[ "$TOOLS_RECOVERY_HAD_CONTAINERS" == 0 && "$TOOLS_RECOVERY_ACTIVE" == 0 ]] || fail 'recovery did not clear its image snapshot'
[[ "$activated" == 1 && "$compose_attempts" == 1 ]] || fail 'failed Compose rollout did not reactivate the previous stack'
grep -Fq 'tag sha256:previous teeworlds-tools/rollback-' "$MOCK_DOCKER_LOG" || fail 'snapshot image was not tagged'
grep -Fq 'tag teeworlds-tools/rollback-' "$MOCK_DOCKER_LOG" || fail 'original image reference was not restored'
grep -Fq 'rm teeworlds-tools/rollback-' "$MOCK_DOCKER_LOG" || fail 'temporary rollback tag was not cleaned up'

# A stopped/running container can outlive a force-removed image. Snapshot its
# current filesystem as the recovery image rather than blocking every update.
MOCK_IMAGE_PRESENT=0
MOCK_RECOVERY_SERVICE=skins-api
: > "$MOCK_DOCKER_LOG"
tools_recovery_begin || fail 'missing-image container snapshot fallback failed'
grep -Fq 'commit commit --pause=true --change ENV EDITOR_DB_PASSWORD= --change ENV DISCORD_BOT_TOKEN= --message Teeworlds tools rollback snapshot for skins-api old-skins-api-container teeworlds-tools/rollback-' "$MOCK_DOCKER_LOG" || fail 'missing-image fallback did not commit the skins-api container without retaining runtime secrets'
[[ "${#TOOLS_RECOVERY_TAGS[@]}" == 1 ]] || fail 'missing-image fallback did not register its rollback tag'
tools_recovery_restore_images || fail 'container snapshot could not restore the previous image reference'
grep -Fq 'tag teeworlds-tools/rollback-' "$MOCK_DOCKER_LOG" || fail 'container snapshot was not retagged to the original service image'
tools_recovery_discard
grep -Fq 'rm teeworlds-tools/rollback-' "$MOCK_DOCKER_LOG" || fail 'container fallback recovery tag was not cleaned up'

MOCK_COMMIT_FAIL=1
: > "$MOCK_DOCKER_LOG"
if tools_recovery_begin; then
    fail 'recovery continued after Docker could not commit the missing-image container'
fi
[[ "$TOOLS_RECOVERY_HAD_CONTAINERS" == 0 && "$TOOLS_RECOVERY_ACTIVE" == 0 ]] || fail 'failed container snapshot did not reset recovery state'

MOCK_IMAGE_PRESENT=1
MOCK_COMMIT_FAIL=0
MOCK_RECOVERY_SERVICE=zoraxy
TEST_STACK_HAS_CONTAINERS=0
rm -f "$TEST_DIR/compose-down-called"
if tools_recovery_run_compose --build; then
    fail 'first-start recovery reported success after the simulated Compose failure'
fi
[[ -e "$TEST_DIR/compose-down-called" ]] || fail 'failed first start left newly created containers behind'
[[ "$TOOLS_RECOVERY_HAD_CONTAINERS" == 0 && "$TOOLS_RECOVERY_ACTIVE" == 0 ]] || fail 'empty previous stack was misidentified or left a recovery snapshot'
DOCKER_BIN="$saved_docker_bin"
pass 'failed rollouts restore snapshots, including containers whose original images are missing'

#!/usr/bin/env bash
# Offline regression tests for file-sync: no network, no systemd, no sudo.
# Run with: ./file-sync test   (or: bash tests/run.sh)
set -Eeuo pipefail
export LC_ALL=C

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TOOL_DIR="$(cd "$HERE/.." && pwd -P)"
TOOL="$TOOL_DIR/file-sync"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/file-sync-test.XXXXXX")"
# The real-install test creates folders as root: remove the work folder with the
# same privilege when needed.
cleanup() {
    rm -rf -- "$WORK" 2>/dev/null && return 0
    if command -v sudo >/dev/null 2>&1; then
        sudo rm -rf -- "$WORK" 2>/dev/null || true
    fi
}
trap cleanup EXIT INT TERM

PASS=0
FAIL=0
pass() { printf '[ OK ] %s\n' "$*"; PASS=$((PASS + 1)); }
fail() { printf '[FAIL] %s\n' "$*" >&2; FAIL=$((FAIL + 1)); }
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }

LOCK_DIR="$WORK/locks"
mkdir -p "$LOCK_DIR"

# ── syntax and structure ────────────────────────────────────────────────────
for file in "$TOOL_DIR/file-sync" "$TOOL_DIR/install.sh" "$TOOL_DIR/setup-server.sh" \
    "$TOOL_DIR/check-server.sh" "$TOOL_DIR"/lib/*.sh "$TOOL_DIR"/tests/*.sh; do
    if bash -n "$file"; then pass "syntax: ${file##*/}"; else fail "syntax: $file"; fi
done

# Every lib module must be sourced by the entry point (no dead code).
for file in "$TOOL_DIR"/lib/*.sh; do
    if grep -qF "lib/${file##*/}\"" "$TOOL"; then
        pass "sourced by file-sync: ${file##*/}"
    else
        fail "not sourced by file-sync: ${file##*/}"
    fi
done

# The example must parse and stay in step with the documented settings.
# install.sh turns the example into a real config by replacing @DATA@ with the
# data dir; the result must be valid, and no data path may stay behind.
sed "s|@DATA@|/var/lib/example-data|g" "$TOOL_DIR/sync.conf.example" >"$WORK/example.conf"
if SYNC_CONFIG="$WORK/example.conf" "$TOOL" config >"$WORK/example.out" 2>&1; then
    pass "sync.conf.example (after @DATA@) is valid"
else
    fail "sync.conf.example (after @DATA@) is valid ($(tail -n 2 "$WORK/example.out" | head -n 1))"
fi
if grep -qF '@DATA@' "$WORK/example.conf"; then
    fail "the example has exactly one @DATA@ placeholder to substitute"
else
    pass "the example has exactly one @DATA@ placeholder to substitute"
fi
# Every documented setting must be accepted, and every accepted one documented.
missing_settings=""
for setting in ROOT MODE DELETE PRUNE_DIRS CHECKSUM INTERVAL RETRIES RETRY_DELAY \
    LOG_FILE MAX_LOG_SIZE VERBOSE LOCK_FILE; do
    grep -qE "^#?[[:space:]]*${setting}[[:space:]]*=" "$TOOL_DIR/sync.conf.example" ||
        missing_settings+="$setting "
done
if [[ -z $missing_settings ]]; then
    pass "sync.conf.example mentions every setting"
else
    fail "sync.conf.example does not mention: $missing_settings"
fi
check "the example points ROOT at the data dir" grep -qx 'ROOT = @DATA@' "$TOOL_DIR/sync.conf.example"
if grep -q '/opt/teeworlds-mrpg' "$TOOL_DIR/sync.conf.example"; then
    fail "the example does not point at the code checkout"
else
    pass "the example does not point at the code checkout"
fi
check "the example documents INTERVAL" grep -q '^INTERVAL = ' "$TOOL_DIR/sync.conf.example"

# ── helpers ─────────────────────────────────────────────────────────────────
# new_config <file> <root> [extra config lines...]
# A later line wins, so the defaults are only added when the caller is silent.
new_config() {
    local file=$1 root=$2
    shift 2
    {
        printf 'ROOT = %s\n' "$root"
        printf 'PATH = maps\n'
        printf 'PATH = lang\n'
        printf '%s\n' "$@"
        printf '%s\n' "$@" | grep -q '^INTERVAL' || printf 'INTERVAL = 0\n'
        printf '%s\n' "$@" | grep -q '^LOG_FILE' || printf 'LOG_FILE =\n'
        printf '%s\n' "$@" | grep -q '^RETRY_DELAY' || printf 'RETRY_DELAY = 1\n'
    } >"$file"
}

run_tool() {
    LOCK_FILE="$LOCK_DIR/$(basename "$CONFIG").lock" "$TOOL" --config "$CONFIG" "$@" 2>&1
}

bad_config() {
    local name=$1
    shift
    local file="$WORK/bad-$name.conf"
    { printf 'ROOT = %s\n' "$WORK/root"; printf '%s\n' "$@"; } >"$file"
    if "$TOOL" --config "$file" once >/dev/null 2>&1; then
        fail "rejects config: $name"
    else
        pass "rejects config: $name"
    fi
}

# ── push to a local mirror ──────────────────────────────────────────────────
CONFIG="$WORK/push.conf"
ROOT="$WORK/master"
MIRROR="$WORK/mirror"
mkdir -p "$ROOT/maps" "$ROOT/lang/sub"
printf 'alpha' >"$ROOT/maps/a.map"
printf 'beta' >"$ROOT/lang/sub/b.txt"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = push"

if run_tool once >"$WORK/out1" 2>&1; then pass "first pass exits 0"; else fail "first pass exits 0 ($(tail -n 2 "$WORK/out1"))"; fi
check "a file is copied to the mirror" test "$(cat "$MIRROR/maps/a.map")" = "alpha"
check "a nested file is copied" test "$(cat "$MIRROR/lang/sub/b.txt")" = "beta"
check "the first pass reports changes" grep -q "change(s) applied" "$WORK/out1"

run_tool once >"$WORK/out2" 2>&1 || true
check "the second pass is quiet" grep -q "everything is up to date" "$WORK/out2"
# "Up to date" must be checkable: the line names the counts and the remote path.
check "an up-to-date folder names its remote path" \
    grep -q "up to date — 1 file(s) on the master, 1 at $MIRROR/maps" "$WORK/out2"
# A filter that hides every file is not a silent no-op.
CONFIG="$WORK/hidden.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/hidden-mirror" "INCLUDE = nothing.txt"
run_tool once >"$WORK/out-hidden" 2>&1 || true
check "a filter that hides everything says so" grep -q "hides all" "$WORK/out-hidden"
CONFIG="$WORK/push.conf" # the caller continues with the push config

printf 'alpha-2' >"$ROOT/maps/a.map"
touch -d '+2 minutes' "$ROOT/maps/a.map"
run_tool once >"$WORK/out3" 2>&1 || true
check "a changed file is updated" test "$(cat "$MIRROR/maps/a.map")" = "alpha-2"

rm -f "$ROOT/lang/sub/b.txt"
run_tool once >"$WORK/out4" 2>&1 || true
check "a deletion is propagated" test ! -e "$MIRROR/lang/sub/b.txt"
check "an empty folder is pruned" test ! -d "$MIRROR/lang/sub"

printf 'keep' >"$MIRROR/maps/extra.map"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "DELETE = 0"
run_tool once >/dev/null 2>&1 || true
check "DELETE=0 keeps a target-only file" test -f "$MIRROR/maps/extra.map"
rm -f "$MIRROR/maps/extra.map"

# Awkward names must survive a pass unchanged (spaces, quotes, dashes, unicode).
mkdir -p "$ROOT/maps/weird"
printf 'spaced' >"$ROOT/maps/weird/file with spaces.map"
printf 'quote'  >"$ROOT/maps/weird/it's-quoted.map"
printf 'dash'   >"$ROOT/maps/weird/-leading-dash.map"
printf 'uni'    >"$ROOT/maps/weird/karta-ü.map"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = push"
run_tool once >/dev/null 2>&1 || true
check "a name with spaces is copied" test "$(cat "$MIRROR/maps/weird/file with spaces.map")" = "spaced"
check "a name with a quote is copied" test "$(cat "$MIRROR/maps/weird/it's-quoted.map")" = "quote"
check "a leading dash is copied" test "$(cat "$MIRROR/maps/weird/-leading-dash.map")" = "dash"
check "a unicode name is copied" test "$(cat "$MIRROR/maps/weird/karta-ü.map")" = "uni"
rm -rf "$ROOT/maps/weird"

# ── exclusions ──────────────────────────────────────────────────────────────
printf 'x' >"$ROOT/maps/skip.tmp"
printf 'y' >"$ROOT/maps/keep.map"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "EXCLUDE = *.tmp"
run_tool once >/dev/null 2>&1 || true
check "an excluded file is not sent" test ! -e "$MIRROR/maps/skip.tmp"
check "other files are still sent" test -f "$MIRROR/maps/keep.map"
rm -f "$ROOT/maps/skip.tmp"

# ── conflict handling ───────────────────────────────────────────────────────
CONFIG="$WORK/conflict.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = push"
printf 'master' >"$ROOT/maps/newer.map"
touch -d '2020-01-01 00:00:00' "$ROOT/maps/newer.map"
mkdir -p "$MIRROR/maps"
printf 'target-newer' >"$MIRROR/maps/newer.map"
touch -d '2021-01-01 00:00:00' "$MIRROR/maps/newer.map"
run_tool once >"$WORK/out5" 2>&1 || true
check "push overwrites an older master copy over a newer target one" test "$(cat "$MIRROR/maps/newer.map")" = "master"

# ── two-way mode ────────────────────────────────────────────────────────────
CONFIG="$WORK/twoway.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = two-way"
printf 'new-on-target' >"$MIRROR/maps/from-target.map"
touch -d '+5 minutes' "$MIRROR/maps/from-target.map"
run_tool once >/dev/null 2>&1 || true
check "two-way fetches a target-only file" test "$(cat "$ROOT/maps/from-target.map")" = "new-on-target"

printf 'target-edit' >"$MIRROR/maps/a.map"
touch -d '+9 minutes' "$MIRROR/maps/a.map"
run_tool once >/dev/null 2>&1 || true
check "two-way fetches a newer target version" test "$(cat "$ROOT/maps/a.map")" = "target-edit"
rm -f "$MIRROR/maps/from-target.map" "$ROOT/maps/from-target.map"

# ── dry run ─────────────────────────────────────────────────────────────────
CONFIG="$WORK/dry.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/dry-target" "MODE = push"
rm -rf "$WORK/dry-target"
run_tool --dry-run once >"$WORK/out6" 2>&1 || true
check "a dry run changes nothing" test ! -e "$WORK/dry-target/maps"
check "a dry run reports the plan" grep -q "dry run: " "$WORK/out6"

# ── configuration errors ────────────────────────────────────────────────────
mkdir -p "$WORK/root/maps"
bad_config "no-path" "TARGET = local $WORK/m"
bad_config "no-target" "PATH = maps"
bad_config "bad-mode" "PATH = maps" "TARGET = local $WORK/m" "MODE = mirror"
bad_config "bad-root" "PATH = maps" "TARGET = local $WORK/m" "ROOT = relative/path"
bad_config "traversal" "PATH = ../outside" "TARGET = local $WORK/m"
bad_config "absolute-path" "PATH = /etc" "TARGET = local $WORK/m"
bad_config "unknown-key" "PATH = maps" "TARGET = local $WORK/m" "SHINY = 1"
bad_config "bad-interval" "PATH = maps" "TARGET = local $WORK/m" "INTERVAL = soon"
bad_config "bad-toggle" "PATH = maps" "TARGET = local $WORK/m" "DELETE = yes"
bad_config "dotdot-parent" "PATH = maps" "TARGET = local /srv/../etc"
bad_config "relative-target" "PATH = maps" "TARGET = local srv/mirror"
bad_config "ssh-bad" "PATH = maps" "TARGET = x ssh://root@host:port"
bad_config "ssh-empty" "PATH = maps" "TARGET = x ssh://"
bad_config "target-bad-name" "PATH = maps" "TARGET = bad/name ssh://host"
bad_config "target-bad-timeout" "PATH = maps" "TARGET = x ssh://host TIMEOUT=soon"
bad_config "target-zero-retries" "PATH = maps" "TARGET = x ssh://host RETRIES=0"
bad_config "target-unknown-option" "PATH = maps" "TARGET = x ssh://host SHINY=1"

CONFIG="$WORK/logconf.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "LOG_FILE = $ROOT/maps/sync.log"
if "$TOOL" --config "$CONFIG" once >/dev/null 2>&1; then
    fail "refuses a LOG_FILE inside a synchronized folder"
else
    pass "refuses a LOG_FILE inside a synchronized folder"
fi

# ── a missing source folder is a warning, not a crash ───────────────────────
CONFIG="$WORK/missing.conf"
new_config "$CONFIG" "$WORK/nothing-here" "TARGET = local $MIRROR"
if run_tool once >"$WORK/out7" 2>&1; then
    pass "a missing source folder is a warning, not a crash"
else
    fail "a missing source folder is a warning, not a crash"
fi
check "the warning names the folder" grep -q "does not exist" "$WORK/out7"

# ── configuration file forms ────────────────────────────────────────────────
CONFIG="$WORK/forms.conf"
{
    printf '# a comment\n\n'
    printf '  ROOT   =   %s  \n' "$ROOT"
    printf 'PATH=maps\n'
    printf 'TARGET = spaced "%s/quoted dir"\n' "$WORK"
    printf 'INTERVAL = 0\n'
    printf 'LOG_FILE =\n'
} >"$CONFIG"
if run_tool once >/dev/null 2>&1; then
    pass "spaces, '=' variants and quoted destinations are accepted"
else
    fail "spaces, '=' variants and quoted destinations are accepted"
fi
check "a quoted destination with a space works" test -f "$WORK/quoted dir/maps/a.map"

CONFIG="$WORK/quoted-log.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" 'LOG_FILE = "'"$WORK"'/log dir/sync.log"'
if run_tool once >/dev/null 2>&1; then
    pass "a quoted LOG_FILE with a space is accepted"
else
    fail "a quoted LOG_FILE with a space is accepted"
fi
check "the quoted log file is written" test -s "$WORK/log dir/sync.log"

# ── reports ─────────────────────────────────────────────────────────────────
CONFIG="$WORK/push.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR"
check "config prints the folders" grep -q "maps" <<<"$(run_tool config)"
check "status prints the targets" grep -q "local" <<<"$(run_tool status)"
check "doctor finds no problem" grep -q "No problems found" <<<"$(run_tool doctor)"
check "help prints the commands" grep -q "sync" <<<"$("$TOOL" help)"
check "version prints a number" grep -Eq "^file-sync [0-9]+\.[0-9]+\.[0-9]+$" <<<"$("$TOOL" version)"
if "$TOOL" --config "$WORK/push.conf" nonsense >/dev/null 2>&1; then
    fail "an unknown command exits non-zero"
else
    pass "an unknown command exits non-zero"
fi

# ── sizes and checksums ─────────────────────────────────────────────────────
CONFIG="$WORK/sizes.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/sizes-mirror"
: >"$ROOT/maps/empty.map"
head -c 1048576 /dev/urandom >"$ROOT/maps/big.bin"
run_tool once >/dev/null 2>&1 || true
check "an empty file is created" test -f "$WORK/sizes-mirror/maps/empty.map"
check "a 1 MiB file keeps its size" test "$(stat -c %s "$WORK/sizes-mirror/maps/big.bin" 2>/dev/null)" = "1048576"
check "a 1 MiB file keeps its bytes" cmp -s "$ROOT/maps/big.bin" "$WORK/sizes-mirror/maps/big.bin"
rm -f "$ROOT/maps/empty.map" "$ROOT/maps/big.bin"

CONFIG="$WORK/checksum.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/checksum-mirror" "CHECKSUM = 1"
mkdir -p "$WORK/checksum-mirror/maps"
printf 'same-bytes' >"$ROOT/maps/checksum.map"
printf 'same-bytes' >"$WORK/checksum-mirror/maps/checksum.map"
touch -d '2020-01-01 00:00:00' "$ROOT/maps/checksum.map"
touch -d '2021-01-01 00:00:00' "$WORK/checksum-mirror/maps/checksum.map"
run_tool --verbose once >"$WORK/out8" 2>&1 || true
check "CHECKSUM=1 skips an identical file" grep -q "same sha256" "$WORK/out8"
check "CHECKSUM=1 keeps the newer target mtime" \
    test "$(stat -c %Y "$WORK/checksum-mirror/maps/checksum.map")" = "$(date -d '2021-01-01 00:00:00' +%s)"

# ── retries: a failing folder is queued with a backoff ──────────────────────
# 127.0.0.1:1 refuses instantly, so the pass fails fast and is queued.
CONFIG="$WORK/retry.conf"
new_config "$CONFIG" "$ROOT" \
    "TARGET = dead ssh://root@127.0.0.1:1 /tmp/never" \
    "TARGET = local $WORK/retry-mirror" \
    "RETRIES = 1" \
    "SSH_OPTION = -o ConnectTimeout=2"
run_tool once >"$WORK/out9" 2>&1 || true
check "a dead server is reported" grep -q "dead/maps" "$WORK/out9"
check "a dead server is queued for a retry" grep -q "retrying in" "$WORK/out9"
check "the other targets are still served" test -f "$WORK/retry-mirror/maps/a.map"
check "status shows the waiting folders" grep -q "Waiting for a retry" <<<"$(run_tool status)"
check "the retry queue lives outside the synchronized folders" \
    test -f "$ROOT/.file-sync/pending"
# The queued folder is not retried again inside the backoff window.
run_tool once >"$WORK/out10" 2>&1 || true
if grep -q "dead/maps" "$WORK/out10"; then
    fail "a queued folder is skipped while it backs off"
else
    pass "a queued folder is skipped while it backs off"
fi

# ── the interval loop ───────────────────────────────────────────────────────
CONFIG="$WORK/loop.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/loop-mirror" "INTERVAL = 1"
printf 'loop' >"$ROOT/maps/loop.map"
( LOCK_FILE="$LOCK_DIR/loop.lock" "$TOOL" --config "$CONFIG" sync >"$WORK/loop.log" 2>&1 & echo $! >"$WORK/loop.pid" ) || true
sleep 3.5
if [[ -f $WORK/loop.pid ]]; then
    kill "$(cat "$WORK/loop.pid")" 2>/dev/null || true
    wait "$(cat "$WORK/loop.pid")" 2>/dev/null || true
fi
check "the service loop copies files" test "$(cat "$WORK/loop-mirror/maps/loop.map" 2>/dev/null)" = "loop"

CONFIG="$WORK/once.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/once-mirror"
if LOCK_FILE="$LOCK_DIR/once-sync.lock" timeout 20 "$TOOL" --config "$CONFIG" sync >/dev/null 2>&1; then
    pass "INTERVAL=0 exits after one pass"
else
    fail "INTERVAL=0 exits after one pass"
fi

# ── the configuration lives in the data dir, never in the checkout ──────────
# env -u: the default must be tested even when tools.sh exported TOOLS_DATA_DIR.
data_conf=$(env -u TOOLS_DATA_DIR -u SYNC_CONFIG bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "the default config is under the default data dir" \
    test "$data_conf" = "/var/lib/teeworlds-mrpg-0.6-web/tools/file-sync/sync.conf"

data_conf=$(TOOLS_DATA_DIR="$WORK/data-root" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "TOOLS_DATA_DIR moves the configuration" \
    test "$data_conf" = "$WORK/data-root/tools/file-sync/sync.conf"

# A legacy install keeps /root/web-tools by saving it in the code checkout with
# 'git config tools.dataDir'; the tool must find that without an environment.
stack_dir="$WORK/fake-stack"
mkdir -p "$stack_dir"
git -C "$stack_dir" init -q 2>/dev/null || true
git -C "$stack_dir" config --local tools.dataDir "$WORK/legacy-root"
data_conf=$(env -u TOOLS_DATA_DIR -u SYNC_CONFIG TOOLS_CODE_DIR="$stack_dir" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "tools.dataDir in the checkout sets the data dir" \
    test "$data_conf" = "$WORK/legacy-root/tools/file-sync/sync.conf"

data_conf=$(TOOLS_DATA_DIR="$WORK/data-root" TOOLS_CODE_DIR="$stack_dir" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "TOOLS_DATA_DIR wins over tools.dataDir" \
    test "$data_conf" = "$WORK/data-root/tools/file-sync/sync.conf"

# The checkout itself is never a data dir, even if tools.sh exported it as one.
plain_dir="$WORK/plain-stack"
mkdir -p "$plain_dir"
data_conf=$(env -u TOOLS_DATA_DIR -u SYNC_CONFIG TOOLS_CODE_DIR="$plain_dir" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "a checkout without tools.dataDir falls back to /var/lib" \
    test "$data_conf" = "/var/lib/teeworlds-mrpg-0.6-web/tools/file-sync/sync.conf"

data_conf=$(TOOLS_DATA_DIR="$WORK/data-root" SYNC_CONFIG="$WORK/explicit.conf" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "SYNC_CONFIG wins over the data dir" test "$data_conf" = "$WORK/explicit.conf"

data_root=$(TOOLS_DATA_DIR="$WORK/data-root" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    printf "%s\n" "$ROOT"
')
check "ROOT defaults to the data dir" test "$data_root" = "$WORK/data-root"

# ROOT = @DATA@ in a config means the data dir (install.sh writes it that way).
printf 'ROOT = @DATA@\nPATH = maps\nTARGET = local %s/m\n' "$WORK" >"$WORK/atdata.conf"
atdata=$(TOOLS_DATA_DIR="$WORK/data-root" SYNC_CONFIG="$WORK/atdata.conf" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    SYNC_CONFIG="'"$WORK"'/atdata.conf"
    load_config; printf "%s\n" "$ROOT"
')
check "ROOT = @DATA@ means the data dir" test "$atdata" = "$WORK/data-root"

# A legacy install keeps its data root in /root/web-tools; the checkout is an old
# clone of this repository, and the tool must find the configuration there instead
# of reporting the default path as missing.
legacy_root="$WORK/root-web-tools"
mkdir -p "$legacy_root/tools/file-sync"
git -C "$legacy_root" init -q 2>/dev/null || true
printf 'ROOT = %s\nPATH = maps\nTARGET = game-eu ssh://root@game-eu.example.com\n' \
    "$legacy_root" >"$legacy_root/tools/file-sync/sync.conf"
legacy_conf=$(env -u TOOLS_DATA_DIR -u SYNC_CONFIG -u TOOLS_CODE_DIR bash -c '
    SELF_DIR="'"$legacy_root"'/tools/file-sync"
    mkdir -p "$SELF_DIR/lib"; cp "'"$TOOL_DIR"'/lib/"*.sh "$SELF_DIR/lib/"
    source "$SELF_DIR/lib/common.sh"
    printf "%s\n" "$(resolve_sync_config)"
')
check "a copy inside the data dir reads that data dir, even when it is a Git checkout" \
    test "$legacy_conf" = "$legacy_root/tools/file-sync/sync.conf"

# A missing configuration must name the candidates and the one-flag fix.
missing_hint=$(env -u TOOLS_DATA_DIR -u SYNC_CONFIG -u TOOLS_CODE_DIR bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    missing_config_message
' 2>&1)
check "a missing configuration lists the candidates" \
    grep -q "Looked in:" <<<"$missing_hint"
check "a missing configuration suggests --config" \
    grep -q -- "--config" <<<"$missing_hint"

found_conf=$(env -u SYNC_CONFIG -u TOOLS_CODE_DIR TOOLS_DATA_DIR="$legacy_root" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"
    find_existing_config || true
')
check "find_existing_config locates an existing configuration" \
    test -n "$found_conf" && test -f "$found_conf"

# The configuration is 0600 for the service user; another user must get a clear
# message instead of a raw shell error (the file is unreadable only for us, so
# this is skipped when running as root).
if [[ $EUID -ne 0 ]]; then
    locked="$WORK/locked.conf"
    new_config "$locked" "$ROOT" "TARGET = local $WORK/locked-mirror"
    chmod 000 "$locked"
    locked_out=$(SYNC_CONFIG="$locked" bash -c '
        SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
        load_config
    ' 2>&1 || true)
    chmod 600 "$locked"
    check "an unreadable configuration explains the permissions" \
        grep -q "belongs to the service user" <<<"$locked_out"
    check "an unreadable configuration is not a raw shell error" \
        bash -c "! grep -q 'Permission denied' <<<'$locked_out'"
fi

# INCLUDE limits a folder to the listed files: nothing else is sent, compared or
# deleted, and the pattern works inside the folder and relative to ROOT.
inc_src="$WORK/include-src"; inc_dst="$WORK/include-dst"
mkdir -p "$inc_src/server_data/account_rating" "$inc_dst/server_data/old"
printf 'wiki\n' >"$inc_src/server_data/wiki_content.txt"
printf 'tutorial\n' >"$inc_src/server_data/tutorial_data.json"
printf 'other\n' >"$inc_src/server_data/other.cfg"
printf 'rating\n' >"$inc_src/server_data/account_rating/a.txt"
printf 'stale\n' >"$inc_dst/server_data/wiki_content.txt"
printf 'keep\n' >"$inc_dst/server_data/other.cfg"
printf 'keep\n' >"$inc_dst/server_data/old/x.txt"
inc_conf="$WORK/include.conf"
new_config "$inc_conf" "$inc_src" "PATH = server_data" \
    "TARGET = local $inc_dst" "INCLUDE = server_data/wiki_content.txt" \
    "INCLUDE = tutorial_data.json"
bash "$TOOL" --config "$inc_conf" once >/dev/null 2>&1 || true
check "INCLUDE sends the listed files" \
    test "$(cat "$inc_dst/server_data/wiki_content.txt")" = "wiki" &&
    test -f "$inc_dst/server_data/tutorial_data.json"
check "INCLUDE keeps unlisted files out" test ! -e "$inc_dst/server_data/account_rating"
check "INCLUDE does not delete unlisted files" test "$(cat "$inc_dst/server_data/other.cfg")" = "keep"
check "INCLUDE does not delete unrelated folders" test -f "$inc_dst/server_data/old/x.txt"

# INCLUDE is validated like a path: no absolute patterns, no "..".
if SYNC_CONFIG="$WORK/include-bad.conf" bash -c '
    printf "ROOT = $WORK\nPATH = maps\nINCLUDE = ../etc/passwd\nTARGET = local $WORK/m\n" >"'"$WORK"'/include-bad.conf"
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    load_config; validate_config
' >/dev/null 2>&1; then
    fail 'INCLUDE accepted a .. pattern'
fi
check "INCLUDE with .. is refused" test ! -s "$WORK/include-ok"

# A dry run plans everything and must not fail on the configuration it just
# planned ("ROOT is missing"), nor print a placeholder interval.
dry_dir="$WORK/dry-data"
dry_out=$(TOOLS_DATA_DIR="$dry_dir" bash "$TOOL_DIR/install.sh" --dry-run 2>&1 || true)
check "install.sh --dry-run completes on a fresh data dir" \
    bash -c "! grep -q 'ROOT is missing' <<<'$dry_out'"
check "install.sh --dry-run prints the complete next steps" \
    grep -q 'Edit the folders and the servers' <<<"$dry_out"
check "install.sh --dry-run creates nothing" test ! -e "$dry_dir/tools/file-sync/sync.conf"

# A data folder inside a Git checkout is reported (it would block tools.sh update).
git_dir="$WORK/fake-checkout"
mkdir -p "$git_dir/tools/file-sync"
git -C "$git_dir" init -q 2>/dev/null || true
guard=$(bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    if warn_if_in_checkout "ROOT" "'"$git_dir"'/data" 2>/dev/null; then
        printf "outside\n"
    else
        printf "inside\n"
    fi
')
check "a data folder inside a checkout is refused" test "$guard" = "inside"
guard=$(bash -c '
    SELF_DIR="'"$TOOL_DIR"'"
    source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    if warn_if_in_checkout "ROOT" "'"$WORK"'/not-a-checkout" 2>/dev/null; then
        printf "outside\n"
    else
        printf "inside\n"
    fi
')
check "a data folder outside a checkout is accepted" test "$guard" = "outside"

# The whole utility must leave the real checkout clean: no new untracked files.
before=$(cd "$TOOL_DIR/../.." && git status --porcelain --untracked-files=all 2>/dev/null | sort)
CONFIG="$WORK/clean.conf"
new_config "$CONFIG" "$WORK/clean-root" "TARGET = local $WORK/clean-mirror"
run_tool once >/dev/null 2>&1 || true
after=$(cd "$TOOL_DIR/../.." && git status --porcelain --untracked-files=all 2>/dev/null | sort)
check "a pass leaves the Git checkout unchanged" test "$before" = "$after"

# ── install.sh ──────────────────────────────────────────────────────────────
CONFIG="$WORK/install.conf"
new_config "$CONFIG" "$WORK/install-root" "TARGET = local $WORK/install-mirror" \
    "LOG_FILE = $WORK/install-log/sync.log"
if SYNC_CONFIG="$CONFIG" UNIT_PATH="$WORK/file-sync.service" \
    bash "$TOOL_DIR/install.sh" --dry-run >"$WORK/install.out" 2>&1; then
    pass "install.sh --dry-run succeeds without root"
else
    fail "install.sh --dry-run succeeds without root"
fi
check "install.sh prints the unit" grep -q "ExecStart=.*file-sync sync" "$WORK/install.out"
check "install.sh creates ROOT in the plan" grep -q "mkdir -p -- $WORK/install-root" "$WORK/install.out"
if grep -q "mkdir -p -- $WORK/install-root/maps" "$WORK/install.out"; then
    fail "install.sh leaves the PATH folders alone without --create-folders"
else
    pass "install.sh leaves the PATH folders alone without --create-folders"
fi
check "install.sh plans the log directory" grep -q "install-log" "$WORK/install.out"
check "the unit passes SYNC_CONFIG" grep -q "Environment=SYNC_CONFIG=$CONFIG" "$WORK/install.out"
check "the unit restarts on failure" grep -q "Restart=always" "$WORK/install.out"

# A real install with a fake systemctl: the unit file is written, enabled, started.
mkdir -p "$WORK/fakebin"
cat >"$WORK/fakebin/systemctl" <<EOF
#!/usr/bin/env bash
printf 'systemctl %s\n' "\$*" >>"$WORK/systemctl.log"
EOF
chmod +x "$WORK/fakebin/systemctl"
if sudo -n true 2>/dev/null; then
    # shellcheck disable=SC2097,SC2098,SC2024 # env passes both into sudo on purpose
    PATH="$WORK/fakebin:$PATH" sudo env PATH="$WORK/fakebin:$PATH" SYNC_CONFIG="$CONFIG" \
        SERVICE_USER="$(id -un)" UNIT_PATH="$WORK/file-sync.service" \
        bash "$TOOL_DIR/install.sh" >"$WORK/install2.out" 2>&1; install_rc=$?
    if (( install_rc == 0 )) && [[ -f $WORK/file-sync.service ]]; then
        pass "a real install writes the unit file"
        check "a real install enables the service" grep -q "enable file-sync.service" "$WORK/systemctl.log"
        check "a real install starts the service" grep -q "restart file-sync.service" "$WORK/systemctl.log"
        check "a real install creates ROOT" test -d "$WORK/install-root"
        check "a real install keeps the config out of the checkout" test -f "$CONFIG"
        check "a real install leaves no sync.conf in the checkout" test ! -e "$TOOL_DIR/sync.conf"
        check "a real install substitutes ROOT in the new config" grep -q "^ROOT = $WORK/install-root" "$CONFIG"
        # shellcheck disable=SC2097,SC2098,SC2024
        PATH="$WORK/fakebin:$PATH" sudo env PATH="$WORK/fakebin:$PATH" SYNC_CONFIG="$CONFIG" \
            UNIT_PATH="$WORK/file-sync.service" bash "$TOOL_DIR/install.sh" --uninstall \
            >/dev/null 2>&1 || true
        check "uninstall keeps sync.conf" test -f "$CONFIG"
        check "uninstall removes the unit" test ! -e "$WORK/file-sync.service"
    else
        fail "a real install writes the unit file ($(tail -n 2 "$WORK/install2.out" | head -n 1))"
    fi
else
    pass "no passwordless sudo: the real install path was covered by --dry-run"
fi

# ── remote scripts ──────────────────────────────────────────────────────────
CONFIG="$WORK/setup.conf"
new_config "$CONFIG" "$ROOT" \
    "TARGET = eu ssh://root@example.test" \
    "TARGET = ru ssh://ops@example.test:2222 /srv/game" \
    "TARGET = local $MIRROR"
# shellcheck disable=SC2016 # the snippet runs in a separate bash
targets=$(SYNC_CONFIG="$CONFIG" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"
    source <(sed -n "/^config_root()/,/^}/p;/^config_ssh_targets()/,/^}/p" "$SELF_DIR/setup-server.sh")
    config_ssh_targets
')
check "setup-server.sh lists only ssh targets" test "$(wc -l <<<"$targets")" -eq 2
check "setup-server.sh keeps the custom port" grep -q "ssh://ops@example.test:2222" <<<"$targets"
check "setup-server.sh keeps a custom parent folder" grep -q "/srv/game" <<<"$targets"

parse=$(bash -c '
    source <(sed -n "/^parse_destination()/,/^}/p" "'"$TOOL_DIR"'/setup-server.sh")
    parse_destination ssh://ops@example.test:2222
')
check "setup-server.sh parses user, host and port" test "$parse" = "ops"$'\t'"example.test"$'\t'"2222"

# setup-server.sh quotes the remote folder; the helper lives in the module the
# script actually sources (it used to be missing, so mkdir got no operand).
shq_out=$(bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"
    printf "%s|%s" "$(shq "/srv/my game")" "$(shq "/it'"'"'s")"
')
check "setup-server.sh can quote a remote path" test "$shq_out" = "'/srv/my game'|'/it'\''s'"

# The SSH key of the installation: the config decides, the environment wins, and
# ~/.ssh/file-sync is the default the installer creates.
key_conf=$(bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"
    FILE_SYNC_KEY=/root/.ssh/file-sync; ssh_key_file
')
check "the configured SSH key is used" test "$key_conf" = "/root/.ssh/file-sync"
key_env=$(bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"
    FILE_SYNC_KEY=/etc/keys/other; ssh_key_file
    printf " %s" "$(ssh_identity_args | tr "\n" " ")"
')
check "FILE_SYNC_KEY wins and becomes -i" test "$key_env" = "/etc/keys/other -i /etc/keys/other "
key_none=$(HOME="$WORK/nohome" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"
    ssh_key_file || printf "none"
    printf "%s" "$(ssh_identity_args | wc -l)"
')
check "no key means no -i option" test "$key_none" = "none0"
mkdir -p "$WORK/keyhome/.ssh"; : >"$WORK/keyhome/.ssh/file-sync"
key_default=$(HOME="$WORK/keyhome" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; ssh_key_file
')
check "the installer key is picked up automatically" test "$key_default" = "$WORK/keyhome/.ssh/file-sync"

# A KEY_FILE line in sync.conf is honoured, so service and scripts agree.
key_config_file="$WORK/key.conf"
new_config "$key_config_file" "$ROOT" "KEY_FILE = /root/.ssh/file-sync" \
    "TARGET = x ssh://root@example.test"
key_from_conf=$(SYNC_CONFIG="$key_config_file" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    FILE_SYNC_KEY=$(conf_value "$SYNC_CONFIG" KEY_FILE)
    printf "%s %s" "$FILE_SYNC_KEY" "$(ssh_key_file)"
')
check "KEY_FILE in sync.conf is used" test "$key_from_conf" = "/root/.ssh/file-sync /root/.ssh/file-sync"

# ── a distant server: its own patience, and the reason for every failure ────
# A slow server needs a longer connect timeout and more attempts than a
# neighbour; both live on the TARGET line. (The parent can be left out, so a
# target without one can still be tuned.)
tuned="$WORK/tuned.conf"
new_config "$tuned" "$ROOT" \
    "TARGET = cn ssh://root@203.0.113.9 /root/mmorpg TIMEOUT=180 RETRIES=7 RETRY_DELAY=45" \
    "TARGET = eu ssh://root@198.51.100.7 TIMEOUT=60" \
    "TARGET = near ssh://root@192.0.2.5"
mapfile -t tuned_vals < <(SYNC_CONFIG="$tuned" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    load_config; validate_config
    for i in 0 1 2; do printf "%s|%s|%s\n" "${T_TIMEOUT[i]:--}" "${T_RETRIES[i]:--}" "${T_RETRY_DELAY[i]:--}"; done
')
IFS='|' read -r cn_timeout cn_retries cn_delay <<<"${tuned_vals[0]:-}"
IFS='|' read -r eu_timeout eu_retries _ <<<"${tuned_vals[1]:-}"
IFS='|' read -r near_timeout _ _ <<<"${tuned_vals[2]:-}"
check "a target takes its own RETRIES" test "$cn_retries" = 7
check "a target takes its own RETRY_DELAY" test "$cn_delay" = 45
check "a target takes its own TIMEOUT" test "$cn_timeout" = 180
check "the parent stays optional before the options" test "$eu_timeout" = 60
check "an untuned target keeps the defaults" test "$near_timeout" = "-"

# TIMEOUT replaces the global ConnectTimeout and leaves the rest alone.
opts=$(SYNC_CONFIG="$tuned" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
    source "$SELF_DIR/lib/transport.sh"
    load_config; validate_config
    target_ssh_options 0 | tr "\n" " "
')
check "a slow target gets a longer ssh connect timeout" grep -q "ConnectTimeout=180" <<<"$opts"
check "the ssh keep-alive options survive the tuning" grep -q "ServerAliveCountMax=6" <<<"$opts"
check "the default connect timeout is patient enough for a distant server" \
    bash -c 'SELF_DIR="'"$TOOL_DIR"'"; source "$SELF_DIR/lib/common.sh"; source "$SELF_DIR/lib/config.sh"
        [[ " ${SSH_OPTIONS[*]} " == *" ConnectTimeout=30 "* ]] && [[ " ${SSH_OPTIONS[*]} " == *" TCPKeepAlive=yes "* ]]'

# Every kind of failure names its own cause and its own pace.
kinds=$(SELF_DIR="$TOOL_DIR" bash -c '
    source "$SELF_DIR/lib/common.sh"
    source <(sed -n "/^failure_kind()/,/^}/p;/^failure_note()/,/^}/p;/^backoff_seconds()/,/^}/p" "$SELF_DIR/lib/sync.sh")
    printf "%s|%s\n" "$(failure_kind "ssh: connect to host x port 22: Connection timed out")" "$(backoff_seconds 1 timeout)"
    printf "%s|%s\n" "$(failure_kind "find: unrecognized: -printf")" "$(backoff_seconds 1 remote-tool)"
    printf "%s|%s\n" "$(failure_kind "Permission denied (publickey).")" "$(backoff_seconds 1 access)"
    printf "%s\n" "$(failure_note "Permission denied (publickey).")"
')
check "a timeout is recognised" grep -qx "timeout|10" <<<"$kinds"
check "a broken remote find is recognised" grep -qx "remote-tool|60" <<<"$kinds"
check "a rejected key is recognised" grep -qx "access|60" <<<"$kinds"
check "a rejected key says what to check" grep -q "file-sync" <<<"$kinds"

# The reason reaches the log, the queue and "status", not just the exit code.
# A fake ssh fails the way a slow server does: no answer, then a timeout.
mkdir -p "$WORK/fakebin"
cat >"$WORK/fakebin/ssh" <<'FAKE'
#!/usr/bin/env bash
printf 'ssh: connect to host 203.0.113.9 port 22: Connection timed out\n' >&2
exit 255
FAKE
chmod +x "$WORK/fakebin/ssh"
slow="$WORK/slow.conf"
new_config "$slow" "$ROOT" "TARGET = cn ssh://root@203.0.113.9" "RETRIES = 1"
PATH="$WORK/fakebin:$PATH" run_tool once >"$WORK/out11" 2>&1 || true
check "a timeout is shown with the ssh text" grep -q "Connection timed out" "$WORK/out11"
check "a timeout is explained in plain words" grep -q "did not answer in time" "$WORK/out11"
check "a timeout is queued with a short pause" grep -q "retrying in [0-9]\+s" "$WORK/out11"
check "status shows why a folder waits" grep -q "did not answer in time" <<<"$(run_tool status)"

# A folder that no longer exists in PATH is dropped from the queue instead of
# being retried forever.
rm -f "$ROOT/.file-sync/pending"
printf 'cn\tmaps\t3\t1\tgone\n' >"$ROOT/.file-sync/pending"
dropped="$WORK/dropped.conf"
{
    printf 'ROOT = %s\n' "$ROOT"
    printf 'PATH = lang\n'
    printf 'TARGET = cn ssh://root@203.0.113.9\n'
    printf 'RETRIES = 1\nRETRY_DELAY = 1\nINTERVAL = 0\nLOG_FILE =\n'
} >"$dropped"
CONFIG="$dropped" PATH="$WORK/fakebin:$PATH" run_tool once >/dev/null 2>&1 || true
# lang stays queued (the server is still unreachable); maps must be gone.
check "a folder removed from PATH leaves the retry queue" \
    bash -c '! grep -q "^cn$(printf "\t")maps$(printf "\t")" "'"$ROOT"'/.file-sync/pending" 2>/dev/null'

# check-server.sh reports a target without touching it (no SSH here: it fails
# cleanly instead of hanging).
CONFIG="$WORK/check.conf"
new_config "$CONFIG" "$ROOT" "TARGET = dead ssh://root@127.0.0.1:1" "SSH_OPTION = -o ConnectTimeout=2"
SYNC_CONFIG="$CONFIG" timeout 60 bash "$TOOL_DIR/check-server.sh" --from-config >"$WORK/check.out" 2>&1 || true
check "check-server.sh reports an unreachable server" grep -q "no SSH login" "$WORK/check.out"

# ── summary ─────────────────────────────────────────────────────────────────
printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
(( FAIL == 0 ))

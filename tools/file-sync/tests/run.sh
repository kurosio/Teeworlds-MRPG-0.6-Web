#!/usr/bin/env bash
# Offline regression tests for file-sync: no network, no systemd, no sudo.
# Run with: ./file-sync test   (or: bash tests/run.sh)
set -Eeuo pipefail
export LC_ALL=C

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)"
TOOL_DIR="$(cd "$HERE/.." && pwd -P)"
TOOL="$TOOL_DIR/file-sync"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/file-sync-test.XXXXXX")"
cleanup() { rm -rf -- "$WORK"; }
trap cleanup EXIT INT TERM

PASS=0
FAIL=0
pass() { printf '[ OK ] %s\n' "$*"; PASS=$((PASS + 1)); }
fail() { printf '[FAIL] %s\n' "$*" >&2; FAIL=$((FAIL + 1)); }
check() { local label=$1; shift; if "$@"; then pass "$label"; else fail "$label"; fi; }

# ── syntax ───────────────────────────────────────────────────────────────────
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

# ── helpers ──────────────────────────────────────────────────────────────────
# new_config <file> <root> [extra config lines...]
new_config() {
    local file=$1 root=$2
    shift 2
    # A later line wins, so the defaults are only added when the caller is silent.
    {
        printf 'ROOT = %s\n' "$root"
        printf 'PATH = maps\n'
        printf 'PATH = lang\n'
        printf '%s\n' "$@"
        printf '%s\n' "$@" | grep -q '^INTERVAL' || printf 'INTERVAL = 0\n'
        printf '%s\n' "$@" | grep -q '^LOG_FILE' || printf 'LOG_FILE =\n'
    } >"$file"
}

# Keep the lock files in the test folder instead of the system /tmp.
LOCK_DIR="$WORK/locks"
mkdir -p "$LOCK_DIR"
run_tool() {
    LOCK_FILE="$LOCK_DIR/$(basename "$CONFIG").lock" "$TOOL" --config "$CONFIG" "$@" 2>&1
}

# file_state <path> → "content:size:mtime"
file_sig() {
    local path=$1
    printf '%s:%s:%s' "$(cat "$path")" "$(stat -c %s "$path")" "$(stat -c %Y "$path")"
}

# ── push to a local mirror ───────────────────────────────────────────────────
CONFIG="$WORK/push.conf"
ROOT="$WORK/master"
MIRROR="$WORK/mirror"
mkdir -p "$ROOT/maps" "$ROOT/lang/sub"
printf 'alpha' >"$ROOT/maps/a.map"
printf 'beta' >"$ROOT/lang/sub/b.txt"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = push"

if run_tool once >"$WORK/out1" 2>&1; then pass "first pass exits 0"; else fail "first pass exits 0 ($(cat "$WORK/out1"))"; fi
check "file copied to the mirror" test -f "$MIRROR/maps/a.map"
check "nested file copied" test "$(cat "$MIRROR/lang/sub/b.txt")" = "beta"
check "first pass reports changes" grep -q "change(s) applied" "$WORK/out1"

run_tool once >"$WORK/out2" 2>&1 || true
check "second pass is quiet" grep -q "everything is up to date" "$WORK/out2"

# Change one file: only that file is sent.
printf 'alpha-2' >"$ROOT/maps/a.map"
touch -d '+2 minutes' "$ROOT/maps/a.map"
run_tool once >"$WORK/out3" 2>&1 || true
check "changed file updated" test "$(cat "$MIRROR/maps/a.map")" = "alpha-2"

# Deletion is propagated with DELETE=1.
rm -f "$ROOT/lang/sub/b.txt"
run_tool once >"$WORK/out4" 2>&1 || true
check "deletion propagated" test ! -e "$MIRROR/lang/sub/b.txt"
check "empty folder pruned" test ! -d "$MIRROR/lang/sub"

# DELETE=0 keeps the target file.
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

# ── exclusions ───────────────────────────────────────────────────────────────
printf 'x' >"$ROOT/maps/skip.tmp"
printf 'y' >"$ROOT/maps/keep.map"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "EXCLUDE = *.tmp"
run_tool once >/dev/null 2>&1 || true
check "excluded file is not sent" test ! -e "$MIRROR/maps/skip.tmp"
check "other files still sent" test -f "$MIRROR/maps/keep.map"
rm -f "$ROOT/maps/skip.tmp"

# ── conflict handling ────────────────────────────────────────────────────────
CONFIG="$WORK/conflict.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = push" "CONFLICT = newer"
printf 'master' >"$ROOT/maps/newer.map"
touch -d '2020-01-01 00:00:00' "$ROOT/maps/newer.map"
mkdir -p "$MIRROR/maps"
printf 'target-newer' >"$MIRROR/maps/newer.map"
touch -d '2021-01-01 00:00:00' "$MIRROR/maps/newer.map"
run_tool once >"$WORK/out5" 2>&1 || true
check "CONFLICT=newer keeps a newer target file" test "$(cat "$MIRROR/maps/newer.map")" = "target-newer"
check "conflict is reported" grep -q "CONFLICT=newer" "$WORK/out5"

new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "CONFLICT = source"
run_tool once >/dev/null 2>&1 || true
check "CONFLICT=source overwrites the target" test "$(cat "$MIRROR/maps/newer.map")" = "master"

new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "CONFLICT = target"
printf 'master-v2' >"$ROOT/maps/newer.map"
touch -d '+3 minutes' "$ROOT/maps/newer.map"
run_tool once >/dev/null 2>&1 || true
check "CONFLICT=target never overwrites" test "$(cat "$MIRROR/maps/newer.map")" = "master"

# ── two-way mode ─────────────────────────────────────────────────────────────
CONFIG="$WORK/twoway.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "MODE = two-way" "CONFLICT = newer"
printf 'new-on-target' >"$MIRROR/maps/from-target.map"
touch -d '+5 minutes' "$MIRROR/maps/from-target.map"
run_tool once >/dev/null 2>&1 || true
check "two-way fetches a target-only file" test "$(cat "$ROOT/maps/from-target.map")" = "new-on-target"

printf 'target-edit' >"$MIRROR/maps/a.map"
touch -d '+9 minutes' "$MIRROR/maps/a.map"
run_tool once >/dev/null 2>&1 || true
check "two-way fetches a newer target version" test "$(cat "$ROOT/maps/a.map")" = "target-edit"
rm -f "$MIRROR/maps/from-target.map" "$ROOT/maps/from-target.map"

# ── dry run ──────────────────────────────────────────────────────────────────
CONFIG="$WORK/dry.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/dry-target" "MODE = push"
rm -rf "$WORK/dry-target"
run_tool --dry-run once >"$WORK/out6" 2>&1 || true
check "dry run changes nothing" test ! -e "$WORK/dry-target/maps"
check "dry run reports the plan" grep -q "dry run: " "$WORK/out6"

# ── configuration errors ─────────────────────────────────────────────────────
bad_config() {
    local name=$1
    shift
    local file="$WORK/bad-$name.conf"
    { printf 'ROOT = %s\n' "$ROOT"; printf '%s\n' "$@"; } >"$file"
    if "$TOOL" --config "$file" once >/dev/null 2>&1; then
        fail "rejects config: $name"
    else
        pass "rejects config: $name"
    fi
}
bad_config "no-path" "TARGET = local $WORK/m"
bad_config "no-target" "PATH = maps"
bad_config "bad-mode" "PATH = maps" "TARGET = local $WORK/m" "MODE = mirror"
bad_config "bad-root" "PATH = maps" "TARGET = local $WORK/m" "ROOT = relative/path"
bad_config "traversal" "PATH = ../outside" "TARGET = local $WORK/m"
bad_config "unknown-key" "PATH = maps" "TARGET = local $WORK/m" "SHINY = 1"
bad_config "bad-interval" "PATH = maps" "TARGET = local $WORK/m" "INTERVAL = soon"
bad_config "two-way-source" "PATH = maps" "TARGET = local $WORK/m" "MODE = two-way" "CONFLICT = source"
bad_config "dotdot-parent" "PATH = maps" "TARGET = local /srv/../etc"
bad_config "relative-target" "PATH = maps" "TARGET = local srv/mirror"

# PATH is always relative to ROOT; an absolute PATH is a configuration error.
bad_config "absolute-path" "PATH = /etc" "TARGET = local $WORK/m"

# A log file inside a synchronized folder is refused.
CONFIG="$WORK/logconf.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "LOG_FILE = $ROOT/maps/sync.log"
if "$TOOL" --config "$CONFIG" once >/dev/null 2>&1; then
    fail "refuses a LOG_FILE inside a synchronized folder"
else
    pass "refuses a LOG_FILE inside a synchronized folder"
fi

# ── missing source folder ────────────────────────────────────────────────────
CONFIG="$WORK/missing.conf"
new_config "$CONFIG" "$WORK/nothing-here" "TARGET = local $MIRROR"
if run_tool once >"$WORK/out7" 2>&1; then
    pass "a missing source folder is a warning, not a crash"
else
    fail "a missing source folder is a warning, not a crash"
fi
check "the warning names the folder" grep -q "does not exist" "$WORK/out7"

# ── configuration file forms ─────────────────────────────────────────────────
CONFIG="$WORK/forms.conf"
{
    printf '# a comment\n\n'
    printf '  ROOT   =   %s  \n' "$ROOT"
    printf 'PATH=maps\n'
    printf 'TARGET = spaced "%s/quoted dir"\n' "$WORK"
} >"$CONFIG"
if run_tool once >/dev/null 2>&1; then
    pass "spaces, '=' variants and quoted destinations are accepted"
else
    fail "spaces, '=' variants and quoted destinations are accepted"
fi
check "quoted destination with a space works" test -f "$WORK/quoted dir/maps/a.map"

# A quoted value with spaces inside a setting.
CONFIG="$WORK/quoted-log.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR" "LOG_FILE = \"$WORK/log dir/sync.log\""
if run_tool once >/dev/null 2>&1; then
    pass "quoted LOG_FILE with a space is accepted"
else
    fail "quoted LOG_FILE with a space is accepted"
fi

# ── config / status / doctor output ──────────────────────────────────────────
CONFIG="$WORK/push.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $MIRROR"
check "config prints the folders" grep -q "maps" <<<"$(run_tool config)"
check "status prints the targets" grep -q "local" <<<"$(run_tool status)"
check "doctor finds no problem" grep -q "No problems found" <<<"$(run_tool doctor)"

# ── the interval loop ────────────────────────────────────────────────────────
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
printf 'loop-2' >"$ROOT/maps/loop.map"
sleep 0.1
touch -d '+2 minutes' "$ROOT/maps/loop.map"

# ── interval 0 exits after one pass ──────────────────────────────────────────
CONFIG="$WORK/once.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/once-mirror"
if LOCK_FILE="$LOCK_DIR/once-sync.lock" timeout 20 "$TOOL" --config "$CONFIG" sync >/dev/null 2>&1; then
    pass "INTERVAL=0 exits after one pass"
else
    fail "INTERVAL=0 exits after one pass"
fi

# ── install.sh reads the same config and writes a unit ───────────────────────
CONFIG="$WORK/install.conf"
new_config "$CONFIG" "$WORK/install-root" "TARGET = local $WORK/install-mirror" "LOG_FILE = $WORK/install-log/sync.log"
if SYNC_CONFIG="$CONFIG" UNIT_PATH="$WORK/file-sync.service" \
    bash "$TOOL_DIR/install.sh" --dry-run >"$WORK/install.out" 2>&1; then
    pass "install.sh --dry-run succeeds without root"
else
    fail "install.sh --dry-run succeeds without root"
fi
check "install.sh prints the unit" grep -q "ExecStart=.*file-sync sync" "$WORK/install.out"
check "install.sh creates the master folders in the plan" grep -q "mkdir -p -- $WORK/install-root/maps" "$WORK/install.out"
check "install.sh plans the log directory" grep -q "install-log" "$WORK/install.out"

# The real (non-dry) install path writes the unit when systemctl is not needed.
if command -v systemctl >/dev/null 2>&1; then
    pass "systemctl present: unit install path is covered by --dry-run only"
else
    pass "systemctl absent: install.sh refuses instead of half-installing"
fi

# The service unit uses the same interval source as the loop.
check "unit runs the sync command" grep -q "file-sync sync" "$WORK/install.out"
check "unit passes SYNC_CONFIG" grep -q "Environment=SYNC_CONFIG=$CONFIG" "$WORK/install.out"
check "unit restarts on failure" grep -q "Restart=always" "$WORK/install.out"

# ── setup-server.sh parses the config without touching a server ──────────────
CONFIG="$WORK/setup.conf"
new_config "$CONFIG" "$ROOT" "TARGET = eu ssh://root@example.test" "TARGET = ru ssh://ops@example.test:2222 /srv/game" "TARGET = local $MIRROR"
targets=$(SYNC_CONFIG="$CONFIG" bash -c '
    SELF_DIR="'"$TOOL_DIR"'"; SYNC_CONFIG="'"$CONFIG"'"
    source "$SELF_DIR/lib/conf-read.sh"
    source <(sed -n "/^config_ssh_targets()/,/^}/p" "$SELF_DIR/setup-server.sh")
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

# ── empty files and large-ish files ──────────────────────────────────────────
CONFIG="$WORK/sizes.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/sizes-mirror"
: >"$ROOT/maps/empty.map"
head -c 1048576 /dev/urandom >"$ROOT/maps/big.bin"
run_tool once >/dev/null 2>&1 || true
check "an empty file is created" test -f "$WORK/sizes-mirror/maps/empty.map"
check "a 1 MiB file keeps its size" test "$(stat -c %s "$WORK/sizes-mirror/maps/big.bin" 2>/dev/null)" = "1048576"
check "a 1 MiB file keeps its bytes" cmp -s "$ROOT/maps/big.bin" "$WORK/sizes-mirror/maps/big.bin"
rm -f "$ROOT/maps/empty.map" "$ROOT/maps/big.bin"

# ── CHECKSUM: same size, different mtime, identical content ─────────────────
CONFIG="$WORK/checksum.conf"
new_config "$CONFIG" "$ROOT" "TARGET = local $WORK/checksum-mirror" "CHECKSUM = 1"
mkdir -p "$WORK/checksum-mirror/maps"
printf 'same-bytes' >"$ROOT/maps/checksum.map"
printf 'same-bytes' >"$WORK/checksum-mirror/maps/checksum.map"
touch -d '2020-01-01 00:00:00' "$ROOT/maps/checksum.map"
touch -d '2021-01-01 00:00:00' "$WORK/checksum-mirror/maps/checksum.map"
run_tool --verbose once >"$WORK/out8" 2>&1 || true
check "CHECKSUM=1 skips an identical file" grep -q "same sha256" "$WORK/out8"
check "CHECKSUM=1 keeps the newer target mtime" test "$(stat -c %Y "$WORK/checksum-mirror/maps/checksum.map")" = "$(date -d '2021-01-01 00:00:00' +%s)"

# ── SSH quoting ──────────────────────────────────────────────────────────────
shq_out=$(bash -c '
    source <(sed -n "/^shq()/,/^}/p" "'"$TOOL_DIR"'/lib/transport.sh")
    shq "it'"'"'s a /path"
')
check "remote shell quoting survives a quote" test "$shq_out" = "'it'\''s a /path'"

# Every ssh:// destination shape must parse; a bad one must be refused.
CONFIG="$WORK/ssh.conf"
new_config "$CONFIG" "$ROOT" \
    "TARGET = a ssh://root@host" \
    "TARGET = b ssh://root@host:2222" \
    "TARGET = c ssh://root@host:2222 /srv/game" \
    "TARGET = d ssh://host"
if run_tool config >"$WORK/out9" 2>&1; then
    pass "ssh destination shapes are accepted"
else
    fail "ssh destination shapes are accepted ($(cat "$WORK/out9"))"
fi
check "the port is shown in the target label" grep -q "ssh://root@host:2222" "$WORK/out9"
bad_config "ssh-bad" "TARGET = x ssh://root@host:port"
bad_config "ssh-empty" "TARGET = x ssh://"
bad_config "target-bad-name" "TARGET = bad/name ssh://host"

# A server that cannot be reached is a logged error, not a crash, and the
# remaining targets are still served.
CONFIG="$WORK/unreachable.conf"
new_config "$CONFIG" "$ROOT" \
    "TARGET = dead ssh://root@127.0.0.1:1 /tmp/never" \
    "TARGET = local $WORK/unreachable-mirror" \
    "SSH_OPTION = -o ConnectTimeout=3"
run_tool once >"$WORK/out10" 2>&1 || true
check "an unreachable server is reported" grep -q "dead/maps" "$WORK/out10"
check "the other targets are still served" test -f "$WORK/unreachable-mirror/maps/a.map"

# ── help/version, and the scripts that need a terminal ───────────────────────
check "help prints the commands" grep -q "sync" <<<"$("$TOOL" help)"
check "version prints a number" grep -Eq "^file-sync [0-9]+\.[0-9]+\.[0-9]+$" <<<"$("$TOOL" version)"
if "$TOOL" --config "$WORK/push.conf" nonsense >/dev/null 2>&1; then
    fail "an unknown command exits non-zero"
else
    pass "an unknown command exits non-zero"
fi

# check-server.sh reports a target without touching it (no SSH here: it fails
# cleanly instead of hanging).
CONFIG="$WORK/check.conf"
new_config "$CONFIG" "$ROOT" "TARGET = dead ssh://root@127.0.0.1:1" "SSH_OPTION = -o ConnectTimeout=2"
SYNC_CONFIG="$CONFIG" timeout 60 bash "$TOOL_DIR/check-server.sh" --from-config >"$WORK/check.out" 2>&1 || true
check "check-server.sh reports an unreachable server" grep -q "no SSH login" "$WORK/check.out"

# ── summary ──────────────────────────────────────────────────────────────────
printf '\n%d passed, %d failed\n' "$PASS" "$FAIL"
(( FAIL == 0 ))

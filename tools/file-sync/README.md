# file-sync

Keep a short list of folders identical on this machine and on any number of
remote servers. One configuration file, one background service, no rsync and no
cron: files are streamed with `tar` over a single SSH connection, so a minimal
server works too.

```
this machine (master copy)                servers (mirrors)
  /opt/teeworlds-sync/maps        ──ssh──▶  game-eu:/opt/teeworlds-sync/maps
  /opt/teeworlds-sync/server_lang ──ssh──▶  game-ru:/opt/teeworlds-sync/server_lang
  /opt/teeworlds-sync/data/mapres ────────▶  /mnt/backup/teeworlds-sync/data/mapres
```

Every `INTERVAL` seconds (60 by default) each folder is compared file by file
(name, size, modification time) and only the differences travel: new and changed
files are sent, deleted files are removed. A server that is down is logged and
retried on the next pass; the other servers are still served in the same pass.

## Install in three steps

```bash
cd tools/file-sync
sudo ./install.sh              # creates sync.conf, the folders and the autostart
sudo nano sync.conf            # list the folders and the servers
sudo ./install.sh              # apply the configuration (or: sudo systemctl restart file-sync)
```

`install.sh` copies `sync.conf.example` to `sync.conf` on the first run and never
overwrites an existing `sync.conf`. It creates the master folders, installs
`/etc/systemd/system/file-sync.service`, enables the autostart and starts it.

Prepare each remote server once:

```bash
./setup-server.sh --from-config   # folders, needed tools and the SSH key
./check-server.sh --from-config   # read-only verification
./file-sync doctor                # the same from the sync side
```

`setup-server.sh` is idempotent: it creates the parent folder, installs `tar`,
`findutils` and `coreutils` only if they are missing, and copies the public key
`~/.ssh/file-sync.pub` into `authorized_keys`. On a brand-new server it asks for
the password once (via `ssh-copy-id`) — after that the service logs in with the
key alone.

## Configuration (`sync.conf`)

```ini
ROOT = /opt/teeworlds-sync          # parent of every folder below, on this machine

PATH = maps                         # synchronized folders, one per line,
PATH = server_lang                  # relative to ROOT
PATH = data/mapres

TARGET = game-eu  ssh://root@game-eu.example.com
TARGET = game-ru  ssh://root@game-ru.example.com:2222
TARGET = backup   /mnt/backup/teeworlds-sync     # a folder on this machine
```

A target has the same relative folder layout: `PATH = maps` lives in
`ROOT/maps` here and in `<parent>/maps` on the server. The third `TARGET` value
overrides the parent folder on that node (`ROOT` by default everywhere):

```ini
TARGET = game-eu ssh://root@game-eu.example.com /srv/teeworlds
```

Settings (every one is optional, the defaults are in `sync.conf.example`):

| Setting | Default | Meaning |
| --- | --- | --- |
| `ROOT` | the utility folder | parent of every `PATH` on the master |
| `MODE` | `push` | `push`: the master wins; `two-way`: the newest file wins, files edited on a server come back |
| `CONFLICT` | `newer` | `newer`: a newer target file is kept; `source`: the master always wins; `target`: never overwrite a target file |
| `DELETE` | `1` | `1`: a file removed from the master is removed from the servers |
| `PRUNE_DIRS` | `1` | remove server folders that became empty |
| `CHECKSUM` | `0` | `1`: compare sha256 when the size matches but the mtime differs |
| `INTERVAL` | `60` | seconds between passes (`0` = one pass, then exit) |
| `LOG_FILE` | empty | empty: the systemd journal only; otherwise an absolute path (rotated at `MAX_LOG_SIZE`) |
| `EXCLUDE` | `*.swp`, `*.tmp`, `*~`, … | file names or globs, e.g. `cache/*`, `*.log` |
| `SSH_OPTION` | `BatchMode`, `ConnectTimeout`, `ServerAliveInterval` | extra `ssh` arguments, e.g. `-i /root/.ssh/file-sync` |
| `LOCK_FILE` | the system temporary directory | where the one-pass lock lives (one lock per configuration file) |

`TARGET`, `PATH`, `EXCLUDE` and `SSH_OPTION` may be written with or without
`=`, and quotes keep a value with spaces together:
`TARGET = eu ssh://root@host "/srv/my folder"`.

## Commands

| Command | What it does |
| --- | --- |
| `./file-sync sync` | keep synchronizing forever — what the service runs |
| `./file-sync once` | one pass, then exit (cron, a first copy) |
| `./file-sync status` | settings, targets, file counts and the last log lines |
| `./file-sync doctor` | check the host, the folders and every server |
| `./file-sync config` | effective settings and resolved folders |
| `./file-sync test` | offline regression tests (no network) |
| `./file-sync --dry-run once` | show what would happen, change nothing |
| `./file-sync --verbose once` | log every comparison, not only changes |
| `./check-server.sh --from-config` | read-only check of each remote server |
| `./setup-server.sh --from-config` | prepare the remote servers |
| `sudo ./install.sh` | install/repair the autostart; `--no-start`, `--dry-run`, `--uninstall` |

A second pass never runs in parallel with a first one: `flock` skips the tick.

## What is compared

For each file in a synchronized folder:

| Master | Target | Result |
| --- | --- | --- |
| exists | missing | send |
| size or mtime differ | | send, unless `CONFLICT` protects the target copy |
| size and mtime equal | | identical |
| size equal, mtime differs | | `CHECKSUM=1` compares sha256 first |
| missing | exists | delete (`push`, `DELETE=1`) or fetch (`two-way`) |

The transfer is one `tar` stream over one SSH call per folder; deletions use one
`xargs rm` per folder. A folder that is empty on the target is created on the
first pass.

## Log and service

```bash
systemctl status file-sync --no-pager
journalctl -u file-sync -f                    # LOG_FILE is empty
tail -f /var/log/file-sync/file-sync.log      # LOG_FILE is set
sudo systemctl restart file-sync              # after editing sync.conf
```

The unit uses `Restart=always`: a crash is restarted after 10 seconds. A failed
pass (a server offline, a disk full) never stops the loop.

## Troubleshooting

| Symptom | Fix |
| --- | --- |
| `SSH login ... failed` | `./setup-server.sh <target>`; check the port and the user |
| `Permission denied (publickey)` | the key is not in `authorized_keys`: rerun `./setup-server.sh <target>` |
| `remote commands missing: …` | rerun `./setup-server.sh <target>` (installs `tar`, `findutils`, `coreutils`) |
| `find does not support -printf` | install GNU `findutils` on the server (BusyBox `find` is not enough) |
| nothing happens after an edit | `sudo systemctl restart file-sync`, then `./file-sync doctor` |
| files come back that were deleted on the server | `MODE=push` with `DELETE=1` is authoritative: the master decides |
| a file on a server is newer and still gets overwritten | `CONFLICT=source` does that; use `CONFLICT=newer` |
| `Another pass is still running` | a pass takes longer than `INTERVAL`; raise `INTERVAL` |

## Notes

- The machine running the service holds the master copy; with `MODE=push` it is
  the only place to edit files.
- Only the machine that runs `install.sh` needs this utility. Servers need SSH,
  `tar`, `find`, `stat`, `xargs`, `mkdir` and `sha256sum` — `setup-server.sh`
  takes care of that.
- Everything is plain Bash and coreutils; there is no Python, Node or rsync
  dependency, and the tests run offline (`./file-sync test`).

# file-sync

Keeps folders identical on this machine and on your servers. One file to edit,
one service, no cron, no rsync.

```
 this machine (master)                             servers (mirrors)
 /var/lib/teeworlds-mrpg-0.6-web/maps      ──ssh──▶  game-eu:<parent>/maps
 /var/lib/teeworlds-mrpg-0.6-web/server_lang ──ssh──▶  game-ru:<parent>/server_lang
```

Every minute the service compares the folders file by file and sends only what
changed: new files are copied, edited files are replaced, deleted files are
removed on the servers too.

---

## Installation

### 1. Install on this machine

```bash
sudo ./tools.sh file-sync install   # data + configuration + autostart, one command
```

`sudo ./tools.sh prepare` and every `sudo ./tools.sh update` create the data of
the utility the same way they create `tools/discord/bridge.cfg`: the configuration
appears at `/var/lib/teeworlds-mrpg-0.6-web/tools/file-sync/sync.conf`
(or `$TOOLS_DATA_DIR/tools/file-sync/sync.conf`, next to `.env`), mode 600, owned
by the service user, as a copy of `sync.conf.example` with `ROOT` set to the data
dir. That is why a plain `./tools.sh update` is enough to get a working utility:
only the service — host state, not data — needs this installer, and `install.sh`
creates the same file with the same rules if it is missing.

**The utility folder is code, the configuration is data.** Nothing is written
into `tools/file-sync/`, so the checkout stays clean and `./tools.sh update`
keeps working. This folder is replaced by updates; `sync.conf` and the
synchronized folders are not.

### 2. Edit `sync.conf`

```bash
sudo nano /var/lib/teeworlds-mrpg-0.6-web/tools/file-sync/sync.conf
```

(or `sudo nano "$TOOLS_DATA_DIR/tools/file-sync/sync.conf"` when the data dir is
somewhere else — `./file-sync config` prints the exact path.)

Three things matter:

```ini
ROOT = /var/lib/teeworlds-mrpg-0.6-web   # the data dir (created with @DATA@ filled in)

PATH = maps                       # one line per folder (relative to ROOT)
PATH = server_lang

TARGET = game-eu ssh://root@game-eu.example.com
TARGET = game-ru ssh://root@game-ru.example.com:2222
```

`PATH = maps` means `<ROOT>/maps` here and `<parent>/maps` on every server — the
same relative path everywhere. `ROOT` defaults to the data dir because the
existing stack already keeps `maps`, `server_lang` and `data/mapres` there, so
the utility syncs the same folders the web stack uses instead of a second copy.
Another location is fine (`ROOT = /srv/teeworlds-sync`), as long as it is not
inside the Git checkout.
A server with another layout can name its folder as a third value:

```ini
TARGET = game-eu ssh://root@game-eu.example.com /srv/teeworlds
```

### 3. Apply the changes

```bash
sudo ./install.sh                 # keeps the config, re-enables the service
sudo systemctl restart file-sync
```

Local folders are not created automatically (only `ROOT` is). Use
`sudo ./install.sh --create-folders` once to create every `PATH` folder, or let
`./file-sync doctor` tell you which one is missing. Leaving them uncreated is
safe: a missing local folder is reported and skipped, nothing is deleted on the
servers.

### 4. Prepare the servers (once per server)

```bash
./setup-server.sh --from-config
```

For each server it creates the folder, installs `tar`/`findutils`/`coreutils`
only if they are missing, and copies an SSH key, so the service can log in
without a password. On a brand-new server it asks for the password **once**.

### 5. Check

```bash
./file-sync doctor
```

`[ OK ]` everywhere means it works. Then:

```bash
sudo systemctl status file-sync --no-pager
```

That is the whole setup. To change folders or servers later, edit the
`sync.conf` in the data dir and repeat step 3. `./tools.sh update` is unaffected:
it updates this checkout, not the configuration.

### Upgrading from an older install

An older version kept `tools/file-sync/sync.conf` inside the checkout. Running
`sudo ./install.sh` once moves it to the data dir (keeping the settings,
replacing a `@DATA@` placeholder), renames the old file to `sync.conf.migrated`
and the checkout is clean again. Delete the `.migrated` file when you are happy.

---

## Everyday commands

| Command | What it does |
| --- | --- |
| `./file-sync status` | settings, servers, file counts, what is waiting for a retry |
| `./file-sync doctor` | checks this machine, the folders and every server |
| `./file-sync config` | the effective settings |
| `./file-sync once` | one pass now (a manual sync) |
| `./file-sync test` | the offline tests |
| `sudo systemctl restart file-sync` | apply `sync.conf` changes |
| `journalctl -u file-sync -f` | live log (when `LOG_FILE` is empty) |
| `tail -f /var/log/file-sync/file-sync.log` | live log (when `LOG_FILE` is set) |

One-off and safe experiments:

```bash
./file-sync --dry-run once        # show what would change, change nothing
./file-sync --verbose once        # log every comparison
```

---

## Settings

Every setting is optional; the defaults below are what `sync.conf.example` shows.

| Setting | Default | Meaning |
| --- | --- | --- |
| `ROOT` | the utility folder | parent of every `PATH` on this machine |
| `MODE` | `push` | `push`: this machine is the master. `two-way`: the newest file wins, so an edit made on a server comes back |
| `DELETE` | `1` | `1`: a file deleted here is deleted on the servers |
| `PRUNE_DIRS` | `1` | remove server folders that became empty |
| `INTERVAL` | `60` | seconds between passes |
| `RETRIES` | `3` | attempts per folder inside one pass |
| `RETRY_DELAY` | `15` | seconds between those attempts |
| `CHECKSUM` | `0` | `1`: compare sha256 when the size matches but the time differs |
| `LOG_FILE` | empty | empty = journal only; otherwise an absolute file path |
| `MAX_LOG_SIZE` | `5M` | the log is rotated at this size |
| `EXCLUDE` | `*.swp`, `*.tmp`, `*~`, … | file names or globs, e.g. `*.log`, `cache/*` |
| `SSH_OPTION` | `BatchMode`, `ConnectTimeout=30`, `ServerAliveInterval`, `ServerAliveCountMax`, `TCPKeepAlive` | extra `ssh` arguments, e.g. `-i /root/.ssh/file-sync` |

A distant server can be given its own patience right on its `TARGET` line:
`TIMEOUT` (seconds to wait for the connection), `RETRIES` and `RETRY_DELAY`.
`TARGET = game-cn ssh://root@203.0.113.9 /root/mmorpg TIMEOUT=90 RETRIES=5 RETRY_DELAY=30`

`TARGET`, `PATH`, `EXCLUDE`, `INCLUDE` and `SSH_OPTION` may be written with or without `=`.
Quotes keep a value with spaces together: `TARGET = eu ssh://root@host "/srv/my dir"`.

---

## How it behaves when something goes wrong

- **A server is slow.** The default connect timeout is 30 s and the session is
  kept alive, so a server on another continent is not mistaken for a dead one.
  Give a very slow server its own `TIMEOUT=` on the `TARGET` line.
- **A server is down.** Its folders are retried 3 times, then queued with the
  reason. A timeout or a dropped network is retried soon (10 s, 20 s, 40 s … at
  most 2 min); an error that needs a human (rejected key, missing `findutils`)
  waits 1 min, 2 min … at most 10 min. `file-sync status` shows the reason next
  to each waiting folder. The other servers are served normally in the same
  pass, and the pass never hangs.
- **The pass takes longer than `INTERVAL`.** The next tick is skipped, not queued.
- **The service crashes.** systemd restarts it after 10 seconds.
- **"Everything is up to date" but a folder looks unchanged.** Each folder gets a
  line naming both sides: `cn/maps: up to date — 42 file(s) on the master, 42 at
  /root/mmorpg/maps`. Compare the path with what you expect on the server; a wrong
  parent folder or an `INCLUDE` that hides everything is warned about there too.
  Add `--verbose` to see every file decision.
- **A file was edited on a server** (`MODE = push`). The master wins. Use
  `MODE = two-way` if the servers may also change files.
- **A folder is missing on this machine.** It is reported and skipped; nothing is
  deleted on the servers.

The retry queue is kept in `ROOT/.file-sync/pending`, never inside a synced folder.

---

## Troubleshooting

| Symptom | What to do |
| --- | --- |
| `no SSH login` in `doctor` | `./setup-server.sh <name>`; check the host, user and port in `sync.conf` |
| `Permission denied (publickey)` | rerun `./setup-server.sh <name>` |
| `remote commands missing: …` | rerun `./setup-server.sh <name>` |
| `find does not support -printf` | install GNU `findutils` on the server |
| changes do not arrive | read the per-folder line of `./file-sync --verbose --dry-run once`; it names the remote path and the counts |
| a distant server is slow | give it `TIMEOUT=120` (and `RETRIES=5`) on its `TARGET` line |
| `Waiting for a retry` in `status` | a server was unreachable; it catches up automatically |
| a deleted file comes back | it still exists in the master: `MODE = push` follows this machine |
| everything is slow | raise `INTERVAL` (for example `300`) |

`./check-server.sh --from-config` checks the servers read-only, without changing
anything, when `doctor` is not specific enough.

---

## Files in this folder

| File | Purpose |
| --- | --- |
| `file-sync` | the utility (`sync`, `once`, `status`, `doctor`, `config`, `test`) |
| `sync.conf.example` | the annotated template; `prepare`, `update` and `install.sh` copy it to the data dir as `sync.conf` |
| `install.sh` | installs the folders and the `file-sync` service, `--uninstall` removes it |
| `setup-server.sh` | prepares a server: folders, tools, SSH key |
| `check-server.sh` | read-only check of the servers |
| `lib/` | the sourced modules (config, transport, sync, reports, service) |
| `tests/run.sh` | the offline regression tests (also run by `./tools.sh test`) |

Only the machine that runs the service needs this folder. A server needs SSH and
`tar`, `find`, `stat`, `xargs`, `mkdir`, `sha256sum` — `setup-server.sh` makes
sure of that.

### Where everything lives

| What | Where | Survives `tools.sh update` |
| --- | --- | --- |
| the utility (code) | `tools/file-sync/` in the checkout | replaced, that is the point |
| the configuration | `<data dir>/tools/file-sync/sync.conf` | yes |
| the synchronized folders | `ROOT` (default: the data dir) | yes |
| the retry queue | `ROOT/.file-sync/pending` | yes |
| the log | `LOG_FILE` (`/var/log/file-sync/file-sync.log`) | yes |

The SSH key belongs to the installation: `install.sh` creates
`~/.ssh/file-sync` (root's, since the service runs as root) and records it in
`sync.conf` as `KEY_FILE = …`. Every SSH call — `sync`, `doctor`, `status`,
`setup-server.sh` — uses that key, so a server prepared with
`./setup-server.sh` always passes `./file-sync doctor`. An environment
`FILE_SYNC_KEY` wins over the configuration, and a missing configuration lists
every path that was checked; point at any file with
`./file-sync --config /path/to/sync.conf doctor`.

`<data dir>` is `TOOLS_DATA_DIR` — `/var/lib/teeworlds-mrpg-0.6-web` on a new
install, `/root/web-tools` on an older one that saved that path in the code
checkout (`git config tools.dataDir`); `./file-sync config` prints it. It is the
same folder `.env` and the Docker bind mounts use, and `prepare`/`update` keep one
`tools/<name>` folder per utility in it. Because no data is ever
written into the checkout, `./tools.sh update` always finds a clean worktree.

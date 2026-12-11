# file-sync

Keeps folders identical on this machine and on your servers. One file to edit,
one service, no cron, no rsync.

```
 this machine (master)                      servers (mirrors)
 /opt/teeworlds-sync/maps          ──ssh──▶  game-eu:/opt/teeworlds-sync/maps
 /opt/teeworlds-sync/server_lang   ──ssh──▶  game-ru:/opt/teeworlds-sync/server_lang
```

Every minute the service compares the folders file by file and sends only what
changed: new files are copied, edited files are replaced, deleted files are
removed on the servers too.

---

## Installation

### 1. Install on this machine

```bash
cd tools/file-sync
sudo ./install.sh
```

That is all it needs to run. The installer:

- creates `sync.conf` from the example (never overwrites an existing one);
- creates the master folders under `ROOT`;
- installs the systemd service `file-sync`, enables the autostart and starts it.

### 2. Edit `sync.conf`

```bash
sudo nano sync.conf
```

Three things matter:

```ini
ROOT = /opt/teeworlds-sync        # where the folders live on this machine

PATH = maps                       # one line per folder (relative to ROOT)
PATH = server_lang

TARGET = game-eu ssh://root@game-eu.example.com
TARGET = game-ru ssh://root@game-ru.example.com:2222
```

`PATH = maps` means `/opt/teeworlds-sync/maps` here and
`/opt/teeworlds-sync/maps` on every server — the same relative path everywhere.
A server with another layout can name its folder as a third value:

```ini
TARGET = game-eu ssh://root@game-eu.example.com /srv/teeworlds
```

### 3. Apply the changes

```bash
sudo ./install.sh                 # creates new folders, keeps everything else
sudo systemctl restart file-sync
```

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

That is the whole setup. To change folders or servers later, edit `sync.conf`
and repeat step 3.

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
| `SSH_OPTION` | `BatchMode`, `ConnectTimeout`, `ServerAliveInterval` | extra `ssh` arguments, e.g. `-i /root/.ssh/file-sync` |

`TARGET`, `PATH`, `EXCLUDE` and `SSH_OPTION` may be written with or without `=`.
Quotes keep a value with spaces together: `TARGET = eu ssh://root@host "/srv/my dir"`.

---

## How it behaves when something goes wrong

- **A server is down.** Its folders are retried 3 times, then queued and retried
  later (after 30 s, 1 min, 2 min … at most 10 min). The other servers are served
  normally in the same pass, and the pass never hangs.
- **The pass takes longer than `INTERVAL`.** The next tick is skipped, not queued.
- **The service crashes.** systemd restarts it after 10 seconds.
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
| changes do not arrive | `sudo systemctl restart file-sync`, then `./file-sync doctor` |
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
| `sync.conf.example` | the annotated configuration; the installer copies it to `sync.conf` |
| `install.sh` | installs the folders and the `file-sync` service, `--uninstall` removes it |
| `setup-server.sh` | prepares a server: folders, tools, SSH key |
| `check-server.sh` | read-only check of the servers |
| `lib/` | the sourced modules (config, transport, sync, reports, service) |
| `tests/run.sh` | the offline regression tests (also run by `./tools.sh test`) |

Only the machine that runs the service needs this folder. A server needs SSH and
`tar`, `find`, `stat`, `xargs`, `mkdir`, `sha256sum` — `setup-server.sh` makes
sure of that.

# Changelog

## Unreleased

- Fixed a distant (high-latency) server being treated as unavailable, and every
  failure now names its real cause. The connect timeout is 30 s instead of
  OpenSSH's 10 s, the session is kept alive (`ServerAliveCountMax=6`,
  `TCPKeepAlive=yes`), and every `TARGET` accepts its own patience —
  `TARGET = cn ssh://root@host /root/mmorpg TIMEOUT=180 RETRIES=7 RETRY_DELAY=45`
  (the parent stays optional, so `TARGET = cn ssh://root@host TIMEOUT=60` works).
  The error of a failed remote call is no longer discarded: the log shows
  `cannot list /root/mmorpg/maps — ssh: connect to host …: Connection timed out`
  or `find: unrecognized: -printf`, plus a plain sentence and a keystroke-sized
  hint. A timeout, a dropped connection or a refused port is queued with a short
  backoff (10 s, 20 s, 40 s … at most 2 min), while an error that needs a human
  (rejected key, missing `findutils`) waits 1 min, 2 min … at most 10 min; the
  reason is stored in the queue and printed by `file-sync status`. A folder that
  was removed from `PATH` leaves the queue instead of being retried forever.
- A pass now says what it compared instead of only "everything is up to date":
  `cn/maps: up to date — 42 file(s) on the master, 42 at /root/mmorpg/maps`, and a
  send names the destination folder. A target folder that stays empty while the
  master has files, and an `EXCLUDE`/`INCLUDE` list that hides every file, are
  warned about instead of looking like a healthy no-op.

- Added `INCLUDE` to `sync.conf`: `PATH` names a folder, `INCLUDE` lines limit it to
  the listed files, so a single file inside a folder (`server_data/wiki_content.txt`,
  `server_data/tutorial_data.json`) can travel without the rest. A pattern with a
  slash matches inside the folder or relative to `ROOT`, otherwise it matches the
  file name; with `INCLUDE`, `EXCLUDE` and `DELETE` apply to the allowed files only,
  so nothing outside the list is ever sent or removed. `INCLUDE` is validated like a
  path (relative, no `..`). `file-sync config` shows the list.

- Cleaned up the `tools.sh file-sync install` output: the installer summary is
  printed unchanged (it no longer lost its "Next steps" items to an output filter),
  the autostart line reports the real interval from `sync.conf`
  (`one pass every 900s`) instead of the literal word `INTERVAL`, the key log says
  whether the key came from or was written to the configuration, and the tool is
  named explicitly (`$FILE_SYNC_BIN`) instead of relying on "a copy in another data
  dir". `install.sh --dry-run` no longer fails with "ROOT is missing" on a fresh
  data dir, and the quick install passes `SYNC_CONFIG`/`TOOLS_DATA_DIR`/
  `TOOLS_CODE_DIR` to the installer so a sudo re-run keeps the same paths.

- Added a quick install for `file-sync` to `tools.sh`: `file-sync install` creates the
  data folder and configuration, installs the unit, enables the autostart and starts
  the service in one command (idempotent, `--no-start` behaviour without systemd), and
  `file-sync status` reports the configuration, the servers and whether the autostart
  is really enabled. Both are also entries 16 and 17 of the interactive menu.
- `file-sync` now says "run this with sudo" instead of a raw `Permission denied` when
  the 0600 configuration belongs to the service user, and `install.sh` keeps `HOME`,
  `KEY_FILE` and the data dir when it re-runs itself with sudo.

- Fixed a broken `update` on an installation whose data folder was the checkout
  itself: `TOOLS_DATA_ROOT` now keeps data out of the code (it moves to
  `<data dir>/data` only in that case), the copy of the host scripts into the data
  dir was removed — it duplicated code and could overwrite the worktree — and
  `tools.sh` resolves the same code/data pair whether it is started from the data
  folder, from `/opt` or by systemd.
- Fixed `setup-server.sh`: `shq` was missing from the module the script sources, so
  the remote folder was never created (`mkdir: missing operand`); the quoting helper
  now lives in `lib/common.sh`, shared with `check-server.sh`.
- `file-sync` uses one SSH key for everything: `KEY_FILE` in `sync.conf` (written by
  `install.sh`/`setup-server.sh`), `FILE_SYNC_KEY` in the environment as an override,
  and the installed unit exports it — so a server prepared by `setup-server.sh`
  passes `doctor` instead of reporting "no SSH login".
- Fixed `file-sync` not finding a configuration that lives in a legacy data root:
  a copy running from `<data dir>/tools/file-sync` now reads that data dir (its own
  `sync.conf` is the marker), so `/root/web-tools/tools/file-sync/sync.conf` is used
  instead of the default path. A missing configuration now lists every candidate it
  looked at, names the file it found and the exact `--config` command, instead of only
  the default path; `setup-server.sh` checks the configuration before touching SSH and
  its "no terminal" message shows the `ssh-copy-id`/`-p` form that actually works.
  The installed unit also exports `TOOLS_DATA_DIR`.

- One layout for every utility: code in the Git checkout, data in `TOOLS_DATA_DIR`
  under `tools/<name>`. `prepare` **and** `update` now create the data folder of
  every utility (`discord`, `file-sync`, …) and the utility's configuration file
  if it has one — mode 600, owned by the service user, never overwriting an
  existing file — so `file-sync` is usable right after a plain `./tools.sh update`
  instead of needing a second installer. `update` reports how to add the service
  when its unit is absent, and `tools/file-sync/` resolves the data dir exactly
  like `tools.sh`: `TOOLS_DATA_DIR`, then `git config tools.dataDir` in the code
  checkout (which keeps legacy `/root/web-tools` installs working), then
  `/var/lib/teeworlds-mrpg-0.6-web`; a data dir inside the checkout is refused.
  STRUCTURE.md documents the code/data table and the per-utility data folders.

- Added `tools/file-sync/`: a plain-Bash utility that mirrors the folders listed in
  `sync.conf` to remote servers over SSH with a systemd autostart. `install.sh`
  creates the configuration, the folders and the interval service; `setup-server.sh`
  and `check-server.sh` prepare and verify the remote servers;
  `./file-sync test` runs offline regression tests, which `./tools.sh test` also runs.
  A failing folder is retried inside the pass and then queued with a backoff
  (30 s to 10 min), so an offline server never blocks the other folders; the
  queue is reported by `status` and cleared when the server returns.
  The configuration now lives in `TOOLS_DATA_DIR/tools/file-sync/sync.conf`
  instead of the checkout, and `ROOT` defaults to that data folder, so
  synchronizing never dirties the worktree and `./tools.sh update` keeps working.
  `install.sh` moves an old `tools/file-sync/sync.conf` out of the checkout,
  creates local `PATH` folders only with `--create-folders`, and `doctor`
  reports a `ROOT` that still points inside the checkout.

- Documented the complete MariaDB setup for the game database in README: installation of 11.4 LTS from the official repository, `mrpg_shared` on the central server (only that schema is deployed there), the optional per-game-server `mrpg_local`, separate game-server and studio accounts (`@'172.%'` for the container), the `60-mrpg.cnf` settings that must not be changed, firewall rules, pre-flight connection checks and a symptom table. DOCKER.md now points to that section.
- Consolidated stack readiness, systemd activation, diagnostics, and dependency checks into shared helpers; service names now have a single source of truth.
- Added rollback snapshots for image/container changes. Failed updates restore the previous Git revision only when the worktree is still clean; concurrent edits are preserved. Failed first installs remove only the new unit/logrotate files from that attempt.
- Aligned Windows Compose validation with Linux (Compose 2.20+) and added the same Git/image rollback path, with early config checks and clearer failures.
- Extended offline regression coverage for install failure, update rollback, image restoration, first-start cleanup, concurrent worktree changes, and uninstall data preservation. Uninstall removes existing autostart even with `--no-systemd`, but retains the unit when Docker is unavailable, systemd cannot verify/stop/disable it, or Compose cleanup fails.

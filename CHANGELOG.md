# Changelog

## Unreleased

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

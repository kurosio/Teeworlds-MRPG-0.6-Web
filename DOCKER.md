# Utilities in Docker

Every utility of this repository — Editor Studio and everything under `tools/` — is packed
into one stack behind **Zoraxy**: `docker-compose.yml`. Zoraxy is the only published HTTP
service; it routes public paths to the applications on the private Compose network. On Linux,
the code checkout and persistent host data are separate: `TOOLS_CODE_DIR` holds the stack code,
while `TOOLS_DATA_DIR` holds configuration and bind-mounted data.

| Ubuntu | Windows |
| --- | --- |
| `sudo ./tools.sh install` (in this directory) creates the systemd service `mmoteeworlds-tools`, enables autostart, builds the application images and starts the stack (the gateway preserves user route edits) | double-click `run_docker_stack.bat` |

| public path | service | upstream | persistent data under `TOOLS_DATA_DIR` |
| --- | --- | --- | --- |
| `/` | Zoraxy landing page | `zoraxy/www/html/index.html` | `TOOLS_DATA_DIR/zoraxy/config`, `TOOLS_DATA_DIR/zoraxy/plugin`, `TOOLS_DATA_DIR/zoraxy/www` |
| `/studio/` | `editor-studio` (PHP + Apache) | `editor-studio:80` | `TOOLS_DATA_DIR/editor-studio/data`, `TOOLS_DATA_DIR/editor-studio/scenarios`, `MAPS_DIR`, `MAPRES_DIR` |
| `/skins-api/` | `skins-api` (FastAPI) | `skins-api:8000` | cache inside the container |
| `/translations/` | `web-translate-editor` (Node.js) | `web-translate-editor:3001` | `TRANSLATION_ROOT` |
| `/phpmyadmin/` | phpMyAdmin (optional) | `phpmyadmin:80` | `PHPMYADMIN=1` in `.env` |
| — | `discord-bridge` | outbound Discord/Econ only | `TOOLS_DATA_DIR/tools/discord/bridge.cfg`, volume `discord-state` |

Only Docker and Compose v2 (2.20 or newer) are needed. On start, the gateway
creates its managed route if absent and updates it only while it remains
unchanged; user-owned and UI-edited routes are preserved. Upstreams come from
`*_UPSTREAM` in `.env`. Node.js, PHP, Python, pip packages and `cmake` are not
required on the machine (host Python 3 is used only by `./tools.sh test` for the
offline unit tests). `git` is needed only to clone and update the repository.

- Ubuntu/Debian: install Docker CE and Compose v2 from Docker's official repository. The
  exact `apt-get` sequence is in the
  [step-by-step README instructions](README.md#2-step-by-step-installation-on-ubuntudebian-from-apt-get-to-the-first-docker-start).
  The distribution packages `docker.io` and `docker-compose-v2` also work when the release
  provides Compose 2.20 or newer, but they may be older than Docker CE.
  `tools.sh` can install Docker CE and Compose v2 from the official Docker repository itself:
  an interactive `sudo ./tools.sh install` asks first; use
  `sudo env INSTALL_DOCKER=1 ./tools.sh install` to install without prompting.
  To run `docker` without `sudo`: `sudo usermod -aG docker "$USER"`, then log in again.
  The utilities service itself does not need the `docker` group — it runs as `root` (`SERVICE_USER`).
- Windows: [Docker Desktop](https://docs.docker.com/desktop/install/windows-install/).

## Quick start

### Ubuntu

```bash
cd /path/to/web-tools
sudo ./tools.sh install
```

On Linux, the first install or update clones clean code into `/opt/teeworlds-mrpg-0.6-web`.
The directory from which the launcher was first run remains the data root: `.env`, bridge
settings, Zoraxy state, Studio files, maps and translations stay in place. The code clone stores
the data path in its local Git config; updates pull only that clone. A direct install from the
clean code directory defaults to `/var/lib/teeworlds-mrpg-0.6-web`. This also works from a
subdirectory, submodule or standalone checkout; only Docker, Compose v2 and Git are required.

For the existing server whose settings and data are already in `/root/web-tools`, run the
launcher there; it creates/uses the clean code clone without copying, moving or deleting the
existing files:

```bash
sudo bash /root/web-tools/tools.sh install
# Later, update the clean code clone without touching /root/web-tools data:
sudo bash /root/web-tools/tools.sh update
```

The initial `bash` form also works if the old checkout's executable bit is missing. The generated
systemd unit points to `/opt/teeworlds-mrpg-0.6-web/tools.sh`; subsequent Git updates pull only that
clone. `.env`, bridge config,
Zoraxy state and bind data remain under `/root/web-tools`.

Bare `./tools.sh` is the one-action form: on a terminal it opens the menu; without a terminal
(script, cron, fresh server) it runs `install` — everything, start to finish.

One run:

1. creates `.env` and `tools/discord/bridge.cfg` under the persistent data root from the clean
   checkout's examples only when missing; existing config contents are preserved;
2. passes the resolved container uid/gid to Compose without editing `.env`, creates missing bind
   directories, and validates the exact Compose config and host ports before writing a new unit;
   a normal Update does not edit existing user config, create host paths, or change data ownership;
3. creates `/etc/systemd/system/mmoteeworlds-tools.service` and enables autostart
   (`systemctl enable`); the log the unit writes is `TOOLS_DATA_DIR/var/tools.log`
   (`TOOLS_LOG_FILE` overrides it, and the directory must exist before the
   service starts — systemd opens the file before any command of the unit runs);
4. builds the application images, pulls the pinned Zoraxy image, starts the declared
   containers and waits until they are healthy; Zoraxy preserves existing user routes and
   the studio keeps settings already stored in its SQLite database;
5. prints the gateway URLs and the studio administrator password if this run generated one.

If something did not start, `tools.sh` prints the diagnostics at once: the service status,
the journal and the state of the containers.

Management:

```bash
sudo ./tools.sh doctor        # check the whole stack and learn what to fix
sudo ./tools.sh urls          # gateway and links to every tool
sudo ./tools.sh zoraxy        # reconcile routes without overwriting user edits
sudo ./tools.sh update        # safe fast-forward, rebuild and restart without rewriting host config
sudo ./tools.sh status        # service and containers status
sudo ./tools.sh logs          # journal of the service and of the containers
sudo ./tools.sh build         # rebuild the images and restart
sudo ./tools.sh test          # offline unit tests + health endpoints of the running stack
sudo ./tools.sh install       # install/preserve the unit, rebuild images and start (data is kept)
sudo ./tools.sh uninstall     # remove autostart/stack containers (all data is kept)
sudo systemctl start mmoteeworlds-tools      # stop | restart | status
```

Without systemd (or with `--no-systemd` / `TOOLS_NO_SYSTEMD=1`) the wrapper runs the same stack
through Docker Compose directly — no unit, no autostart. Use `./tools.sh compose ...` for manual
Compose commands so the separate code path, data root and `.env` are supplied consistently.

`install` is not a data-reset command: it rebuilds/reconciles the declared containers and
creates the systemd unit only when it is missing; an existing unit and logrotate policy are
preserved. It does not delete `TOOLS_DATA_DIR/zoraxy/config`, Studio SQLite data, bind-mounted
web-service data or Docker volumes. If a first install fails, only the new unit/logrotate files
from that attempt are removed; generated `.env`/bridge config and data directories are kept.
There is currently no scripted full-wipe action; the prompt in `install_docker` only asks
permission to install Docker when it is missing.
Routine Compose commands do not use `--remove-orphans` or `down -v`.

#### Update safety

`update` is deliberately non-destructive. On Linux it pulls only the clean code checkout at
`/opt/teeworlds-mrpg-0.6-web`; it does not inspect, pull from or reset the original data root.
`.env`, bridge settings, Zoraxy state, Studio data, maps and translations stay outside that Git
checkout. Updates use `git pull --ff-only`: they never create a merge commit or leave Git conflict
markers. Local edits or a divergent checkout stop the update safely; fix the clean code checkout
before retrying. Hand-edits inside that checkout still block Git updates; use
`sudo env SKIP_GIT_PULL=1 ./tools.sh update` to rebuild that version without pulling. Compose keeps
bind mounts and named volumes and does not remove orphans.

Every `update` pulls the configured (pinned by default) Zoraxy image, rebuilds every application
image in the Compose file with `--pull` so current Python, PHP/Apache and Node base images are
used, then reconciles the full declared stack and waits for its health checks. The pinned Zoraxy
version changes only when its `ZORAXY_IMAGE` setting is deliberately updated.

Before a build/update/reconcile can replace running images, the wrappers tag the images used by
existing containers under temporary local recovery references. If an image was force-removed while
its container still exists, the wrapper snapshots that container into a temporary recovery image;
Docker volumes and bind-mounted data remain external and untouched, and runtime database/bot
credentials are cleared from the snapshot image. Compose supplies those values again on recovery.
If neither snapshot method works, the update stops before changing containers. If deployment fails, `update` restores the old
image references and, for a clean Git checkout, resets the source to the previous commit before
reconciling the stack. A failed first start removes only containers created by that attempt. If
files change during deployment, automatic Git reset is refused to protect those edits; recovery
references are retained when the old stack cannot be made healthy. The Windows wrapper applies the
same Git/image recovery rules.

With systemd, an active stack is reconciled through Compose, avoiding a user-defined `ExecStop`;
an inactive existing unit is started without a restart. During the clean-checkout migration, only
the generated unit's `ExecStart`/`ExecStop` paths are redirected, and a backup is kept; custom units
are preserved. `install` remains the explicit install/repair action for host files. A missing unit
is created on first install. The Zoraxy provisioner only updates its own
unchanged route, and preserves user-edited, foreign, or symlinked routes. Editor Studio settings are
migrated in place; routine updates preserve the SQLite configuration. If
`EDITOR_STUDIO_SYNC_CONFIG=1` is set in `.env` or the process environment, `update` stops before
pulling because that option would overwrite saved Studio settings with `.env`; set it back to `0`
for routine updates. Apply a deliberate one-time sync using the documented `tools.sh compose exec`
command instead.

`tools.sh doctor` checks Docker, Compose, `.env` and `bridge.cfg`, the route file the
gateway writes, directory permissions, the unit and autostart, the state and health of every
container, the public gateway paths, the studio administrator password and the reachability of
the game database. Every problem is marked `[FAIL]` or `[WARN]` together with what to do.

- `stop` runs `docker compose down`: this removes only containers declared by this stack;
  bind-mounted data and named volumes stay. The wrapper does not use `--remove-orphans`, so
  user-added web-service containers in the same Compose project are not removed.
- `uninstall` preflights Docker, stops/disables a present systemd unit, and runs plain
  `docker compose down`; it removes the unit only after Compose cleanup succeeds. It leaves
  `.env`, `bridge.cfg`, logrotate, bind-mounted data and named volumes untouched; user-added/orphan
  containers are not removed. It removes a present autostart unit even if `--no-systemd` is set.
  If Docker is unavailable, it aborts without changing the unit or Compose state. If systemd cannot
  verify, stop, or disable the unit, it aborts before Compose cleanup or unit removal. If Compose
  cleanup fails, the stopped/disabled unit file is retained and data is kept.
- After a reboot the service starts by itself — it runs after `docker.service`. It writes its
  log to `TOOLS_DATA_DIR/var/tools.log`; `TOOLS_LOG_FILE` in the environment of `tools.sh` moves it
  (the directory is created by `install`, `start` and `restart`).
- `../deploy.sh build` (update and build of the game, in the main repository) delegates to
  `tools.sh update`: on Linux it fast-forwards the clean code clone, rebuilds the images and
  restarts the service; it does not pull from the original data directory.
  `UPDATE_TOOLS=0` skips that step, `TOOLS_REQUIRED=1` makes a tools failure fail the build.
- If Docker is not installed, the game update prints a warning and leaves the utilities alone;
  the game is updated as usual.
- The Discord bridge does not hold back the other utilities: if it fails to start, the service
  stays active and `doctor` reports it.

### Windows

Double-click `run_docker_stack.bat`. Its first run creates a clean code clone under
`%LOCALAPPDATA%\Teeworlds-MRPG-0.6-Web\code`; settings and bind data stay under the folder
containing the launcher. Set `TOOLS_DATA_DIR` before launch to use a different data directory.
Updates fast-forward the clean clone and leave the separate data directory untouched.

One run:

1. creates `.env` and `bridge.cfg` from the examples, the mounted directories, and gives
   them to the container users;
2. builds the application images when they are missing or out of date and pulls Zoraxy;
3. starts the declared containers and waits until they are healthy (Zoraxy's provisioner
   preserves existing user-owned or UI-edited routes);
4. prints the gateway URLs and the last lines of the studio log (the administrator password
   is there on the first run);
5. opens the Zoraxy landing page in the browser (`set NO_BROWSER=1` skips this).

Afterwards: `stop`, `restart`, `status`, `logs`, `doctor`, `update`; use
`run_docker_stack.bat compose ...` for manual Compose commands.

## Tests

Offline tests need no running Docker daemon:

```bash
python3 -m unittest discover -s zoraxy -p 'test_*.py' -v     # route file
python3 zoraxy/provision.py --check                          # print the rule
python3 -m unittest discover -s tools/discord/tests -v       # Discord bridge
bash tools/file-sync/tests/run.sh                            # file-sync (also in ./tools.sh test)
cd editor-studio
npm ci
npm run check
npm test
```

`./tools.sh test` also checks that every module in `scripts/` is sourced by `tools.sh`,
that every command of the usage text is handled by `scripts/cli.sh`, and that lifecycle safeguards
preserve systemd configuration and user data across install, update, recovery and uninstall. The
Git tests use an isolated temporary repository and do not change this checkout.

The full Studio suite uses optional `php-wasm` packages when installed
(`npm install --no-save php-wasm @php-wasm/node @php-wasm/universal`). Tests
that compare with the game repository expect the game checkout next to the developer
checkout of this repository (or symlinks/copies at the paths documented in those tests). The
production clean clone intentionally contains only this repository's code. Docker image builds
and live Zoraxy routing require Docker and cannot be verified by
the offline tests.

## Dedicated utilities server (standalone clone)

The stack is self-contained and needs no main game checkout; use the [README](README.md) to clone and install it.

`tools.sh prepare` creates the default local map, texture and translation paths. Set absolute
paths and `EDITOR_DB_HOST` in `.env` when those resources/database live elsewhere; existing values
are preserved. See [Settings](#settings-env) for the variable reference.

## Updating everything (both servers)

| server | one command | what it does |
| --- | --- | --- |
| game server | `sudo ../deploy.sh build release` | `git pull`, build server + testrunner + relay, then delegates to `tools.sh update` (rebuild + restart the utilities when Docker is present; `UPDATE_TOOLS=0` skips, `TOOLS_REQUIRED=1` makes it fatal) |
| game server | `sudo ../deploy.sh build-only release` | same build, no service restarts at all (fast compile check) |
| game server | `sudo ../deploy.sh test` | C++ testrunner |
| utilities server | `sudo ./tools.sh update` | fast-forward the clean code clone + rebuild all images + restart (+ doctor); config and bind data stay in `TOOLS_DATA_DIR` |
| utilities server | `sudo ./tools.sh test` | offline unit tests + health endpoints of the running stack |

First installation on the game server is `sudo ../deploy.sh service install`: it creates the
`mmoteeworlds-server`, `mmoteeworlds-relay` and replication-guard units with autostart and
delegates the utilities unit to `tools.sh install`. The old
`../deploy.sh service tools <action>` form still works as a deprecated alias for
`./tools.sh <action>`.

## Zoraxy

Zoraxy is the common entry point for every web tool. The gateway provisions one
default route file, `TOOLS_DATA_DIR/zoraxy/config/conf/proxy/web-tools.local.config`, from the
`*_UPSTREAM` values of `.env`: a host rule with alias `*`, a plain-HTTP listener
on `:80`, `BypassGlobalTLS: true`, and virtual directories `/studio/`,
`/translations/` and `/skins-api/`. Its only origin is Zoraxy's own static
server, which serves the landing page from `zoraxy/www/`.

The provisioner never deletes or replaces other Zoraxy route files, accounts,
certificates, or settings. It records a hash of the generated default route in
`TOOLS_DATA_DIR/zoraxy/config/.web-tools.local.config.sha256`. On later starts it updates that
route only if its contents still match the last version generated by the stack.
If a user edits the route in Zoraxy, or a user-owned/legacy file already has the
same name, the file is preserved and a warning is logged. Existing legacy files
without a hash are also preserved unless they exactly match the current default.

`root.config` is not written, so a root rule created in the web UI keeps
working; the `*` alias matches every `Host` header (IP address, `localhost`, a
domain) before Zoraxy could fall back to the root rule. The official v3.3.5
image starts its primary listener with TLS on internal port 443 and does not
expose inbound-port/TLS flags through its entrypoint: the secondary plain-HTTP
listener plus `BypassGlobalTLS` is what serves the public port without TLS,
while the published 443 (`ZORAXY_HTTPS_PORT`) is that primary TLS listener and
serves the same rule over HTTPS (a self-signed certificate until one is added
in the management UI).
The applications are still unpublished host ports.

After changing an upstream in `.env`, `sudo ./tools.sh zoraxy` applies it
without rebuilding **only if the managed route has not been edited in Zoraxy**.
If it has been customized, it is intentionally preserved; change the upstream
in the Zoraxy UI instead of letting a script overwrite user settings.

The same start also creates Zoraxy's `conf/version` when it is missing (the
number is read from `zoraxy -version=true` in the image) and never overwrites it:
the image runs with `CFGUPGRADE=false`, and the marker keeps Zoraxy from treating
the rule as a v3.0.7 file and rewriting it through old structs if that flag is
ever turned on.

`python3 zoraxy/provision.py --check` prints the proposed default rule without
changing anything. A route file that is not owned by the stack is never moved,
backed up-and-replaced, or deleted. Details: `zoraxy/README.md`.

The public gateway listens on `BIND_ADDRESS:ZORAXY_HTTP_PORT` (default
`0.0.0.0:80`) and on `BIND_ADDRESS:ZORAXY_HTTPS_PORT` (default `0.0.0.0:443`,
TLS).

The management UI is published only on `127.0.0.1:ZORAXY_ADMIN_PORT` (default
`8000`; inside the container it is always `8000`). Open
<http://127.0.0.1:8000/> on the Docker host (including Docker Desktop), or use
an SSH tunnel on a remote server:

```bash
ssh -L 8000:127.0.0.1:8000 user@server
# Open http://127.0.0.1:8000 and create the administrator on the first visit.
```

Compose uses the Zoraxy image's own healthcheck for this management listener.
Public HTTP/HTTPS routes are checked separately by `sudo ./tools.sh doctor`, so a
TLS redirect, certificate setup or user-edited proxy rule does not keep
`docker compose up --wait` waiting on the container.

**The first visit creates the administrator.** Zoraxy ships no default account: the page
shows *Account Setup* (username, password, confirmation, **Confirm**) until one exists, and
*Login* afterwards. Nothing in the stack generates a Zoraxy password, and there is none to find
in `.env` or in the logs.

When *Login* appears but the password is unknown (an account from an earlier install, a
forgotten one), the web UI has no reset. Drop the account table with Zoraxy's own flag and
create a new account on the next visit:

```bash
sudo ./tools.sh zoraxy-admin         # state: 0 accounts = the setup page will appear
sudo ./tools.sh zoraxy-admin-reset   # removes every Zoraxy login, keeps routes and certificates
```

Keep `NOAUTH=false`. The Compose service deliberately does not mount
`/var/run/docker.sock`: route management does not need it, and the socket would
give Zoraxy root-equivalent control of the Docker host. `TOOLS_DATA_DIR/zoraxy/config/` is
persistent state and must be backed up with the application data; it contains
accounts, the Zoraxy database, logs and any TLS certificates. Writing the route
file does not recreate those accounts. Plugins are optional and live in
`TOOLS_DATA_DIR/zoraxy/plugin/`.

For a public deployment, put Zoraxy behind a DNS name and configure TLS in its
management UI after the first login. For Discord avatars, set
`SKINS_PUBLIC_URL=https://tools.example.com/skins-api/render`; Discord must be
able to reach that URL. User-created routes and UI settings persist across
starts/restarts/reboots. Use the management UI for TLS, accounts and custom
routes; if you edit the stack's default route, the provisioner detects the change
and leaves it alone.

## Settings: `.env`

The file `TOOLS_DATA_DIR/.env` is created on the first run. Format: `KEY=value`, without quotes.

- Gateway ports and studio parameters are applied by restarting the service:
  `sudo systemctl restart mmoteeworlds-tools`. `*_UPSTREAM` values are applied
  by `sudo ./tools.sh zoraxy` only while the stack's default route remains
  unmodified; custom Zoraxy routes are preserved.
- `VITE_ADMIN_*` are baked into the build of the translation editor: after changing them run
  `sudo ./tools.sh build` (Windows: `run_docker_stack.bat start`).

| key | default | meaning |
| --- | --- | --- |
| `TZ` | `Etc/UTC` | time zone of the gateway container (log timestamps, certificates) |
| `BIND_ADDRESS` | `0.0.0.0` | address of the public gateway ports: `0.0.0.0` — every interface, `127.0.0.1` — this machine only |
| `ZORAXY_HTTP_PORT` | `80` | public HTTP port of Zoraxy; change it when port 80 is occupied |
| `ZORAXY_HTTPS_PORT` | `443` | public HTTPS port of Zoraxy (the TLS listener inside the container); change it when port 443 is occupied |
| `ZORAXY_ADMIN_PORT` | `8000` | management port, always published on `127.0.0.1`; use the same host-side port in an SSH tunnel |
| `ZORAXY_IMAGE` | `zoraxydocker/zoraxy:v3.3.5` | pinned gateway image; the stack mounts its entrypoint script and needs the Python 3 of the image |
| `STUDIO_UPSTREAM`, `TRANSLATIONS_UPSTREAM`, `SKINS_UPSTREAM` | `editor-studio:80`, `web-translate-editor:3001`, `skins-api:8000` | upstream `host:port` values written into the Zoraxy routes; normally no change is needed |
| `EDITOR_DB_HOST` | `host.docker.internal` | host of the game MySQL/MariaDB database |
| `EDITOR_DB_PORT`, `EDITOR_DB_NAME`, `EDITOR_DB_USER`, `EDITOR_DB_PASSWORD` | `3306`, `mrpg_shared`, `mrpg_user`, empty | access to the game database |
| `EDITOR_ADMIN_USER` | `admin` | login of the studio administrator |
| `EDITOR_STUDIO_INIT` | `1` | `1` — prepare/migrate the SQLite schema on container start; existing settings are preserved, and a fresh database is seeded from `.env`; `0` — skip initialization |
| `EDITOR_STUDIO_SYNC_CONFIG` | `0` | `1` — intentionally reapply `.env` settings to the existing Studio database; normally keep `0` |
| `EDITOR_ALLOW_REMOTE` | `1` | On a fresh database or explicit sync, `1` applies `EDITOR_ALLOWED_IPS`; existing network settings are otherwise preserved |
| `EDITOR_ALLOWED_IPS` | `127.0.0.1,::1,172.16.0.0/12,10.0.0.0/8,192.168.0.0/16` | networks the studio API is open to |
| `EDITOR_SKINS_API` | `/skins-api/render?` | address of `skins_api` for the browser, served by Zoraxy |
| `MAPS_DIR`, `MAPRES_DIR` | `./maps`, `./data/mapres` | directories of maps and textures, relative to `TOOLS_DATA_DIR` or absolute |
| `EDITOR_BASE_PATH` | `/studio` | external Studio path used for discovery/onboarding URLs and the session cookie; empty for standalone/root deployments |
| `PHP_MEMORY_LIMIT`, `PHP_UPLOAD_MAX_FILESIZE`, `PHP_POST_MAX_SIZE`, `PHP_MAX_EXECUTION_TIME` | empty | PHP limits; empty — the values of `apache-config.conf` |
| `TRANSLATION_ROOT` | `./server_lang` | the translations directory, relative to `TOOLS_DATA_DIR` or absolute |
| `VITE_ADMIN_USERNAME`, `VITE_ADMIN_PASSWORD_HASH` | `admin`, SHA-256 of `admin` | access to the translation editor (baked into the build) |
| `HOST_UID`, `HOST_GID` | owner of `TOOLS_DATA_DIR` | uid/gid of the translation editor; `tools.sh` supplies the default to Compose without editing `.env` |
| `EDITOR_STUDIO_UID`, `EDITOR_STUDIO_GID` | owner of `TOOLS_DATA_DIR` (or `33:33` for a root-owned data directory) | uid/gid of the Apache worker; `tools.sh` supplies the default to Compose without editing `.env` |
| `DISCORD_BOT_TOKEN` | empty | optional bot token instead of `[discord] token` in `bridge.cfg`; Econ passwords are per server in `bridge.cfg` and are not an `.env` setting |
| `SKINS_PUBLIC_URL` | empty | public Zoraxy URL of `skins_api` for Discord avatars, for example `https://tools.example.com/skins-api/render` |

Existing Editor Studio settings live in `TOOLS_DATA_DIR/editor-studio/data/editor-studio.sqlite` and are not
replaced by `.env` on restart. On first initialization, `.env` seeds a new database. If you
intentionally want to apply changed `.env` values to an existing database, recreate the container
to load the new environment, then run the one-shot sync while the default remains `0`:

```bash
sudo ./tools.sh compose up -d --force-recreate editor-studio
sudo ./tools.sh compose exec -e EDITOR_STUDIO_SYNC_CONFIG=1 editor-studio editor-studio-init
```

`TOOLS_LOG_FILE`, `LOG_DIR` and `TOOLS_STATE_DIR` are read from the environment of `tools.sh`
(not from `.env`), because the systemd unit needs them at install time: the unit log defaults to
`TOOLS_DATA_DIR/var/tools.log`. The directory must exist whenever the service starts — systemd opens
the file before any command in the unit runs.

The studio administrator password is not stored in `.env`: it is generated on the first start.
Change it in the studio settings or with the wrapper:

```bash
sudo ./tools.sh compose exec editor-studio php tools/init-db.php --password=NEW_PASSWORD
```

## Database

The studio connects to the game MySQL/MariaDB database. **Inside a container `127.0.0.1` is the
container itself**, so the database host is set explicitly: `EDITOR_DB_HOST=host.docker.internal`
(the database on this machine) or the address of the database in the network.

- Windows and macOS (Docker Desktop): `host.docker.internal` works out of the box, including for
  a database on `localhost`.
- Linux: the database must accept connections from the addresses of the Docker network. For
  MariaDB on the same machine:

  ```ini
  # /etc/mysql/mariadb.conf.d/60-mrpg.cnf
  bind-address = 0.0.0.0
  ```

  ```sql
  CREATE USER IF NOT EXISTS 'mrpg_user'@'172.%' IDENTIFIED BY 'password';
  GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES,
        CREATE TEMPORARY TABLES, LOCK TABLES, TRIGGER, SHOW VIEW
    ON mrpg_shared.* TO 'mrpg_user'@'172.%';
  FLUSH PRIVILEGES;
  ```

  ```bash
  sudo ufw allow from 172.16.0.0/12 to any port 3306   # if the firewall is enabled
  ```

  Then restart MariaDB and the utilities service. To check the connection use
  **Settings → Test connection** in the studio or `sudo ./tools.sh doctor`, which runs a
  `mysqli_connect` with the `EDITOR_DB_*` values from inside the studio container.

The complete database procedure — installing MariaDB 11.4 LTS from the official repository,
creating `mrpg_shared` on the central server and the optional per-game-server `mrpg_local`,
the accounts for the game server and for the studio, `60-mrpg.cnf` server settings that must
not be changed, the firewall and the connection checks — is section 3 of
[README.md](README.md#3-mariadb-for-the-game-database).

## Discord bridge

The bridge has **no web page**: it opens outbound connections only (to Discord and to the Econ
port of the game servers), so it does not appear in the landing page or behind a gateway path.
Everything about it is in its container log and in `doctor`:

```bash
sudo ./tools.sh bridge        # container state, config mode, token, last log lines
sudo ./tools.sh doctor        # token set? bridge.cfg readable? logged in?
sudo ./tools.sh logs discord-bridge   # follow the log ("is idle", "logged in as ...", Econ links)
```

There are two states, and both keep the container up (a token is not required to start it):

- **idle** — no bot token, or a `bridge.cfg` that the container cannot read. The log line says
  which of the two it is; the other utilities keep working.
- **logged in** — the token works and the bridge connects the configured servers.

The token is set in `TOOLS_DATA_DIR/tools/discord/bridge.cfg` (`[discord] token`) or in
`DISCORD_BOT_TOKEN` in `.env`. Each active `[server:TAG]` section must also have its own
`econ_password`; a password in `[econ]` or `ECON_PASSWORD` is no longer used. Copy an old shared
password to every server section yourself and remove any stale `.env` line; `tools.sh update`
never edits existing config files. After changing the bridge config restart the service:
`sudo systemctl restart mmoteeworlds-tools`.

The image runs as uid 10001 and mounts `bridge.cfg` read-only. `tools.sh prepare` creates the file
with mode `0640` and normalizes regular config-file permissions to that private group-readable
mode without changing contents; Compose grants the container the file's group, so the Discord
token and Econ passwords are not world-readable. This also repairs legacy `0600` and `0644` files.
If the file is a symlink or is managed manually, grant the container group read access to its
absolute path under `TOOLS_DATA_DIR` (for example, `/root/web-tools/tools/discord/bridge.cfg`):
`sudo chgrp 10001 -- /root/web-tools/tools/discord/bridge.cfg && sudo chmod 640 -- /root/web-tools/tools/discord/bridge.cfg`.

Inside the container `127.0.0.1` is the container itself, so in `bridge.cfg`:

- `host = host.docker.internal` in the `[econ]` section (or `econ_host` of a single server) when
  the game server runs on this machine. The game server must then listen on more than
  `localhost` (`ec_bindaddr` in `autoexec_server.cfg`), otherwise the container cannot reach
  its console;
- `SKINS_PUBLIC_URL` in `TOOLS_DATA_DIR/.env` (or `skin_api_url` in the `[bridge]` section) — the public
  Zoraxy address of `skins_api` (for example `https://tools.example.com/skins-api/render`):
  Discord downloads the avatars itself and cannot reach an address of the local network.

Log: `sudo ./tools.sh logs`. The lists of muted players are stored in the volume
`discord-state`. To check the settings and the reachability of the game server consoles run
`sudo ./tools.sh doctor`.

## skins_api in the studio

`EDITOR_SKINS_API=/skins-api/render?` is served by Zoraxy from the same gateway as
`/studio/`. The address works on any gateway port, and the **Check** button in the studio
settings passes as well. When the standalone Studio image is used without the full stack,
its Apache `/skins-api/` proxy handles the same path.

## Network and security

- Only Zoraxy publishes host ports: the HTTP gateway on `BIND_ADDRESS` (default `0.0.0.0`),
  the HTTPS gateway on `BIND_ADDRESS` (same address) and the management UI on `127.0.0.1:8000`.
  The management port never moves to `0.0.0.0`.
  Before the first start on a public server set `EDITOR_DB_PASSWORD`, the studio password and
  `VITE_ADMIN_*`, restrict `EDITOR_ALLOWED_IPS`, and forward only `ZORAXY_HTTP_PORT` and
  `ZORAXY_HTTPS_PORT` in the firewall.
- Keep management authentication enabled. The Docker socket is not mounted: the routes are
  plain files, and mounting the socket would grant root-equivalent host access.
- The studio API cannot detect "localhost" inside the container: requests arrive from the
  Zoraxy container. On a fresh database, `EDITOR_ALLOW_REMOTE=1` seeds the configured
  `EDITOR_ALLOWED_IPS` policy; the administrator password is still required. Existing policies
  are stored in SQLite and are not reset on container restarts. Use
  `EDITOR_STUDIO_SYNC_CONFIG=1` only when deliberately applying the `.env` policy again.
- The translation editor is open with the login `admin` and the password `admin` by default.
  Before publishing it to the network set `VITE_ADMIN_USERNAME` and `VITE_ADMIN_PASSWORD_HASH`
  in `.env` (`echo -n "your_password" | sha256sum`) and run
  `sudo ./tools.sh build`.
- `.env` holds the database password and the bot token — the file is not committed
  (`.gitignore`); on Linux `tools.sh` sets its mode to `600`.

## File permissions (Linux)

The studio and translation editor write into host-mounted directories. Compose uses explicit
`HOST_UID`/`HOST_GID` and `EDITOR_STUDIO_UID`/`EDITOR_STUDIO_GID` values from `.env` when set;
otherwise `tools.sh` passes the data-root owner's IDs to Compose for that invocation without
writing them into `.env`. A root-owned data root uses the non-root defaults `33:33` for Apache and
`1000:1000` for the translation editor.

`tools.sh prepare` creates missing bind directories and aligns a mismatched writable tree with the
container UID/GID; it does not change file contents. **Update does not run preparation, edit existing
user config, create bind/log paths, or change data ownership.** It stops with a diagnostic if a
required path is missing. If ownership is intentionally different, set the matching IDs in `.env`.
To choose an override just for installation, use
`sudo env TOOLS_UID=1000 TOOLS_GID=1000 ./tools.sh install`. `doctor` reports the actual owner,
mode and expected container writer; if writes fail, inspect the app logs before changing ownership:
`sudo ./tools.sh logs`.

## Studio SSH keys

The tab `System → SSH servers` runs commands on the game servers over SSH. Keep the key under the
data root and create it there (example for the existing `/root/web-tools` data root):

```bash
mkdir -p /root/web-tools/editor-studio/ssh-keys
ssh-keygen -t ed25519 -N "" -f /root/web-tools/editor-studio/ssh-keys/editor_studio_ed25519
```

To make the key visible to the studio, add this read-only bind mount to the `editor-studio`
service's `volumes` in `docker-compose.yml` and restart the stack:

```yaml
- type: bind
  source: '${TOOLS_DATA_DIR:-.}/editor-studio/ssh-keys'
  target: /run/editor-ssh-keys
  read_only: true
```

Enter `/run/editor-ssh-keys/editor_studio_ed25519` in the settings of the server.

## Compose passthrough

Use the wrapper for manual Compose commands too; it supplies the clean code path, data root,
`.env` and bridge config paths:

```bash
sudo ./tools.sh compose up -d --build --wait
sudo ./tools.sh compose logs zoraxy
sudo ./tools.sh compose exec editor-studio php tools/init-db.php --password=NEW_PASSWORD
sudo ./tools.sh compose down                 # containers only; keep data and volumes
```

On Windows, use `run_docker_stack.bat compose ...` with the same Compose arguments.

The Discord bridge is part of the stack like the others: without a token it waits and does
nothing.

## Where the data lives

| data | where |
| --- | --- |
| studio database, guests, requests | `TOOLS_DATA_DIR/editor-studio/data/` (`editor-studio.sqlite`) |
| scenarios | `TOOLS_DATA_DIR/editor-studio/scenarios/` |
| maps (read and write), textures (read only) | `MAPS_DIR`, `MAPRES_DIR` (relative to `TOOLS_DATA_DIR` by default) |
| Zoraxy accounts, database, logs, certificates and routes | `TOOLS_DATA_DIR/zoraxy/config/` |
| Zoraxy plugins and landing page | `TOOLS_DATA_DIR/zoraxy/plugin/`, `TOOLS_DATA_DIR/zoraxy/www/` |
| skin cache | inside the skins API container (ephemeral) |
| bridge config and state | `TOOLS_DATA_DIR/tools/discord/bridge.cfg`, volume `teeworlds-tools_discord-state` |
| translations | `TRANSLATION_ROOT` (relative to `TOOLS_DATA_DIR` by default) |

Docker volumes: `docker volume ls | grep teeworlds-tools`. The explicit command
`sudo ./tools.sh compose down -v` removes named volumes; it is not used by `install`, `stop`,
`restart`, `update` or `uninstall`. Bind-mounted data directories are not Docker volumes.

## Troubleshooting

The first step is always the same: `sudo ./tools.sh doctor` — it shows what
exactly is broken.

| symptom | what to do |
| --- | --- |
| `mmoteeworlds-tools.service` not found | `sudo ./tools.sh install` |
| the service does not start | `sudo ./tools.sh doctor`, then `sudo ./tools.sh logs` |
| `Failed to set up standard output … status=209/STDOUT` | the directory of the unit log is missing: systemd opens `TOOLS_LOG_FILE` (default `var/tools.log`) before it runs anything, so the directory must exist. `sudo mkdir -p <dir>`, then `sudo ./tools.sh install` |
| a port is busy | change `ZORAXY_HTTP_PORT` or `ZORAXY_HTTPS_PORT` in `.env` and restart the service; `tools.sh` warns about a busy gateway port in advance |
| the gateway starts but a tool returns 404 | run `sudo ./tools.sh zoraxy`, then `sudo ./tools.sh doctor` and inspect `sudo ./tools.sh logs zoraxy`; if the route was edited in the UI, update its origin there because scripts preserve it |
| a page shows a Zoraxy error page or a blank site | check the route in the Zoraxy UI and logs; a missing default route is created by `sudo ./tools.sh zoraxy`, but a user-owned or edited route is never overwritten |
| `… is not writable by www-data` in the studio log | see "File permissions"; restart the service through `tools.sh` |
| the studio does not start, the log shows a database preparation error | the container makes three attempts and stops; check permissions on `TOOLS_DATA_DIR/editor-studio/data` and run `sudo ./tools.sh install` |
| the studio answers `API редактора доступен только с localhost` or `Доступ с этого IP запрещён` | Set `EDITOR_ALLOW_REMOTE=1` and `EDITOR_ALLOWED_IPS` in `TOOLS_DATA_DIR/.env`, recreate `editor-studio` to load the environment, then run `sudo ./tools.sh compose exec -e EDITOR_STUDIO_SYNC_CONFIG=1 editor-studio editor-studio-init` once; saved settings are not overwritten on ordinary restarts |
| `Could not connect: …` in the studio | see "Database"; check `EDITOR_DB_*` |
| 502/503 on a gateway path | the corresponding application is not healthy: `sudo ./tools.sh doctor`, then `sudo ./tools.sh logs` |
| the bridge does not connect to the game server | `econ_host = host.docker.internal` and `ec_bindaddr` not `localhost`; check with `doctor` |
| the bridge does nothing, nothing about it in the web UI | it has no web page by design: `sudo ./tools.sh bridge` and `sudo ./tools.sh doctor`; the log line says "idle" (no token) or names the Econ links |
| the bridge log says `the Discord bridge cannot read … as uid 10001` | `sudo chgrp 10001 -- /root/web-tools/tools/discord/bridge.cfg && sudo chmod 640 -- /root/web-tools/tools/discord/bridge.cfg && sudo ./tools.sh restart` (replace `/root/web-tools` with the data root; the container runs as uid 10001 and receives the file group) |
| the bridge restarts all the time | invalid `bridge.cfg` or token: the container makes three attempts and stops, the reason is in its log |
| the Zoraxy UI shows *Login*, but no username or password is known | Zoraxy has no default account and the stack generates none: `sudo ./tools.sh zoraxy-admin` tells whether an account exists, `sudo ./tools.sh zoraxy-admin-reset` removes the accounts so that the *Account Setup* page comes back (routes and certificates are kept) |
| the Zoraxy UI shows *Account Setup* | that is the first visit: choose the username and password there and press **Confirm**; there is nothing to look up beforehand |

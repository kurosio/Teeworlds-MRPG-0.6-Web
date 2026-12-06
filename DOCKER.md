# Utilities in Docker

Every utility of the repository — Editor Studio and everything in `web-tools/tools` — is packed
into one stack behind **Zoraxy**: `docker-compose.yml`. Zoraxy is the only published HTTP
service; it routes public paths to the applications on the private Compose network.

| Ubuntu | Windows |
| --- | --- |
| `sudo ./tools.sh install` (in this directory) creates the systemd service `mmoteeworlds-tools`, enables autostart, provisions Zoraxy, builds the application images and starts the stack | double-click `web-tools\run_docker_stack.bat` |

| public path | service | upstream | data |
| --- | --- | --- | --- |
| `/` | Zoraxy landing page | `zoraxy/www/html/index.html` | `zoraxy/config`, `zoraxy/plugin` |
| `/studio/` | `editor-studio` (PHP + Apache) | `editor-studio:80` | `editor-studio/data`, `editor-studio/scenarios`, `maps`, `data/mapres` |
| `/skins-api/` | `skins-api` (FastAPI) | `skins-api:8000` | cache inside the container |
| `/translations/` | `web-translate-editor` (Node.js) | `web-translate-editor:3001` | `server_lang` |
| — | `discord-bridge` | outbound Discord/Econ only | `tools/discord/bridge.cfg`, volume `discord-state` |

Only Docker and Compose v2 (2.20 or newer) are needed for `tools.sh`. Zoraxy
route provisioning uses host Python 3.10+ when present, otherwise the one-shot
`zoraxy-provisioner` container's Python from the pinned image. Node.js, PHP, pip
packages and `cmake` are not required on the machine. `git` is needed only to
clone and update the repository.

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

`tools.sh` lives in this directory and needs nothing next to it: no main repository and no
`cmake` — only Docker and Compose v2 at runtime (plus systemd for the autostart unit; host
Python 3.10+ is optional). `git` is needed only for cloning and updates. The same script works when `web-tools` is a subdirectory of the main
repository, a git submodule, or a standalone clone on a dedicated utilities server.

Bare `./tools.sh` is the one-action form: on a terminal it opens the menu; without a terminal
(script, cron, fresh server) it runs `install` — everything, start to finish.

One run:

1. creates `web-tools/.env` from `.env.example` and `web-tools/tools/discord/bridge.cfg`
   from `bridge.cfg.example` when they are missing;
2. writes the uid/gid of the owner of `web-tools` into `.env` — the containers write into the
   host directories as that user;
3. prepares the optional service catalog and generated Compose include;
4. provisions `zoraxy/config/conf/proxy/root.config` and `web-tools.local.config` with the
   supported Zoraxy file format (no browser automation or private API);
5. creates `/etc/systemd/system/mmoteeworlds-tools.service` and enables autostart
   (`systemctl enable`); the log the unit writes is `web-tools/var/tools.log`
   (`TOOLS_LOG_FILE` overrides it, and the directory must exist before the
   service starts — systemd opens the file before any command of the unit runs);
6. builds the application images, pulls the pinned Zoraxy image, and starts the gateway and
   applications; the studio prepares its own database when its container starts;
7. prints the gateway URLs and the studio administrator password if this run generated one.

If something did not start, `tools.sh` prints the diagnostics at once: the service status,
the journal and the state of the containers.

Management:

```bash
sudo ./tools.sh doctor        # check the whole stack and learn what to fix
sudo ./tools.sh urls          # gateway and links to every tool
sudo ./tools.sh zoraxy        # reprovision routes and restart only the gateway
sudo ./tools.sh update        # fetch GitHub once, pull new images, cached rebuild, restart
sudo ./tools.sh status        # service and containers status
sudo ./tools.sh logs          # journal of the service and of the containers
sudo ./tools.sh build         # rebuild the images and restart
sudo ./tools.sh test          # Discord bridge unit tests + health endpoints
sudo ./tools.sh install       # recreate the service, rebuild the images and start
sudo systemctl start mmoteeworlds-tools      # stop | restart | status
```

Without systemd (or with `--no-systemd` / `TOOLS_NO_SYSTEMD=1`) the same commands run through
plain `docker compose` — no unit, no autostart.

`tools.sh doctor` checks Docker, Compose, `.env` and `bridge.cfg`, directory
permissions, Zoraxy route settings and the landing page, the unit and autostart, the state
and health of every container, the HTTP gateway, the studio administrator password, the
reachability of the game database and of the console of the game servers (Econ) for the
bridge. Every problem is marked `[FAIL]` or `[WARN]` together with what to do.

- `stop` runs `docker compose down`: the containers are removed, the data (directories and
  volumes) stays.
- After a reboot the service starts by itself — it runs after `docker.service`. It writes its
  log to `web-tools/var/tools.log`; `TOOLS_LOG_FILE` in the environment of `tools.sh` moves it
  (the directory is created by `install`, `start` and `restart`).
- `../deploy.sh build` (update and build of the game, in the main repository) delegates to
  `tools.sh update`: it pulls this repository, rebuilds the images and restarts the service.
  `UPDATE_TOOLS=0` skips that step, `TOOLS_REQUIRED=1` makes a tools failure fail the build.
- If Docker is not installed, the game update prints a warning and leaves the utilities alone;
  the game is updated as usual.
- The Discord bridge does not hold back the other utilities: if it fails to start, the service
  stays active and `doctor` reports it.

The studio administrator password after the first start:

```bash
sudo ./tools.sh logs
```

### Windows

Double-click `web-tools\run_docker_stack.bat`. One run:

1. creates `.env` and `bridge.cfg` from the examples;
2. provisions the Zoraxy route files;
3. builds the application images when they are missing or out of date and pulls Zoraxy;
4. starts the gateway and applications and waits until they are healthy;
5. prints the gateway URLs and the last lines of the studio log (the administrator password
   is there on the first run);
6. opens the Zoraxy landing page in the browser (`set NO_BROWSER=1` skips this).

Afterwards: `stop`, `restart`, `status`, `logs`.

## Quick add/remove of web services

Optional services are image-based and need no host Node.js, PHP or build tools.
The manager writes a generated Compose include and adds the matching Zoraxy
virtual directory. Application ports are never published on the host.

```bash
# Add any HTTP container that listens on one port.
sudo ./tools.sh add my-app \
  --image ghcr.io/example/my-app:latest --port 8080 --path /my-app/

# Optional named data volume and environment (both repeatable).
sudo ./tools.sh add another-app \
  --image ghcr.io/example/another:v1 --port 3000 --path /another/ \
  --volume data:/data --env MODE=production

sudo ./tools.sh services       # list name, path, image and port
sudo ./tools.sh urls           # include the new public links
sudo ./tools.sh remove my-app  # remove route/container; named volumes are kept
```

On a running stack, `add` and `remove` provision routes and restart the gateway
(and the systemd unit when present) immediately. On an inactive stack they only
update the catalog; the next `start` applies it. This is intentionally a
two-value/CLI workflow rather than a new control panel: Zoraxy has no stable
public rule-write API, and its container is not given the Docker socket.

The catalog is `zoraxy/services.json`; `docker-compose.services.yml` and
`zoraxy/www/html/services.json` are generated from it. All three are ignored by Git.
Run `./tools.sh services sync` after editing the catalog manually. Environment
values are stored in the mode-600 catalog and Compose file; do not commit them.
Only service names and public paths are copied to the landing page.

Rules and limits:

- Names are lowercase Compose service names; paths are lowercase prefixes with
  a trailing slash, for example `/my-app/`.
- Built-in paths and overlapping prefixes are protected. Each service gets its
  own path and is reachable only through Zoraxy.
- Only named volumes are accepted, for example `data:/data` or
  `assets:/assets:ro`. Host directories and the Docker socket are deliberately
  not exposed by this quick-add interface.
- Images must be reachable from the server. Private registries require
  `docker login` first. Pin a version or digest for reproducible deployments.
- Zoraxy strips the public prefix before forwarding. The application must
  serve correctly at `/`; configure its own base URL/redirects accordingly.
- `tools.sh update` pulls the current tags of these images together with the
  Zoraxy image, then performs a cached parallel rebuild of the bundled apps.

Windows uses the same catalog through the provisioner image:

```bat
run_docker_stack.bat services list
run_docker_stack.bat services add my-app --image ghcr.io/example/my-app:latest --port 8080 --path /my-app/
run_docker_stack.bat restart
run_docker_stack.bat services remove my-app
run_docker_stack.bat restart
run_docker_stack.bat update   rem GitHub pull, image pulls, cached rebuild and restart
```

## Tests

Offline tests need no running Docker daemon:

```bash
python3 -m unittest discover -s zoraxy -p 'test_*.py' -v
python3 -m unittest discover -s tools/discord/tests -v
cd editor-studio
npm ci
npm run check
npm test
npm run test:store
```

The full Studio suite uses optional `php-wasm` packages when installed
(`npm install --no-save php-wasm @php-wasm/node @php-wasm/universal`). Tests
that compare with the game repository expect the main checkout next to
`web-tools` (or symlinks/copies at the paths documented in those tests).
`tools.sh test` additionally checks the live gateway endpoints when the stack
is running. Docker image builds and live Zoraxy routing require Docker and
cannot be verified by the offline tests.

## Dedicated utilities server (standalone clone)

`tools.sh` and the whole stack are self-contained in this directory, so the utilities can run
on a separate server from a standalone clone of this repository (or of the `web-tools`
submodule — see `WEB_TOOLS_SUBMODULE.md` in the main repository's `docs/`):

```bash
git clone https://github.com/kurosio/Teeworlds-MRPG-0.6-Web.git web-tools
cd web-tools
sudo ./tools.sh install     # Docker check/install, .env, unit + autostart, build, start
sudo ./tools.sh doctor      # verify everything
```

The defaults (`../maps`, `../data/mapres`, `../server_lang`) are relative to `web-tools/` and
assume the main repository next to it. On a standalone clone they do not exist, so on the first
run `tools.sh` detects the standalone checkout, rewrites the three defaults to local directories
inside it — `maps/`, `data/mapres/`, `server_lang/` — and creates them. Copy your maps, textures
and translations there. The rewritten values keep the `./` path form (`MAPS_DIR=./maps`), because
Compose treats a bare `MAPS_DIR=maps` as the name of a Docker volume and then refuses to load the
project (`service "editor-studio" refers to undefined volume maps`); `.env` files that already
contain such bare values are normalized on the next `tools.sh` run. Explicitly configured paths
are never rewritten; to use directories elsewhere on this server, set absolute paths in `.env`
instead:

```ini
MAPS_DIR=/srv/mrpg/maps
MAPRES_DIR=/srv/mrpg/data/mapres
TRANSLATION_ROOT=/srv/mrpg/server_lang
EDITOR_DB_HOST=<database host reachable from this server>
```

One-command updates from then on:

```bash
sudo ./tools.sh update      # git pull + rebuild + restart (+ doctor summary)
sudo ./tools.sh test        # Discord bridge unit tests + health endpoints
sudo ./tools.sh logs        # service journal + container logs
```

On a machine without systemd, `./tools.sh start --no-systemd` (or
`TOOLS_NO_SYSTEMD=1 ./tools.sh update`) runs everything through plain `docker compose`.

## Updating everything (both servers)

| server | one command | what it does |
| --- | --- | --- |
| game server | `sudo ../deploy.sh build release` | `git pull`, build server + testrunner + relay, then delegates to `tools.sh update` (rebuild + restart the utilities when Docker is present; `UPDATE_TOOLS=0` skips, `TOOLS_REQUIRED=1` makes it fatal) |
| game server | `sudo ../deploy.sh build-only release` | same build, no service restarts at all (fast compile check) |
| game server | `sudo ../deploy.sh test` | C++ testrunner |
| utilities server | `sudo ./tools.sh update` | `git pull` of this repository + rebuild all images + restart (+ doctor) |
| utilities server | `sudo ./tools.sh test` | Discord bridge unit tests in its image + health endpoints |

First installation on the game server is `sudo ../deploy.sh service install`: it creates the
`mmoteeworlds-server`, `mmoteeworlds-relay` and replication-guard units with autostart and
delegates the utilities unit to `tools.sh install`. The old
`../deploy.sh service tools <action>` form still works as a deprecated alias for
`./tools.sh <action>`.

## Zoraxy

Zoraxy is the common entry point for every web tool. `tools.sh` creates two
route files before the first start:

- `zoraxy/config/conf/proxy/root.config` — the default route and `/` landing page;
- `zoraxy/config/conf/proxy/web-tools.local.config` — the host rule with virtual
  directories `/studio/`, `/translations/`, `/skins-api/` and any optional
  services from `zoraxy/services.json`.

The rules are standard Zoraxy JSON configuration, not a private API. The
provisioner is idempotent, writes atomically, and refuses to overwrite a rule
that does not carry its `managed-by-teeworlds-tools` tag. It does not automate
an administrator login, session cookie or CSRF token. After changing an
upstream in `.env`, apply it without rebuilding the applications:

```bash
sudo ./tools.sh zoraxy
```

The public gateway listens on `BIND_ADDRESS:ZORAXY_HTTP_PORT` (default
`127.0.0.1:80`). The applications are reachable only on the Compose network.
The official v3.3.5 image starts its primary listener with TLS on internal port
443 and does not expose inbound-port/TLS flags through its entrypoint. The
managed wildcard host rule therefore supplies a secondary plain-HTTP listener
on container port 80. The applications are still unpublished host ports.

The management UI is published only on `127.0.0.1:ZORAXY_ADMIN_PORT` (default
`8000`). Open <http://127.0.0.1:8000/> on the Docker host (including Docker
Desktop), or use an SSH tunnel on a remote server:

```bash
ssh -L 8000:127.0.0.1:8000 user@server
# Open http://127.0.0.1:8000 and create the administrator on the first visit.
```

Keep `NOAUTH=false`. The Compose service deliberately does not mount
`/var/run/docker.sock`: route management does not need it, and the socket would
give Zoraxy root-equivalent control of the Docker host. `zoraxy/config/` is
persistent state and must be backed up with the application data; it contains
accounts, the Zoraxy database, logs and any TLS certificates. The route
provisioner does not recreate those accounts. Plugins are optional and live in
`zoraxy/plugin/`.

For a public deployment, put Zoraxy behind a DNS name and configure TLS in its
management UI after the first login. For Discord avatars, set
`SKINS_PUBLIC_URL=https://tools.example.com/skins-api/render`; Discord must be
able to reach that URL. The systemd unit's `ExecStartPre` rewrites the routes
on every start/restart/reboot, so use the management UI for TLS and account
settings, not for the three managed virtual directories.

## Settings: `.env`

The file `web-tools/.env` is created on the first run. Format: `KEY=value`, without quotes.

- Gateway ports, upstreams, paths and studio parameters are applied by a restart:
  `sudo systemctl restart mmoteeworlds-tools`. After changing only an upstream, use
  `sudo ./tools.sh zoraxy` to reprovision routes and restart just the gateway.
- `VITE_ADMIN_*` are baked into the build of the translation editor: after changing them run
  `sudo ./tools.sh build` (Windows: `run_docker_stack.bat start`).

| key | default | meaning |
| --- | --- | --- |
| `BIND_ADDRESS` | `127.0.0.1` | address of the public gateway port: `127.0.0.1` — this machine only, `0.0.0.0` — the whole network |
| `ZORAXY_HTTP_PORT` | `80` | public HTTP port of Zoraxy; change it when port 80 is occupied |
| `ZORAXY_ADMIN_PORT` | `8000` | management port, always published on `127.0.0.1`; use the same host-side port in an SSH tunnel |
| `ZORAXY_IMAGE` | `zoraxydocker/zoraxy:v3.3.5` | pinned gateway image; must include Python 3.10+ for the one-shot provisioner |
| `STUDIO_UPSTREAM`, `TRANSLATIONS_UPSTREAM`, `SKINS_UPSTREAM` | `editor-studio:80`, `web-translate-editor:3001`, `skins-api:8000` | upstream `host:port` values written into the Zoraxy routes; normally no change is needed |
| `EDITOR_DB_HOST` | `host.docker.internal` | host of the game MySQL/MariaDB database |
| `EDITOR_DB_PORT`, `EDITOR_DB_NAME`, `EDITOR_DB_USER`, `EDITOR_DB_PASSWORD` | `3306`, `mrpg_shared`, `mrpg_user`, empty | access to the game database |
| `EDITOR_ADMIN_USER` | `admin` | login of the studio administrator |
| `EDITOR_STUDIO_INIT` | `1` | `1` — the studio prepares its database on every container start; `0` — leave the database alone |
| `EDITOR_ALLOW_REMOTE` | `1` | `1` — apply `EDITOR_ALLOWED_IPS`; `0` — leave the network rules in the studio database alone |
| `EDITOR_ALLOWED_IPS` | `127.0.0.1,::1,172.16.0.0/12,10.0.0.0/8,192.168.0.0/16` | networks the studio API is open to |
| `EDITOR_SKINS_API` | `/skins-api/render?` | address of `skins_api` for the browser, served by Zoraxy |
| `MAPS_DIR`, `MAPRES_DIR` | `../maps`, `../data/mapres` | directories of maps and textures (paths on the machine) |
| `EDITOR_BASE_PATH` | `/studio` | external Studio path used for discovery/onboarding URLs and the session cookie; empty for standalone/root deployments |
| `EDITOR_STUDIO_TRUSTED_PROXIES` | `zoraxy` | trusted Compose service name or proxy IP/CIDR, comma-separated; Docker names are resolved per request |
| `PHP_MEMORY_LIMIT`, `PHP_UPLOAD_MAX_FILESIZE`, `PHP_POST_MAX_SIZE`, `PHP_MAX_EXECUTION_TIME` | empty | PHP limits; empty — the values of `apache-config.conf` |
| `TRANSLATION_ROOT` | `../server_lang` | the `server_lang` directory |
| `VITE_ADMIN_USERNAME`, `VITE_ADMIN_PASSWORD_HASH` | `admin`, SHA-256 of `admin` | access to the translation editor (baked into the build) |
| `HOST_UID`, `HOST_GID` | owner of `web-tools` | uid/gid of the translation editor (filled in by `tools.sh`) |
| `EDITOR_STUDIO_UID`, `EDITOR_STUDIO_GID` | owner of `web-tools` | uid/gid of the Apache worker (filled in by `tools.sh`) |
| `DISCORD_BOT_TOKEN`, `ECON_PASSWORD` | empty | bot token and econ password instead of `bridge.cfg` |
| `SKINS_PUBLIC_URL` | empty | public Zoraxy URL of `skins_api` for Discord avatars, for example `https://tools.example.com/skins-api/render` |

`TOOLS_LOG_FILE`, `LOG_DIR` and `TOOLS_STATE_DIR` are read from the environment of `tools.sh`
(not from `.env`), because the systemd unit needs them at install time: the unit log defaults to
`web-tools/var/tools.log`. The directory must exist whenever the service starts — systemd opens
the file before any command in the unit runs.

The studio administrator password is not stored in `.env`: it is generated on the first start.
Change it in the studio settings or with this command (from the `web-tools` directory):

```bash
docker compose exec editor-studio php tools/init-db.php --password=NEW_PASSWORD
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
  # /etc/mysql/mariadb.conf.d/50-server.cnf
  bind-address = 0.0.0.0
  ```

  ```sql
  GRANT ALL PRIVILEGES ON mrpg_shared.* TO 'mrpg_user'@'172.%' IDENTIFIED BY 'password';
  FLUSH PRIVILEGES;
  ```

  ```bash
  sudo ufw allow from 172.16.0.0/12 to any port 3306   # if the firewall is enabled
  ```

  Then restart MariaDB and the utilities service. To check the connection use
  **Settings → Test connection** in the studio.

## Discord bridge

The bridge container starts together with the stack. Until a bot token is set it waits and does
nothing (its log explains how to set the token); the other utilities keep working.

The token is set in `web-tools/tools/discord/bridge.cfg` (`[discord] token`) or in
`DISCORD_BOT_TOKEN` in `.env`. After changing it restart the service:
`sudo systemctl restart mmoteeworlds-tools`.

Inside the container `127.0.0.1` is the container itself, so in `bridge.cfg`:

- `host = host.docker.internal` in the `[econ]` section (or `econ_host` of a single server) when
  the game server runs on this machine. The game server must then listen on more than
  `localhost` (`ec_bindaddr` in `autoexec_server.cfg`), otherwise the container cannot reach
  its console;
- `SKINS_PUBLIC_URL` in `.env` (or `skin_api_url` in the `[bridge]` section) — the public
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

- Only Zoraxy publishes host ports: the HTTP gateway on `127.0.0.1` by default and the
  management UI on `127.0.0.1:8000`. The management port never moves to `0.0.0.0`. For
  network access set `BIND_ADDRESS=0.0.0.0`, restrict `EDITOR_ALLOWED_IPS`, replace the
  default passwords, and forward only `ZORAXY_HTTP_PORT`.
- Keep management authentication enabled. The Docker socket is not mounted: route
  provisioning uses files, and mounting the socket would grant root-equivalent host access.
- Zoraxy preserves client-supplied `X-Forwarded-For` and `X-Real-IP` values. Studio trusts
  those headers only when its immediate peer is in `EDITOR_STUDIO_TRUSTED_PROXIES`, and
  walks the forwarding chain from the trusted side. The default trusts only the Zoraxy
  service, not the whole Docker network. HTTPS forwarded by the gateway also marks the
  session cookie `Secure`.
- The studio API cannot detect "localhost" inside the container: the request arrives from the
  gateway of the Docker network. The rule "localhost only" is therefore replaced with the list
  `EDITOR_ALLOWED_IPS` (the administrator password is required in any case).
  `EDITOR_ALLOW_REMOTE=0` disables this replacement.
- The translation editor is open with the login `admin` and the password `admin` by default.
  Before publishing it to the network set `VITE_ADMIN_USERNAME` and `VITE_ADMIN_PASSWORD_HASH`
  in `.env` (`echo -n "your_password" | sha256sum`) and run
  `sudo ./tools.sh build`.
- `.env` holds the database password and the bot token — the file is not committed
  (`.gitignore`); on Linux `tools.sh` sets its mode to `600`.

## File permissions (Linux)

The studio and the translation editor write into directories of the machine, so `tools.sh`
writes the uid/gid of the owner of `web-tools` into `.env`: `HOST_UID`, `HOST_GID` (translation
editor) and `EDITOR_STUDIO_UID`, `EDITOR_STUDIO_GID` (Apache worker of the studio). The files
stay yours.

If the project belongs to `root`, the studio stays on uid 33 (`www-data` — Apache does not run
as root) and the directories `editor-studio/data`, `editor-studio/scenarios` and `maps` get the
owner `33:33`. To disable this:
`sudo env TOOLS_FIX_PERMISSIONS=0 ./tools.sh install`.

To set other uid/gid: `sudo env TOOLS_UID=1000 TOOLS_GID=1000 ./tools.sh install`,
or write the values into `.env` by hand. If a directory is not writable, the studio container
writes about it in its log and stops: `sudo ./tools.sh logs`.

## Studio SSH keys

The tab `System → SSH servers` runs commands on the game servers over SSH. The key is created
by hand:

```bash
mkdir -p web-tools/editor-studio/ssh-keys
ssh-keygen -t ed25519 -N "" -f web-tools/editor-studio/ssh-keys/editor_studio_ed25519
```

To make the key visible to the studio:

1. uncomment the line `./editor-studio/ssh-keys:/run/editor-ssh-keys:ro` in
   `docker-compose.yml`;
2. restart the service;
3. enter the path inside the container in the settings of the server:
   `/run/editor-ssh-keys/editor_studio_ed25519`.

## Running without tools.sh (plain Docker Compose)

No host Python is needed: the one-shot `zoraxy-provisioner` service writes the route files
inside the pinned Zoraxy image. Run it once before the first startup and after upstream
changes:

```bash
cd web-tools
cp .env.example .env
cp tools/discord/bridge.cfg.example tools/discord/bridge.cfg
docker compose run --rm --no-deps zoraxy-provisioner          # create/update managed routes
docker compose up -d --build --wait                        # applications, health checks, gateway
docker compose logs zoraxy-provisioner                      # managed routes
docker compose logs zoraxy                                 # loaded routes and gateway startup
docker compose logs editor-studio                          # administrator password on the first run
docker compose down                                        # stop everything, keep data
```

The provisioner is intentionally not part of a plain `up` or `up --wait`; invoke it with
`docker compose run --rm --no-deps zoraxy-provisioner` (or use `./tools.sh zoraxy`). The
Discord bridge is part of the stack like the others: without a token it waits and does
nothing.

## Where the data lives

| data | where |
| --- | --- |
| studio database, guests, requests | `web-tools/editor-studio/data/` (`editor-studio.sqlite`) |
| scenarios | `web-tools/editor-studio/scenarios/` |
| maps (read and write), textures (read only) | `MAPS_DIR`, `MAPRES_DIR` |
| Zoraxy accounts, database, logs, certificates and routes | `zoraxy/config/` |
| Zoraxy plugins and landing page | `zoraxy/plugin/`, `zoraxy/www/` |
| skin cache | inside the skins API container (ephemeral) |
| bridge config and state | `web-tools/tools/discord/bridge.cfg`, volume `teeworlds-tools_discord-state` |
| translations | `TRANSLATION_ROOT` |

Docker volumes: `docker volume ls | grep teeworlds-tools`. Complete removal together with the
data: `docker compose down -v`.

## Troubleshooting

The first step is always the same: `sudo ./tools.sh doctor` — it shows what
exactly is broken.

| symptom | what to do |
| --- | --- |
| `mmoteeworlds-tools.service` not found | `sudo ./tools.sh install` |
| the service does not start | `sudo ./tools.sh doctor`, then `sudo ./tools.sh logs` |
| `Failed to set up standard output … status=209/STDOUT` | the unit log directory is missing: `TOOLS_LOG_FILE` (default `web-tools/var/tools.log`) is opened by systemd before `ExecStartPre` runs. `sudo mkdir -p <dir>`, then `sudo ./tools.sh install` |
| a port is busy | change `ZORAXY_HTTP_PORT` in `.env` and restart the service; `tools.sh` warns about a busy gateway port in advance |
| the gateway starts but a tool returns 404 | run `sudo ./tools.sh zoraxy`, then `sudo ./tools.sh doctor` and `sudo ./tools.sh logs zoraxy` |
| `Refusing to overwrite unmanaged Zoraxy rule` | back up and remove the conflicting `root.config` or `web-tools.local.config`, then run `sudo ./tools.sh zoraxy` |
| `… is not writable by www-data` in the studio log | see "File permissions"; restart the service through `tools.sh` |
| the studio does not start, the log shows a database preparation error | the container makes three attempts and stops; fix the permissions of `editor-studio/data` and run `sudo ./tools.sh install` |
| `The editor API is available from localhost only` | `EDITOR_ALLOW_REMOTE=1`, the needed networks in `EDITOR_ALLOWED_IPS`, then restart the service |
| `Could not connect: …` in the studio | see "Database"; check `EDITOR_DB_*` |
| 502/503 on a gateway path | the corresponding application is not healthy: `sudo ./tools.sh doctor`, then `sudo ./tools.sh logs` |
| the bridge does not connect to the game server | `econ_host = host.docker.internal` and `ec_bindaddr` not `localhost`; check with `doctor` |
| the bridge does nothing | no bot token in `bridge.cfg`; see "Discord bridge" |
| the bridge restarts all the time | invalid `bridge.cfg` or token: the container makes three attempts and stops, the reason is in its log |

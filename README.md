# Teeworlds MRPG Web

All web services run in a single Docker Compose stack behind Zoraxy.

| Service | Path | Purpose |
| --- | --- | --- |
| Zoraxy | `/` | Gateway, landing page and management UI |
| Editor Studio | `/studio/` | Maps, database, quests and scenarios |
| Translation editor | `/translations/` | Server language files |
| Skins API | `/skins-api/` | Skin rendering |
| Discord bridge | — (no web page: `./tools.sh bridge` shows its state) | Outbound Discord and game-server connections |

Only the Zoraxy ports are published on the host (HTTP, HTTPS and the
loopback-only management UI). All other services communicate over the internal
Compose network. The gateway creates its managed route if absent and preserves
user-owned or UI-edited routes.

## 1. Requirements

- Linux with systemd (recommended), or Windows with Docker Desktop.
- Git.
- Docker Compose 2.20 or newer. `tools.sh` offers to install Docker if it is missing.

Python, Node.js, PHP and build tools are not required on the host: every
application is built inside its image.

## 2. Step-by-step installation on Ubuntu/Debian: from apt-get to the first Docker start

If Docker Engine and Docker Compose 2.20 or newer are already installed, skip
steps 1–3 and continue with step 4.

### Step 1 — Update apt and install prerequisites

```bash
sudo apt-get update
sudo apt-get install -y ca-certificates curl git
```

### Step 2 — Add Docker's official repository

```bash
sudo install -m 0755 -d /etc/apt/keyrings
. /etc/os-release
sudo curl -fsSL "https://download.docker.com/linux/$ID/gpg" \
  -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/$ID $VERSION_CODENAME stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list > /dev/null
```

These commands support Ubuntu and Debian. `$ID` and `$VERSION_CODENAME` are read
from `/etc/os-release`.

### Step 3 — Install Docker Engine and Compose

```bash
sudo apt-get update
sudo apt-get install -y \
  docker-ce docker-ce-cli containerd.io docker-buildx-plugin docker-compose-plugin
sudo systemctl enable --now docker

sudo docker info
sudo docker compose version
```

Confirm that `docker compose version` reports version 2.20 or newer. The
`docker` group is optional because `tools.sh` is run through `sudo`.

### Step 4 — Download web-tools

```bash
git clone https://github.com/kurosio/Teeworlds-MRPG-0.6-Web.git web-tools
cd web-tools
```

### Step 5 — Prepare and edit the configuration

Create `.env`, `tools/discord/bridge.cfg` and the mounted directories without
starting the containers:

```bash
sudo ./tools.sh prepare
sudo nano .env
sudo nano tools/discord/bridge.cfg
```

Set the values required for your server:

- `EDITOR_DB_HOST`, `EDITOR_DB_PORT`, `EDITOR_DB_NAME`, `EDITOR_DB_USER` and
  `EDITOR_DB_PASSWORD` — access to the game MySQL/MariaDB database.
  `host.docker.internal` reaches a database on the Docker host.
- `BIND_ADDRESS` — `0.0.0.0` (default) for network access, `127.0.0.1` for
  local-only access.
- `ZORAXY_HTTP_PORT` — defaults to `80`; change it if that port is occupied.
- `ZORAXY_HTTPS_PORT` — defaults to `443`; the HTTPS gateway port, change it if
  that port is occupied.
- `DISCORD_BOT_TOKEN` in `.env` or `token` in the `[discord]` section of
  `tools/discord/bridge.cfg`. Without a token, the bridge remains idle.
- For a game server on the same host, set `host = host.docker.internal` in the
  `[econ]` section of `tools/discord/bridge.cfg`.

Use `KEY=value` in `.env`, without quotes. Maps, textures and translations can
stay in the local `maps/`, `data/mapres/` and `server_lang/` directories or use
absolute paths through `MAPS_DIR`, `MAPRES_DIR` and `TRANSLATION_ROOT`.

### Step 6 — Perform the first start

```bash
sudo ./tools.sh install
```

`install` builds the application images, pulls the pinned Zoraxy image, creates
the systemd unit, starts the containers, waits for the health checks and enables
autostart. The first build can take several minutes. It does not clear Zoraxy
accounts, certificates, user routes, or application data. The gateway creates its
default route if absent and preserves any user-edited route on later starts.

On a server without systemd, start the same stack without an autostart unit:

```bash
sudo ./tools.sh install --no-systemd
```

## 3. First start and access

Check the service and print the application URLs:

```bash
sudo ./tools.sh status
sudo ./tools.sh urls
```

For local access, open <http://127.0.0.1/>. For remote access without exposing
port 80, create an SSH tunnel from your computer:

```bash
ssh -L 8080:127.0.0.1:80 user@server
```

Then open <http://127.0.0.1:8080/>. With the default `BIND_ADDRESS=0.0.0.0`
the gateway is reachable directly at `http://SERVER_IP/` (and at
`https://SERVER_IP/` once a certificate is configured in Zoraxy): allow TCP
ports 80 and 443 in the server firewall.

The Zoraxy management UI remains on loopback port 8000. Access it through an
SSH tunnel:

```bash
ssh -L 8000:127.0.0.1:8000 user@server
```

Then open <http://127.0.0.1:8000/>.

**There is no default Zoraxy login and no password is generated for it.** On the
very first visit the page shows **Account Setup** — one username field, a
password and a password confirmation, with a green **Confirm** button. Type the
administrator username and password you want there; nothing has to be created
beforehand. Afterwards the same page becomes **Login** and accepts that account.

If you see **Login** instead of **Account Setup**, an account already exists:
either you (or somebody else) created it earlier, or this container still uses
an older `zoraxy/config/` directory. Log in with that account, or drop every
Zoraxy login so that the setup page comes back:

```bash
sudo ./tools.sh zoraxy-admin          # is an account there, and where to sign in
sudo ./tools.sh zoraxy-admin-reset    # remove the accounts, create a new one
```

The reset removes only the logins. Routes, certificates and the rest of
`zoraxy/config/` stay as they are. It requires an interactive confirmation and
is refused when called without a terminal.

The Editor Studio administrator password is printed in the log on first start:

```bash
sudo ./tools.sh logs editor-studio
```

## 4. Essential commands

```bash
sudo ./tools.sh restart      # restart the stack
sudo ./tools.sh zoraxy       # reconcile the stack; preserve Zoraxy user edits
sudo ./tools.sh zoraxy-admin # Zoraxy management login: exists, where to sign in
sudo ./tools.sh update       # update sources and images, then restart
sudo ./tools.sh stop         # stop containers while keeping data
sudo ./tools.sh logs         # service and container logs
sudo ./tools.sh doctor       # check the installation and diagnose problems
sudo ./tools.sh test         # run the offline tests and the health checks
```

The Discord bridge is part of the stack, but it never shows a web page: it only
connects outwards, to Discord and to the Econ port of the game servers. Its state
is in its own log:

```bash
sudo ./tools.sh bridge        # container, config, token, last log lines
sudo ./tools.sh doctor        # token set? config readable? logged in?
sudo ./tools.sh logs discord-bridge   # follow the log ("is idle", "logged in", Econ links)
```

Run `sudo ./tools.sh` without arguments to open the interactive menu.

## 5. Configuration and data

- Main settings: `.env`; bot token and Econ password: `tools/discord/bridge.cfg`.
- Zoraxy accounts, certificates and routes: `zoraxy/config/`.
- Editor Studio database and scenarios: `editor-studio/data/` and `editor-studio/scenarios/`.
- Maps, textures and translations: `MAPS_DIR`, `MAPRES_DIR`, `TRANSLATION_ROOT`
  (default `maps/`, `data/mapres/` and `server_lang/` in this directory).

The gateway is published on `BIND_ADDRESS` (default `0.0.0.0`), on HTTP
(`ZORAXY_HTTP_PORT`, default `80`) and HTTPS (`ZORAXY_HTTPS_PORT`, default
`443`); the management UI only on `127.0.0.1`. Before exposing the stack, set
`EDITOR_DB_PASSWORD`, the studio password and `VITE_ADMIN_*`, restrict
`EDITOR_ALLOWED_IPS`, and configure HTTPS in Zoraxy. The Docker socket is never
mounted into containers.

## 6. Adding another web service

Add the container to `docker-compose.yml` (image, `expose` port, `networks:
[tools-net]`) and one line to `ROUTES` in `zoraxy/provision.py`; `./tools.sh
zoraxy` then serves it on its own path. A service never publishes a host port.

## Windows

Install Docker Desktop and run `run_docker_stack.bat`. Supported commands are
`start`, `stop`, `restart`, `update`, `status`, `logs` and `doctor`.

## Documentation

- [STRUCTURE.md](STRUCTURE.md) — the map of the repository: which file does what and
  which guide to read next.
- [DOCKER.md](DOCKER.md) — installation, database, Zoraxy and maintenance.
- [zoraxy/README.md](zoraxy/README.md) — route configuration.

License: [LICENSE](LICENSE).

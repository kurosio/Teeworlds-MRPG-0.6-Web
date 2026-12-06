# Teeworlds MRPG Web

All web services run in a single Docker Compose stack behind Zoraxy.

| Service | Path | Purpose |
| --- | --- | --- |
| Zoraxy | `/` | Gateway, landing page and management UI |
| Editor Studio | `/studio/` | Maps, database, quests and scenarios |
| Translation editor | `/translations/` | Server language files |
| Skins API | `/skins-api/` | Skin rendering |
| Discord bridge | — | Outbound Discord and game-server connections |

Only the Zoraxy port is published on the host. All other services communicate
over the internal Compose network.

## 1. Requirements

- Linux with systemd (recommended).
- Git.
- Docker Compose 2.20 or newer. `tools.sh` offers to install Docker if it is missing.

Python, Node.js, PHP and build tools are not required on the host.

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

Create `.env`, `tools/discord/bridge.cfg`, data directories and Zoraxy routes
without starting the containers:

```bash
sudo ./tools.sh prepare
sudo nano .env
sudo nano tools/discord/bridge.cfg
```

Set the values required for your server:

- `EDITOR_DB_HOST`, `EDITOR_DB_PORT`, `EDITOR_DB_NAME`, `EDITOR_DB_USER` and
  `EDITOR_DB_PASSWORD` — access to the game MySQL/MariaDB database.
  `host.docker.internal` reaches a database on the Docker host.
- `BIND_ADDRESS` — keep `127.0.0.1` for local-only access, or set `0.0.0.0`
  before the first start to allow network access.
- `ZORAXY_HTTP_PORT` — defaults to `80`; change it if that port is occupied.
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

`install` builds the application images, pulls the pinned Zoraxy image, starts
the containers, waits for health checks and enables autostart through systemd.
The first build can take several minutes.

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

Then open <http://127.0.0.1:8080/>. To expose HTTP directly instead, set
`BIND_ADDRESS=0.0.0.0`, restart with `sudo ./tools.sh restart`, allow TCP port 80
in the server firewall and open `http://SERVER_IP/`.

The Zoraxy management UI remains on loopback port 8000. Access it through an
SSH tunnel and create the administrator account on the first visit:

```bash
ssh -L 8000:127.0.0.1:8000 user@server
```

Then open <http://127.0.0.1:8000/>.

The Editor Studio administrator password is printed in the log on first start:

```bash
sudo ./tools.sh logs editor-studio
```

## 4. Essential commands

```bash
sudo ./tools.sh restart      # restart the stack
sudo ./tools.sh update       # update sources and images, then restart
sudo ./tools.sh stop         # stop containers while keeping data
sudo ./tools.sh logs         # service and container logs
sudo ./tools.sh doctor       # check the installation and diagnose problems
sudo ./tools.sh test         # run tests and health checks
```

Run `sudo ./tools.sh` without arguments to open the interactive menu.

## 5. Configuration and data

- Main settings: `.env`; bot token and Econ password: `tools/discord/bridge.cfg`.
- Zoraxy accounts, certificates and routes: `zoraxy/config/`.
- Editor Studio database and scenarios: `editor-studio/data/` and `editor-studio/scenarios/`.
- Maps, textures and translations: `MAPS_DIR`, `MAPRES_DIR`, `TRANSLATION_ROOT`.
  A standalone clone defaults to `maps/`, `data/mapres/` and `server_lang/`.

By default, the gateway and management UI are available only on loopback. Before
public access, set `BIND_ADDRESS`, restrict `EDITOR_ALLOWED_IPS`, change all
default passwords and configure HTTPS in Zoraxy. The Docker socket is never
mounted into containers.

## 6. Adding and removing services

```bash
sudo ./tools.sh add my-app \
  --image ghcr.io/example/my-app:latest --port 8080 --path /my-app/

sudo ./tools.sh services
sudo ./tools.sh remove my-app
```

Additional services run only from images, receive a dedicated path in Zoraxy and
do not publish host ports. Named volumes are kept after removal.

## Windows

Install Docker Desktop and run `run_docker_stack.bat`. Supported commands are
`start`, `stop`, `restart`, `update`, `status`, `logs` and `services`.

## Documentation

- [DOCKER.md](DOCKER.md) — installation, database, Zoraxy and maintenance.
- [zoraxy/README.md](zoraxy/README.md) — route configuration.

License: [LICENSE](LICENSE).

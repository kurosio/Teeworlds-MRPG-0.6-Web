# web-tools — Teeworlds MRPG utilities in Docker

Every utility of Teeworlds-MRPG-0.6 in one Docker stack: **Editor Studio**
(PHP editor for maps, database, quests, scenarios), **skins_api** (skin
rendering), **Discord bridge** (chat/announcements between the game servers
and Discord) and the **web translation editor**.

| service | what it is | port on the machine |
| --- | --- | --- |
| `editor-studio` | the studio (PHP + Apache) | `8080` |
| `skins-api` | skin rendering (FastAPI) | `8000` |
| `web-translate-editor` | translation editor (Node.js) | `3001` |
| `discord-bridge` | Discord ↔ game servers bridge | — |

This directory is a **self-contained repository**: clone it anywhere (a
dedicated utilities server, a dev machine, or as the `web-tools` submodule of
the main Teeworlds-MRPG-0.6 repository) and manage the whole stack with
`tools.sh`. The host needs only Docker — no Python, Node.js, PHP, `git`
toolchain or `cmake`. On Linux, systemd adds the autostart unit
`mmoteeworlds-tools`.

## Quick start (Ubuntu/Debian)

```bash
git clone <this-repository-url> web-tools
cd web-tools
sudo env INSTALL_DOCKER=1 ./tools.sh
```

That is the whole setup, in one action: installs Docker CE + Compose v2 when
missing, creates `.env` and `bridge.cfg` from the examples, fixes permissions,
creates and enables the systemd unit, builds the images and starts everything.
If Docker is already installed, plain `sudo ./tools.sh` does the same (bare
`tools.sh` without a terminal means "install"; on a terminal it opens a menu).
On the first start the Editor Studio administrator password is printed in its
log — `sudo ./tools.sh logs` shows it.

## Step-by-step installation on Ubuntu/Debian: from `apt-get` to the first Docker start

The following steps are for a clean machine. The host only needs Docker CE,
Compose v2 2.17 or newer, and `git`; PHP, Python, Node.js, `cmake`, and image
dependencies are installed inside Docker during the build. If Docker is already
installed, start at step 2.

### 1. Install Docker CE and Compose v2

```bash
. /etc/os-release

sudo apt-get update
sudo apt-get install -y ca-certificates curl git nano

sudo install -m 0755 -d /etc/apt/keyrings
sudo curl -fsSL "https://download.docker.com/linux/${ID}/gpg" \
  -o /etc/apt/keyrings/docker.asc
sudo chmod a+r /etc/apt/keyrings/docker.asc

echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/${ID} ${VERSION_CODENAME} stable" \
  | sudo tee /etc/apt/sources.list.d/docker.list >/dev/null

sudo apt-get update
sudo apt-get install -y \
  docker-ce docker-ce-cli containerd.io \
  docker-buildx-plugin docker-compose-plugin

sudo systemctl enable --now docker
```

Verify that Docker and Compose are available:

```bash
docker --version
docker compose version
sudo docker run --rm hello-world
```

You can run `tools.sh` through `sudo` without adding the user to the `docker`
group. To run `docker` commands without `sudo`, execute
`sudo usermod -aG docker "$USER"` and log in again.

### 2. Clone the repository

```bash
cd ~
git clone https://github.com/kurosio/Teeworlds-MRPG-0.6-Web.git web-tools
cd web-tools
```

### 3. Create and configure the settings

```bash
sudo ./tools.sh prepare
```

The command creates `.env` from `.env.example`, `tools/discord/bridge.cfg` from
the example, the local `maps/`, `data/mapres/`, and `server_lang/` directories for
a standalone clone, and fills in the UID/GID of the file owner. Then open the
settings:

```bash
nano .env
```

Before the first start, fill in at least the game database settings:

```ini
EDITOR_DB_HOST=host.docker.internal
EDITOR_DB_PORT=3306
EDITOR_DB_NAME=mrpg_shared
EDITOR_DB_USER=mrpg_user
EDITOR_DB_PASSWORD=your_password
```

`host.docker.internal` means the database is on this same machine. If the
database is on another server, use its address instead. The Discord settings in
`tools/discord/bridge.cfg` can be filled in later: without a token, the bridge
stays idle and does not block the other services. See [DOCKER.md](DOCKER.md) for
the full list of settings.

### 4. Perform the first start

```bash
sudo ./tools.sh install
```

`tools.sh` creates and enables the `mmoteeworlds-tools` systemd service, builds
the four Docker images, and starts the stack. The first build may take several
minutes. The main containers are effectively started with:

```bash
sudo docker compose up -d --build --wait skins-api editor-studio web-translate-editor
sudo docker compose up -d --no-deps discord-bridge
```

On a machine without systemd, use the same manager without autostart:

```bash
sudo ./tools.sh install --no-systemd
```

### 5. Verify the first start

```bash
sudo ./tools.sh status
sudo ./tools.sh doctor
sudo ./tools.sh logs editor-studio
```

After a successful start, the following services are available:

- Editor Studio: <http://127.0.0.1:8080/>;
- skins_api: <http://127.0.0.1:8000/health>;
- web translation editor: <http://127.0.0.1:3001/>.

The Editor Studio administrator password is generated on the first start and
printed in the `editor-studio` log. The default login is `admin`. If you changed
the ports in `.env`, use the values of `STUDIO_PORT`, `SKINS_API_PORT`, and
`WEB_EDITOR_PORT`.

Everyday commands:

```bash
sudo ./tools.sh update     # git pull + rebuild the images + restart (+ doctor)
sudo ./tools.sh test       # Discord bridge unit tests + health endpoints
sudo ./tools.sh doctor     # check the whole stack and learn what to fix
sudo ./tools.sh logs       # service journal + container logs
sudo ./tools.sh build      # rebuild the images and restart
./tools.sh start|stop|restart|status
./tools.sh --no-systemd …  # plain docker compose, no systemd unit
```

## Data directories

Settings live in `.env` (created from `.env.example` on the first run; see
[DOCKER.md](DOCKER.md) for every key).

- **Inside the main repository** (subdirectory/submodule): the defaults point
  at the game server's directories — `../maps`, `../data/mapres`,
  `../server_lang` — and the main repository's `deploy.sh build` delegates to
  `tools.sh update`.
- **Standalone clone**: there is no main repository next to it, so on the
  first run `tools.sh` rewrites those three defaults to local directories
  inside this checkout — `maps/`, `data/mapres/`, `server_lang/` — and creates
  them. Copy your maps, textures and translations there, or set absolute
  paths (`MAPS_DIR=/srv/mrpg/maps`, …) in `.env` to use directories elsewhere.
  The same applies to `EDITOR_DB_HOST` (the game database) — point it at a
  database reachable from this server.

## Windows

Double-click `run_docker_stack.bat` (needs Docker Desktop). Afterwards:
`stop`, `restart`, `status`, `logs`.

## Layout

```text
tools.sh                 # the one-command manager (install/update/test/doctor/…)
docker-compose.yml       # the whole stack
.env.example             # settings template -> .env
DOCKER.md                # full manual: settings, database, Discord, security
editor-studio/           # Editor Studio (PHP/Apache image)
tools/discord/           # Discord bridge (Python image, unit tests in tests/)
tools/skins_api/         # skins_api (FastAPI image)
tools/web-translate-editor/  # translation editor (Node.js image)
```

License: see [LICENSE](LICENSE).

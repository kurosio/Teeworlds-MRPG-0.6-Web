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

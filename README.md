# Teeworlds MRPG Web

All web services run on one internal Compose network behind Zoraxy; only its
HTTP/HTTPS and loopback management ports are published. See [DOCKER.md](DOCKER.md)
for service paths and routing details.

## 1. Requirements

- Linux with systemd (recommended), or Windows with Docker Desktop.
- Git.
- Docker Compose 2.20 or newer. `tools.sh` offers to install Docker if it is missing.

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

### Step 5 — Prepare configuration

```bash
sudo ./tools.sh prepare
sudo nano .env
sudo nano tools/discord/bridge.cfg
```

Set database credentials and gateway ports in `.env`; put the bot token and
per-server Econ settings in `bridge.cfg`. The full variable and path reference is
in [DOCKER.md](DOCKER.md).

### Step 6 — Perform the first start

```bash
sudo ./tools.sh install
```

`install` builds and health-checks the stack, enables autostart, and preserves existing data.
Without systemd, use `sudo ./tools.sh install --no-systemd`.

## 3. First start and access

`sudo ./tools.sh urls` prints the service links; `sudo ./tools.sh logs editor-studio`
shows the generated Studio password. See [DOCKER.md](DOCKER.md) for remote access,
Zoraxy account setup, maintenance commands and recovery.

## 4. Adding another web service

Add a container exposed on `tools-net` and its route to `ROUTES` in
`zoraxy/provision.py`, then run `sudo ./tools.sh zoraxy`. Do not publish its port
on the host.

## Documentation

- [STRUCTURE.md](STRUCTURE.md) — the map of the repository: which file does what and
  which guide to read next.
- [DOCKER.md](DOCKER.md) — installation, database, Zoraxy and maintenance.
- [zoraxy/README.md](zoraxy/README.md) — route configuration.

License: [LICENSE](LICENSE).

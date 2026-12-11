# Teeworlds MRPG Web

All web services run on one internal Compose network behind Zoraxy; only its
HTTP/HTTPS and loopback management ports are published. See [DOCKER.md](DOCKER.md)
for service paths and routing details.

## 1. Requirements

- Linux with systemd (recommended), or Windows with Docker Desktop.
- Git.
- Docker Compose 2.20 or newer. `tools.sh` offers to install Docker if it is missing.
- MariaDB 10.6 or newer (11.4 LTS recommended) for the game database. It runs
  **outside** this stack — see section 3. Editor Studio cannot start work without
  it: the studio manages the game tables of `mrpg_shared`.

## 2. Step-by-step installation on Ubuntu/Debian: from apt-get to the first Docker start

If Docker Engine and Docker Compose 2.20 or newer are already installed, skip
steps 1–3 and continue with step 4; step 6 (MariaDB) is required in any case.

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

The studio variables must match the MariaDB account created in section 3:

```ini
# host.docker.internal is the Docker host, where the MariaDB runs
EDITOR_DB_HOST=host.docker.internal
EDITOR_DB_PORT=3306
EDITOR_DB_NAME=mrpg_shared
EDITOR_DB_USER=mrpg_user
EDITOR_DB_PASSWORD=<the same password as the GRANT in section 3.2>
```

`EDITOR_DB_PASSWORD` may stay empty only if the MariaDB account really has no
password; the studio then shows `Access denied` on its first start.

The database itself is installed in step 6, before the stack starts.

### Step 6 — Install and configure MariaDB

Follow [section 3](#3-mariadb-for-the-game-database): install MariaDB 11.4 LTS, create
`mrpg_shared`/`mrpg_local`, the accounts for the game and for the studio, import the
dumps and apply `60-mrpg.cnf`. Do not skip `bind-address = 0.0.0.0` and the
`'mrpg_user'@'172.%'` grant — they are what makes the containerized studio reach the
database.

### Step 7 — Perform the first start

```bash
sudo ./tools.sh install
```

`install` builds and health-checks the stack, enables autostart, and preserves existing data.
On Linux it uses a clean code clone in `/opt/teeworlds-mrpg-0.6-web`; configs and bind data stay
in the directory where you first ran it, and updates pull only the clean clone.
Without systemd, use `sudo ./tools.sh install --no-systemd`.

### Existing Linux install with data in `/root/web-tools`

Do not reclone over that directory and do not copy or remove its settings/data. Run its existing
launcher so the wrapper can create the clean code checkout in `/opt` while retaining `/root/web-tools`
as the data root:

```bash
sudo bash /root/web-tools/tools.sh install
# Later, update the clean code clone without touching /root/web-tools data:
sudo bash /root/web-tools/tools.sh update
```

The first `bash` form also works if the old checkout is missing its executable bit. The generated
systemd unit points to `/opt/teeworlds-mrpg-0.6-web/tools.sh`; subsequent Git updates pull only that
clone. Existing `.env`, bridge config,
Zoraxy state, Studio files, maps and translations stay in `/root/web-tools`.

## 3. MariaDB for the game database

The web stack does **not** include MariaDB: Editor Studio connects to the MariaDB of
your Teeworlds-MRPG game server, because it edits the live game tables. Install and
configure the database **before** the first `tools.sh install`, otherwise the studio
starts but reports `Could not connect` and cannot show the game data.

The game needs two schemas — `mrpg_shared` (shared accounts and content) and
`mrpg_local` (the state of one game server: `tw_groups`, guild decorations/history/
invites, house decorations and `tw_links`). The studio uses `mrpg_shared` only. The
database layout is documented in the game repository (`docs/database.md`,
`docs/mariadb.md`).

### 3.1 Install MariaDB 11.4 LTS (Ubuntu/Debian)

The version in the distribution repositories is usually older but works; the official
repository is recommended to get 11.4 LTS:

```bash
sudo apt-get update
sudo apt-get install -y curl ca-certificates

curl -LsS https://r.mariadb.com/downloads/mariadb_repo_setup -o /tmp/mariadb_repo_setup
sudo bash /tmp/mariadb_repo_setup --mariadb-server-version=11.4

sudo apt-get update
sudo apt-get install -y mariadb-server mariadb-client mariadb-backup
```

```bash
sudo systemctl enable --now mariadb
mariadb --version                        # 11.4.x
sudo mariadb-secure-installation         # remove anonymous users, test DB, remote root
```

On the questions of `mariadb-secure-installation` answer `Y`, except *Change the root
password* if root already has one. Root stays available through the unix socket
(`sudo mariadb`), which is what the checks below use.

### 3.2 Create the databases and the account for the stack

```bash
sudo mariadb
```

```sql
CREATE DATABASE IF NOT EXISTS mrpg_shared
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;
CREATE DATABASE IF NOT EXISTS mrpg_local
  CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci;

-- account of the game server: data only
CREATE USER IF NOT EXISTS 'mrpg_user'@'127.0.0.1' IDENTIFIED BY 'CHANGE_ME_SHARED';
GRANT SELECT, INSERT, UPDATE, DELETE ON mrpg_shared.* TO 'mrpg_user'@'127.0.0.1';

-- account of one local game server
CREATE USER IF NOT EXISTS 'mrpg_local'@'127.0.0.1' IDENTIFIED BY 'CHANGE_ME_LOCAL';
GRANT SELECT, INSERT, UPDATE, DELETE ON mrpg_local.* TO 'mrpg_local'@'127.0.0.1';

-- account of Editor Studio: it is a container, so a separate host pattern
CREATE USER IF NOT EXISTS 'mrpg_user'@'172.%' IDENTIFIED BY 'CHANGE_ME_SHARED';
GRANT SELECT, INSERT, UPDATE, DELETE, CREATE, ALTER, DROP, INDEX, REFERENCES,
      CREATE TEMPORARY TABLES, LOCK TABLES, TRIGGER, SHOW VIEW
  ON mrpg_shared.* TO 'mrpg_user'@'172.%';
FLUSH PRIVILEGES;
```

Notes:

- `'mrpg_user'@'172.%'` is a second account for the same user name: MariaDB chooses it
  by the address the client connects from. The studio arrives from the Compose network,
  not from loopback, so without this account it fails with
  `Host '172.x.x.x' is not allowed to connect`. Check the actual subnet with
  `docker network ls | grep tools-net`, then
  `docker network inspect <id> -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}'` — Compose
  may pick `192.168.x.0/24` if `172.16/12` is taken, then use `'192.168.%'` instead.
- A `GRANT ... ON mrpg_local.*` for the studio account is needed only if you also want
  to see the local tables there; the studio itself uses `mrpg_shared`.
- The studio needs `CREATE`/`ALTER`/`DROP`/`INDEX` for dump import/export and the table
  maintenance pages; the resource editors themselves use `SELECT`/`INSERT`/`UPDATE`/
  `DELETE`. The game server only needs data privileges, so keep the two accounts apart
  when they differ in scope, and revoke the DDL privileges if the schema must never be
  changed from the UI.
- Do not use `root` for the studio. `mariadb-secure-installation` disables remote root
  login, so a container cannot authenticate as root anyway.

Import the dumps from the game repository (they are not part of this repository):

```bash
mysql -u root -p mrpg_shared < mrpg_shared.sql
mysql -u root -p mrpg_local  < mrpg_local.sql
```

Create the schemas manually as shown instead of using the studio's *reset database*
button: the studio creates `utf8mb4_general_ci`, while the game dumps are
`utf8mb4_unicode_ci`, and mixing the two breaks comparisons of nicknames and item names.

### 3.3 Recommended MariaDB settings

Do not edit the distribution's `50-server.cnf`. Add one dedicated file, so a package
update cannot overwrite your values:

```bash
sudo tee /etc/mysql/mariadb.conf.d/60-mrpg.cnf >/dev/null <<'CNF'
[mysqld]
# Network: the game server connects over loopback, the studio container over the
# Docker bridge. 127.0.0.1 alone would make the studio unreachable.
bind-address            = 0.0.0.0
port                    = 3306
skip-name-resolve       = 1

# Encoding of the dumps (utf8mb4_unicode_ci) — do not change on an existing DB
character-set-server    = utf8mb4
collation-server        = utf8mb4_unicode_ci

# InnoDB: about 50–70 % of RAM on a dedicated DB host; 1G is a safe start
innodb_buffer_pool_size = 1G
innodb_log_file_size    = 256M
innodb_flush_log_at_trx_commit = 2
innodb_flush_method     = O_DIRECT
innodb_file_per_table   = 1
innodb_io_capacity      = 400

# Connections: game pools (3 remote + 1–2 local per server) + studio + backups
max_connections         = 200
thread_cache_size       = 100
table_open_cache        = 2000

# Temporary tables and sorting of the studio's list/paging queries
tmp_table_size          = 64M
max_heap_table_size     = 64M
sort_buffer_size        = 2M
join_buffer_size        = 2M

# Dumps and imports: the studio passes --max-allowed-packet=64M
max_allowed_packet      = 64M

# Diagnostics
slow_query_log          = 1
slow_query_log_file     = /var/log/mysql/mariadb-slow.log
long_query_time         = 2
CNF
```

Apply and verify:

```bash
sudo systemctl restart mariadb
sudo systemctl status mariadb --no-pager

sudo mariadb -e "SHOW VARIABLES LIKE 'innodb_buffer_pool_size';
                 SHOW VARIABLES LIKE 'max_connections';
                 SHOW VARIABLES LIKE 'character_set_server';
                 SHOW VARIABLES LIKE 'bind_address';
                 SHOW VARIABLES LIKE 'sql_mode';"
```

`innodb_buffer_pool_size` accepts size suffixes (`1G`, `256M`) since MariaDB 10.2, so
all supported versions are fine. Reduce it on a small VPS (512 MB RAM → `256M`); a value
larger than available RAM prevents MariaDB from starting.

### 3.4 What must stay as it is

- **`sql_mode`** — keep the default strict mode (`STRICT_TRANS_TABLES,…`). The game
  and the studio rely on MariaDB rejecting truncated values; with a non-strict mode an
  overlong JSON or nickname is silently cut and later fails to parse. Do not add or
  remove `NO_ZERO_DATE`, `NO_AUTO_VALUE_ON_ZERO` globally: the studio sets the modes it
  needs per session (`NO_AUTO_VALUE_ON_ZERO` for worlds with `ID = 0`).
- **`utf8mb4`** — a `latin1`/`utf8mb3` server or a legacy `utf8mb3` table breaks
  Russian, Ukrainian and CJK text of the game and of the studio.
- **`skip-name-resolve = 1`** — faster connects and stable grants by IP; but then
  `'mrpg_user'@'localhost'` does **not** apply to the game server, which connects to
  `127.0.0.1`. Keep the `@'127.0.0.1'` grants.
- **Do not enable `lower_case_table_names`** on an existing database: MariaDB refuses to
  start if the setting differs from the one the data directory was created with, and
  table names of the game are case-sensitive.
- **GTID / replication** is optional; the studio works over a normal client connection.

### 3.5 Firewall

With `bind-address = 0.0.0.0` MariaDB listens on every interface, so restrict 3306 to
the Docker networks and the game host:

```bash
sudo ufw allow from 172.16.0.0/12 to any port 3306 proto tcp   # Docker bridge
sudo ufw allow from 127.0.0.1 to any port 3306 proto tcp
sudo ufw deny 3306/tcp
sudo ufw reload
```

Never open 3306 to the internet. If only the studio container on this host must reach
the database, `bind-address` may be the gateway address of the Compose network instead
of `0.0.0.0` (for the default bridge: `172.17.0.1`).

### 3.6 Verify before starting the stack

```bash
# 1. the account and the grants
sudo mariadb -e "SELECT User, Host FROM mysql.user WHERE User LIKE 'mrpg%';
                 SHOW GRANTS FOR 'mrpg_user'@'172.%';"

# 2. the listener
ss -ltn | grep 3306

# 3. from inside the network namespace the studio will use
docker run --rm --add-host host.docker.internal:host-gateway \
  mariadb:11.4 mariadb -h host.docker.internal -u mrpg_user -p'CHANGE_ME_SHARED' \
  -e "SELECT 1; SHOW DATABASES LIKE 'mrpg%';"
```

The third command proves both the network path and the password; if it prints `1` and
the two schema names, `.env` will work with the same values. After `tools.sh install`
the wrapper repeats this check itself: `sudo ./tools.sh doctor` reports
*Editor Studio: the game database answers*.

| symptom in the studio or in `doctor` | cause and fix |
| --- | --- |
| `Could not connect … (111)` / connection refused | MariaDB listens on `127.0.0.1` only, is stopped, or ufw blocks 3306: check section 3.3 and 3.5, `systemctl status mariadb` |
| `Access denied for user 'mrpg_user'@'172.x.x.x'` | no `@'172.%'` account, or a wrong `EDITOR_DB_PASSWORD` in `.env` |
| `Host '…' is not allowed to connect` | the grant exists for another host pattern only (`localhost`/`127.0.0.1`); add `@'172.%'` |
| `Unknown database 'mrpg_shared'` | the schema was not created or is misnamed; section 3.2 |
| `Access denied … to database` for an editor page | the studio account lacks `CREATE`/`ALTER`/`DROP`; re-run the `GRANT` in 3.2 |
| text is shown as `????` or `ÐÐ¸…` | the server or the tables are not `utf8mb4`; section 3.4 |
| `ERROR 2006 … server has gone away` on a dump | `max_allowed_packet` is below 64M; section 3.3 |

## 4. First start and access

`sudo ./tools.sh urls` prints the service links; `sudo ./tools.sh logs editor-studio`
shows the generated Studio password. See [DOCKER.md](DOCKER.md) for remote access,
Zoraxy account setup, maintenance commands and recovery. The *Settings → Test
connection* page in the studio and `sudo ./tools.sh doctor` are the two places that
show the state of the MariaDB connection afterwards.

## 5. Adding another web service

Add a container exposed on `tools-net` and its route to `ROUTES` in
`zoraxy/provision.py`, then run `sudo ./tools.sh zoraxy`. Do not publish its port
on the host.

## Documentation

- [STRUCTURE.md](STRUCTURE.md) — the map of the repository: which file does what and
  which guide to read next.
- [DOCKER.md](DOCKER.md) — installation, database, Zoraxy and maintenance.
- Section [3](#3-mariadb-for-the-game-database) of this file — installing and tuning
  MariaDB for the game database (schemas, accounts, `60-mrpg.cnf`, firewall, checks).
- [zoraxy/README.md](zoraxy/README.md) — route configuration.

License: [LICENSE](LICENSE).

# Zoraxy gateway

Zoraxy is the single browser entry point for the Docker stack. The applications
have no host ports; they are reachable only on the private Compose network.

| public path | upstream |
| --- | --- |
| `/` | Zoraxy native static server, `zoraxy/www/html/index.html` |
| `/studio/` | `editor-studio:80` |
| `/translations/` | `web-translate-editor:3001` |
| `/skins-api/` | `skins-api:8000` |
| `/<service>/` | optional service from `services.json` |

The public listener is `BIND_ADDRESS:ZORAXY_HTTP_PORT` (default
`127.0.0.1:80`). The management UI is published separately on loopback only,
`127.0.0.1:ZORAXY_ADMIN_PORT` (default `8000`). Authentication stays enabled.

## Automated route files

Zoraxy does not provide a stable public write API for proxy rules. The stack
therefore uses its supported JSON configuration files followed by a restart:

- `config/conf/proxy/root.config` — the default route and all three virtual
  directories, used by Zoraxy's primary listener;
- `config/conf/proxy/web-tools.local.config` — the same virtual directories on
  a host rule, with alias `*` and secondary listener `:80`.

The official v3.3.5 image starts its primary listener with TLS on port 443 and
does not expose the inbound-port/TLS flags through its entrypoint. The managed
secondary listener is the file-based plain-HTTP path for container port 80. Its
wildcard alias makes `localhost`, IP addresses and arbitrary `Host` headers work,
and the host rule supplies the trailing-slash redirect for `/studio`,
`/translations` and `/skins-api`.

`services.py` manages optional image-based services in `services.json` and
generates the Compose include plus the landing-page link list. Use
`./tools.sh add`, `./tools.sh services` and `./tools.sh remove`; see
[DOCKER.md](../DOCKER.md#quick-addremove-of-web-services).

`provision.py` is idempotent, writes atomically, validates every upstream, and
refuses to overwrite a rule that does not carry the
`managed-by-teeworlds-tools` tag. It never automates an administrator login,
session cookie or CSRF token.

Provisioning happens automatically in two ways:

- `tools.sh prepare`, `start`, `install`, `build`, `update` and `zoraxy` run
  host Python 3.10+ when present, otherwise the same one-shot container;
- `run_docker_stack.bat start` and `restart`, and plain Compose commands, use
  the one-shot `zoraxy-provisioner` service:

```bash
docker compose up -d --build --wait                 # build/start (first provision if needed)
docker compose run --rm --no-deps zoraxy-provisioner # reprovision after .env changes
docker compose restart zoraxy
```

The provisioner has `profiles: ['!*']`: it is not part of a plain `up` or `up
--wait`, but explicit `run`/`up zoraxy-provisioner` still executes it. The
systemd unit's `ExecStartPre` invokes it on every start/restart/reboot; Windows
and Linux Compose workflows invoke it explicitly too. Existing route files are
otherwise preserved.

To reprovision after changing an upstream without rebuilding the applications:

```bash
sudo ./tools.sh zoraxy
# or, without the wrapper:
docker compose run --rm --no-deps zoraxy-provisioner
docker compose restart zoraxy
```

The pinned image is `zoraxydocker/zoraxy:v3.3.5`. A replacement image must
include Python 3.10 or newer because the one-shot provisioner uses the image's
Python interpreter.

## Management and security

Open <http://127.0.0.1:8000/> on the Docker host and create the administrator
on the first visit. From another machine, forward the host's loopback management
port through SSH:

```bash
ssh -L 8000:127.0.0.1:8000 user@server
# then open http://127.0.0.1:8000
```

If `ZORAXY_ADMIN_PORT` is changed, use that port on the right-hand side of the
SSH command. The management port is never bound to `0.0.0.0`, even when the
public gateway is.

The Docker socket is deliberately not mounted: route management does not need
it, and mounting it would give Zoraxy root-equivalent control of the host.
`NOAUTH=false` is fixed in Compose. Plugins are optional and live in `plugin/`.

## Persistent state

`config/` is runtime data: accounts, the Zoraxy database, logs, certificates and
loaded route files are ignored by Git. Back up the whole directory when moving
the stack. `provision.py` recreates only routing; it does not recreate accounts.
The tracked `config/conf/proxy/.gitkeep` merely keeps the directory in Git.

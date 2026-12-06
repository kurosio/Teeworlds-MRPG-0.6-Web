# Zoraxy gateway

Zoraxy is the single browser entry point of the Docker stack. The applications
have no host ports; they are reachable only on the private Compose network.

| public path | upstream | served by |
| --- | --- | --- |
| `/` | Zoraxy's built-in static server (`zoraxy/www/html/index.html`) | `127.0.0.1:5487` |
| `/studio/` | `editor-studio:80` | virtual directory |
| `/translations/` | `web-translate-editor:3001` | virtual directory |
| `/skins-api/` | `skins-api:8000` | virtual directory |

The public listener is `BIND_ADDRESS:ZORAXY_HTTP_PORT` (default `0.0.0.0:80`);
the same routes are also served over TLS on `BIND_ADDRESS:ZORAXY_HTTPS_PORT`
(default `0.0.0.0:443`, the image's primary listener). Until a certificate is
added in the management UI, HTTPS uses Zoraxy's self-signed certificate, so
browsers show a warning.
The management UI is published on loopback only, `127.0.0.1:ZORAXY_ADMIN_PORT`
(default `8000`; container port is always `8000`), with authentication enabled.
On the first visit Zoraxy asks to create the administrator account.

## One route file

`provision.py` writes exactly one route file,
`config/conf/proxy/web-tools.local.config` (plus Zoraxy's `conf/version` marker
when it is missing, see below), and nothing else:

* it is a **host rule** (`ProxyType: 1`) whose alias is `*`, so every request
  matches it whatever the `Host` header is (an IP address, `localhost`, a
  domain);
* `ListeningPorts: [":80"]` gives it a secondary plain-HTTP listener;
* `BypassGlobalTLS: true` is what makes port 80 serve the request. The official
  image starts its primary listener with TLS on 443 and, because port 80 is
  free inside the container, also an HTTP listener there. Both the secondary
  listener and that HTTP listener hand a request to the rule when the rule
  bypasses the global TLS setting, so the public port works either way;
* the primary TLS listener on 443 serves the same rule (host routing matches
  on the `Host` header only), so `:443` is deliberately **not** listed in
  `ListeningPorts`: that would start a second plain-HTTP listener on 443 and
  race the TLS one. Publishing `ZORAXY_HTTPS_PORT` in `docker-compose.yml`
  exposes HTTPS;
* its only origin is Zoraxy's own static server (port 5487), so `/` shows the
  landing page from `zoraxy/www/html`;
* the three virtual directories forward the public paths.

`root.config` is **not** written. Zoraxy only falls back to the root rule when no
host rule matches, and the `*` alias always matches, so a root rule created in
the web UI keeps working.

`provision.py` also creates `config/conf/version` when it is absent (the number
comes from `zoraxy -version=true` inside the image, so no version is pinned in
the code) and never overwrites it. Zoraxy migrates route files only when its
start-up flag `-cfgupgrade=true` is in effect; the stack passes
`CFGUPGRADE=false`, and the version marker is the second guard: with a
non-empty `conf/proxy/` and no version file, Zoraxy would treat the rule as a
v3.0.7 file and rewrite it through old structs.

The file is rewritten by `entrypoint.sh` on **every** container start, so a
changed upstream needs only a restart:

```bash
sudo ./tools.sh zoraxy          # docker compose up -d --wait  (recreates zoraxy)
```

A `web-tools.local.config` that was not written by this stack (no
`managed-by-teeworlds-tools` tag) is kept next to it as
`web-tools.local.config.backup-<time>` and replaced: the stack must start.

Validate the rule without touching anything:

```bash
python3 zoraxy/provision.py --check
```

## Management and security

Open <http://127.0.0.1:8000/> on the Docker host. From another machine, forward
the loopback port:

```bash
ssh -L 8000:127.0.0.1:8000 user@server
# then open http://127.0.0.1:8000
```

The management port is never bound to `0.0.0.0`. The Docker socket is not
mounted: route management does not need it, and mounting it would give Zoraxy
root-equivalent control of the host.

### The login of the management UI

Zoraxy ships **no default account**. The first visit shows *Account Setup*: enter
the username and password you want and press **Confirm**. Nothing in this stack
creates or prints a Zoraxy credential — not `.env`, not the container log, not
`provision.py`.

Once an account exists the page is *Login* and the credentials are the ones
chosen at setup. There is no "forgot password" in the UI; the account table can
be dropped with the binary's own flag, which keeps every route and certificate:

```bash
sudo ./tools.sh zoraxy-admin         # 0 accounts = the setup page will appear
sudo ./tools.sh zoraxy-admin-reset   # stop zoraxy, run -reset_ac, start it again
```

The state lives in the database next to `conf/` (started with `docker compose`,
that is `zoraxy/config/sys.db`). Removing `config/` also removes every account,
but it takes certificates and user rules with it.

## Persistent state

`config/` and `plugin/` are runtime data (accounts, the Zoraxy database, logs,
certificates, the route file) and are ignored by Git. Back up the whole
`zoraxy/config` directory when moving the stack. `provision.py` recreates only
the routing; it does not recreate accounts.

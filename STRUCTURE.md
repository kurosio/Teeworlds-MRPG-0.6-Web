# Repository map

One stack behind one gateway. This page says where everything lives and which
document to read next, so a change does not require reading 4600 lines of docs.

```
tools.sh                  the only entry point: menu, commands, everything else is a module
scripts/                  the CLI, one file per concern (sourced by tools.sh, never run directly)
docker-compose.yml        the whole stack: Zoraxy + the four services
.env.example              every setting of the stack, with the defaults
zoraxy/                   gateway: landing page, route provisioner, entrypoint
editor-studio/            PHP + Apache studio (maps, DB editors, quotas, scenarios, AI API)
tools/discord/            bot that connects outwards to Discord and the game servers
tools/skins_api/          FastAPI renderer of Teeworlds skins
tools/web-translate-editor/  Node.js + React editor of server_lang/*.txt
tools/file-sync/          plain-Bash service that mirrors folders to the game servers
                          (code only; its sync.conf lives in TOOLS_DATA_DIR/tools/file-sync)
TOOLS_DATA_DIR/         persistent config and bind data (outside the Linux code clone)
  maps/ data/mapres/ server_lang/ editor-studio/data/ zoraxy/ tools/discord/bridge.cfg
```

## Where to start

| I want to… | Read |
| --- | --- |
| install, update, back up the server | [README.md](README.md) — step by step from apt to the first start |
| understand a command or a setting | [DOCKER.md](DOCKER.md) — commands, `.env`, volumes, troubleshooting |
| work on the studio | [editor-studio/STRUCTURE.md](editor-studio/STRUCTURE.md) → then `editor-core/EDITOR_GUIDE.md` |
| use or extend the AI API / MCP | [editor-studio/AI_API.md](editor-studio/AI_API.md) |
| touch synchronization between databases | [editor-studio/SYNC_GUIDE.md](editor-studio/SYNC_GUIDE.md) |
| review security | [editor-studio/SECURITY.md](editor-studio/SECURITY.md) |
| write a scenario | [editor-studio/SCENARIO_LOGIC.md](editor-studio/SCENARIO_LOGIC.md) |
| change the Discord bridge | [tools/discord/README.md](tools/discord/README.md) |
| change the skin renderer | [tools/skins_api/main.py](tools/skins_api/main.py) (the module is its own guide) |
| sync folders to the game servers | [tools/file-sync/README.md](tools/file-sync/README.md) — install, `sync.conf`, servers |

Each fact lives in exactly one of these files. `editor-studio/STRUCTURE.md`
describes the structure of the studio and points to the focused guides above
instead of repeating them.

## The CLI (`scripts/`)

`tools.sh` sources the modules in this order and only calls `main`:

| File | What it owns |
| --- | --- |
| `common.sh` | logging, `die`, `run_sudo`, flags, systemd detection |
| `config.sh` | paths, `.env` values, validation, the bridge config checks |
| `docker.sh` | Compose, images, the service helpers (`service_running`, `service_exists`, `stack_exists`), preparation of the host directories, Docker install |
| `systemd.sh` | the autostart unit and logrotate |
| `lifecycle.sh` | the actions: start, stop, restart, toggle, status, update, uninstall, Zoraxy reset |
| `report.sh` | read-only output: install summary, diagnostics, Zoraxy account state, bridge state |
| `checks.sh` | `test` and `doctor` |
| `cli.sh` | the command table, the usage text and the interactive menu |

Rules for this directory:

- a module is sourced, never executed: `bash -n` and the test suite check it;
- a function that only prints goes to `report.sh`, a function that changes
  something goes to `lifecycle.sh`;
- ask "is the container up?" through `service_running <service>` — the doctor,
  the reports and the lifecycle commands must answer it the same way;
- `./tools.sh test` fails when a module is not sourced by `tools.sh` or a command
  of the usage text is not handled by `cli.sh`; isolated regression tests also
  cover safe Git updates, Studio config sync guards and systemd config preservation.

## The stack

Only Zoraxy publishes a port. Its provisioner creates the managed route when
missing and updates it only while it remains untouched; user-owned and UI-edited
routes are preserved. Upstreams come from `*_UPSTREAM` in `.env`.

| Public path | Service | Data on the host |
| --- | --- | --- |
| `/` | Zoraxy (landing page, management UI on 127.0.0.1:8000) | `TOOLS_DATA_DIR/zoraxy/config`, `TOOLS_DATA_DIR/zoraxy/plugin` |
| `/studio/` | `editor-studio` | `TOOLS_DATA_DIR/editor-studio/data`, `TOOLS_DATA_DIR/editor-studio/scenarios`, `MAPS_DIR`, `MAPRES_DIR` |
| `/skins-api/` | `skins-api` | cache inside the container |
| `/translations/` | `web-translate-editor` | `TRANSLATION_ROOT` under `TOOLS_DATA_DIR` by default |
| — | `discord-bridge` | `TOOLS_DATA_DIR/tools/discord/bridge.cfg`, volume `discord-state` |

## Editor Studio (`editor-studio/`)

- page per tab (`*-editor.html`) + `editor-core/` — one set of components loaded
  by `editor-core/page-loader.js` in a fixed layer order;
- `api/` — PHP endpoints, one per resource group; shared helpers in `db-core.php`
  (CRUD, roles, security), `ai-lib.php` (AI API), `change-requests-lib.php`
  (guest requests);
- `tests/` — `node --test` suites and the PHP harness, run in the checkout only:
  they are not copied into the image;
- `localization/` — EN is the source, RU is the translation.

## Checks before a commit

```bash
./tools.sh test                       # shell syntax, module wiring, Zoraxy, live health
cd editor-studio && npm test          # studio suites
cd editor-studio && node tools/check.mjs   # syntax and interface rules of editor-core
```

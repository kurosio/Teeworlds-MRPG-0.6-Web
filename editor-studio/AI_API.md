# AI API — guide for autonomous agents (Editor Studio)

The single programmatic interface `api/ai.php` lets an AI agent (locally or remotely through a
guest account) **autonomously study the structure and the data of the game**, find logical
errors and broken references, suggest improvements, create new game entities and scenarios,
verify changes and send them in batches for approval by an administrator — **without reading
the source code of the project and without any possibility to change the live database or the
server files directly**.

---

## 1. Security model and guest isolation

1. **No direct writes to the game database or the file system:** a guest session is forbidden
   all mutating methods of `api/db-crud.php`, `api/db.php`, as well as the admin
   actions `approve` / `reject` / `delete` in `api/change-requests.php` (`403`,
   `code: "guest_forbidden"` is returned).
2. **Personal permissions by tabs (`pages`):** the agent sees and can propose changes **only**
   for the resources that the administrator enabled in its guest account. Access to
   administrative sections (for example, `vouchers`) or to tabs that were not granted is
   strictly blocked (`403`, `code: "resource_forbidden"`).
3. **Machine-readable contract without direct access to `.json`/`.md`:** `apache-config.conf`
   and `router.php` forbid direct HTTP access to `.json` and `.md` files and to the directory
   `scenarios/*.json`. **A direct `GET /openapi.json` works only where the rewrite to PHP is
   active (the Docker image with `apache-config.conf`, `router.php` for `php -S`): on hostings
   without a rewrite it is closed by the rule on `*.json` as well and answers `403`.** The
   canonical entry point of the specification is therefore `GET api/ai.php?action=openapi`
   (works everywhere), and `/openapi.json` is an alias for rewritten installations. Scenarios
   are read exclusively through `api/ai.php` (`action=list|get|analyze`) with a check of the
   file name and a ban on symlinks/path traversal.
4. **Double protection of POST requests:** every `POST` requires a PHP session cookie
   (`PHPSESSID`), a matching `Origin` header, `Content-Type: application/json` and a current
   `X-Editor-CSRF`.
5. **Optimistic locking and idempotency:** a change of scenarios is protected by `baseHash`
   (SHA-256), a revision of a pending request by the `version` field, a repeated send over the
   network by the `idempotency_key` key.

---

### Создание и доработка сценариев

Общий план работы опубликован как `GET /api/ai.php?action=scenario_guide&section=playbook` и MCP `get_scenario_guide(section="playbook")`. Он ведёт от замысла и разбора примеров через карту, баланс, сюжет, кат-сцены и зависимости к проверке сценария и предпросмотру заявки.

Для подбора актуальных примеров используйте `GET /api/ai.php?action=scenario_library` или MCP `analyze_scenario(library=true)`. Поиск охватывает доступные файлы и сценарии в предметах, подземельях и квестовых ботах. `search` ищет по компонентам, событиям, именам и шагам, `source` сужает поиск, `world_id` повышает приоритет примеров из выбранного мира, `limit` ограничивает число результатов. Ответ содержит покрытие по ресурсам, найденные примеры и частоту компонентов. После одобренных изменений следующий поиск использует новые данные.

### Анализ черновика сценария

Отправьте `content` с JSON сценария в `POST /api/ai.php?action=analyze_scenario_draft` или MCP `analyze_scenario`. Встроенный ассистент принимает тот же черновик. Для сценария внутри записи задайте `source` как `items`, `quest_bots` или `dungeons`, чтобы проверить, какие блоки запускает сервер.

Отчёт содержит ошибки структуры, предупреждения о блоках, подсказки по дизайну и число ссылок, недоступных для проверки с текущими правами. Передайте `operations` с операциями создания связанных записей, если черновик использует их `ref` и `$alias`. Затем проверьте весь пакет через `validate` или `validate_operations` и откройте предпросмотр перед созданием заявки.

Точные имена и идентификаторы ранжируются перед ограничением поисковой выдачи. Для навигации встроенный чат использует `open_entity(include_context=false)`. При разборе записи можно запросить её связи. Ответ инструмента с `tool_result_truncated=true` остаётся корректным JSON и содержит доступную часть диагностики. Для остальных данных сузьте запрос по ресурсу, записи или области карты.

### Проверка тяжёлого пакета

В редакторе откройте **Change requests → AI workbench**. Используйте текущую сессию Studio или ключ гостевой учётной записи с нужными правами. Поиск показывает только доступные ресурсы. Импортируйте JSON, проверьте операции, ссылки, предупреждения и сведения о карте. После проверки гостевой аккаунт может отправить пакет на рассмотрение.

REST `preview` и MCP `preview_operations` возвращают `batch`, `submission`, `placement_maps` и `preview_hash`. В `placement_maps` ключом служит ID мира, а значением хеш проверенной карты или `null`, если карта недоступна. При `compact: true` ответ содержит сводку без подробного diff и нормализованных операций. Для просмотра diff запустите обычный предварительный просмотр. Передайте исходный пакет и `preview_hash` в `propose` / `propose_changes`. При `preview_changed` заново проверьте пакет и подтвердите изменения. Если ответ на отправку потерян, повторите тот же запрос с тем же `idempotency_key`.

Для точечной настройки баланса задайте `context` и/или `level` в MCP `tuning_solve` или в отчёте Studio. Решатель оценивает срез и отбрасывает кандидатов, которые ухудшают нарушения TTK/TTD или монотонности за его пределами. Блок `outside_slice` показывает дополнительное влияние на отклонение дохода. Поле `report_hash` указывает версию отчёта, на котором выполнен расчёт.

## 2. Machine-readable description and `manifest`

### OpenAPI 3.1.0, single-link `/ai` onboarding and `manifest`

1. **Single entry point (`/ai`) and `/llms.txt`**:
   - `GET /ai` (or `/ai/`) — the public onboarding page for a browser, an LLM and web agents
     (no secrets and no local server paths), containing 4 ready-made configuration tabs (MCP
     HTTP, MCP Stdio, Chat Prompt, cURL), an optional local substitution of the token in the
     browser (in memory only) and an interactive token test.
   - `GET /ai?format=json` (or `Accept: application/json`) — machine-readable onboarding JSON.
   - `GET /llms.txt` (and the cross-hosting `GET api/ai.php?action=llms_txt`) — a public compact
     Markdown reference for LLMs and autonomous agents (protocol, endpoints, MCP tools,
     symbolic references `ref`/`$alias`, filtering operators and recipes).
   - `GET /.well-known/ai-plugin.json` (alias `api/ai.php?action=discovery`) — the standard
     auto-discovery descriptor.
2. **OpenAPI 3.1.0**:
   - `GET api/ai.php?action=openapi` — the public OpenAPI `3.1.0` specification
     (`info.version` `2.0.0`), works on any hosting (**the recommended main URL**).
   - `GET /openapi.json` — the same document, but only with an active rewrite (Docker /
     `router.php`); without it — `403`.
3. **MCP Server v2.3.0 (JSON-RPC 2.0)**:
   - `POST /mcp` (or `api/mcp.php`) — negotiation of protocol versions (`2024-11-05`,
     `2025-03-26`, `2025-06-18`), **24 typed tools with `annotations`** (`readOnlyHint` /
     `idempotentHint` / `destructiveHint`): `bootstrap_editor`, `get_manifest`, `get_schema`, `search_editor`,
     `get_context`, `list_records`, `get_record`, `get_references`, `analyze_scenario`,
     `get_scenario_guide`, `analyze_map`, `get_map_screenshot`, `find_similar`,
     `validate_operations`, `preview_operations`, `apply_patch`, `propose_changes`, `copy_record`,
     `patch_json_record`, `get_history`, `manage_change_request`, `placement_check`,
     `check_points`, `audit_world_positions`.
   - Dynamic `resources/list`, `resources/templates/list` and `resources/read`:
     `mrpg://bootstrap`, `mrpg://manifest`, `mrpg://openapi`, `mrpg://llms.txt`, `mrpg://cookbook`,
     `mrpg://scenario-guide`,
     `mrpg://schema/<resource>`, `mrpg://context/<resource>/<id>`.
   - 9 specialized `prompts/*`: `create_mrpg_item`, `create_mrpg_quest_scene`, `create_mrpg_content`,
     `edit_mrpg_content`, `balance_mrpg_content`, `design_mrpg_scenario`, `safe_json_patch_edit`, `inspect_map_and_place_object`,
     `review_and_revise_request`.
   - The tool `get_map_screenshot` returns a native multimodal MCP block `type: "image"`
     (`image/png`) plus compact metadata of coordinates and structures.
   - `node tools/mcp-stdio.mjs --url https://... --token esai_...` — a stdio bridge for Claude
     Desktop, Codex CLI, Cursor, Windsurf and local clients (by default it calls
     `/api/mcp.php`, supports `--check` / `--health` for a quick connection diagnostic,
     `--timeout <seconds>` / `EDITOR_STUDIO_TIMEOUT` with a default timeout of 30 s and
     structured JSON-RPC errors `-32002`).

### Fast AI session bootstrap

Call `GET api/ai.php?action=bootstrap` once after authentication (or MCP `bootstrap_editor` / `mrpg://bootstrap`). Bootstrap v2 (`bootstrap_version: 2.1`) returns:
- live role, authentication method, token scopes, granted pages, readable resources and exact `session.writable_resources`;
- `capabilities` flags for content authoring, balance analysis, scenarios, maps, search, preview and Change Request submission;
- narrow `task_profiles` (`content`, `balance`, `scenario`, `map`) with only resources granted to this session and the matching workflow (null means unavailable);
- account limits, `workflows` (steps and rules for the names in `task_profiles.*.workflow`), evidence-first quality rules, bounded retry guidance and concurrency handling.

A resource is writable only when both the resource permission and the required operation scope are present. Do not infer write access from scopes alone, or infer access to every resource from one writable resource. A create-only token may submit creates on its permitted resources but cannot update/delete; a read-only token receives no writable resources and must not be told it can submit.

Full resource schemas are excluded by default. Keep `include_schemas=false` for normal initialization and fetch only `get_schema(resource)` for the task at hand. Use the narrowest task profile, reuse unchanged reads during the task, batch known IDs (up to 50), project only required fields and paginate with bounded `max_bytes`. Bootstrap is read-only: it does not scan scenario corpora/maps, connect to the game database for record reads, or change any data.

### Content quality contract (`content_quality_framework`)

Every content create/edit should read `bootstrap.content_quality_framework`. This is a shared authoring gate, separate from the numeric balance framework. Apply only checks relevant to the changed resource and its real dependency graph; do not turn a focused task into a full-game audit.

The quality principle is that a record must be runtime-compatible, reachable in progression, connected to a meaningful source and/or use, coherent with neighboring content, and understandable to players. Live schemas, records, references, the cookbook and scenario guide are the source of truth. For behavior and limits that the API may not fully enforce, verify the matching current server implementation. Archived reports and old plans are examples, not current rules or owner approval.

1. **Purpose and baseline.** State the player-facing purpose, progression/role, world and runtime host. Search existing content and use `find_similar` to compare name, role, effects and behavior. Inspect a closest working example and current context before authoring.
2. **Resource contract.** Load only the target schemas and needed references. Verify required fields, enum pairs, JSON structures, foreign keys, display/storage limits and runtime semantics. Do not assume a successful API validation checks every display or runtime constraint.
3. **Dependency reachability.** Trace the relevant producer → record → consumer/unlock path: drops, gathering, fishing, recipes, shops, quests, scenarios, rewards, item effects, NPC/mob references and world entry points. Identify orphan records, inaccessible required items, missing links, circular paths and unintended duplicates.
4. **Items and crafting.** Give each new item a gameplay role, progression tier, valid acquisition path and intended use/consumer where applicable. Resolve craft ingredients recursively; verify they are obtainable at the intended craft level, outputs and quantities are valid, and no self-recipe or cycle exists.
5. **Quest integrity.** Verify how the quest is acquired (NPC giver, board, prerequisite/next quest or intentional scenario route), continuous step order, valid task targets, NPC/world references and hand-in behavior. Confirm each required item exists and is obtainable before it is requested. For task-driven NPC dialog, verify the actionable `action:true` line and inspect same-step NPC ordering so another NPC cannot skip the task or reward handoff. Compare objective counts, item/NPC/location names and rewards against dialogue and completion text. Verify required-item pickup/show/consumption semantics against current server code; do not infer them from field names.
6. **Scenario control flow.** Resolve the host first: scenario file, dungeon base run, item event block or quest-bot event block. Each `on_*` block is an isolated run with its own steps, variables, tags, actors and triggers. Design the step/link graph before components; validate every branch, wait, timeout, loop and exit. `execution_time` and `delay` are ticks; wait durations and timeouts are seconds. Check `all_of`, `any_of` and `sequential` semantics, mob tags versus actor tags, tag creation order and tagged wave limits. Use `call_step_id` for reusable phase subroutines: the called step runs once and the run continues with the caller's own successor; an explicit link, timeout or `goto` inside the phase leaves it without returning, and the server refuses recursive calls.
7. **World placement.** Inspect `get_context`, structural `analyze_map` output and a focused screenshot. Verify every new/changed position with `placement_check`/`check_points` and `nearest_standable_point`; use the correct world and resource-specific coordinate fields. Do not infer exact coordinates from a minimap alone or silently accept an automatically relocated collision point.
8. **Dialogue and text.** Verify supported placeholders/tokens, markup, field/display limits and wording against current runtime rules. Ensure every stated quantity, item, NPC, location and reward matches structured objectives. Preserve intentional lore, proper names and dialect words; do not “correct” them as ordinary typos without evidence.
9. **Final gate and report.** Run the relevant analyzer (especially `analyze_scenario` for scenario data), resolve errors and every design hint, review remaining warnings, then run `validate_operations` and `preview_operations`. Report purpose/scope, dependency links, quality checks actually performed, exact diff and unresolved assumptions. Validation/preview alone does not prove quest playability, scenario correctness, map placement or narrative quality.

The framework is intentionally methodology-only: it does not copy archive records, numeric values or owner-specific naming/length thresholds into live content. The checks use current schema/runtime/owner constraints and only the relevant domains.

### Scenario experience design contract (`scenario_design_framework`)

For scenario creation or revision, read `get_scenario_guide(section='playbook')` (short) and refresh `analyze_scenario(library=true)` when you need the current corpus. Design is free-form: the only hard gate is runtime correctness, everything else is an optional pantry.

1. **Resolve the host.** Dungeon base steps, item `on_*`, quest-bot `on_*`, standalone file or world event - each `on_*` block is an isolated run with its own IDs, variables, tags, actors and triggers.
2. **Start from one idea sentence** - player promise, main verb, signature moment. Scale the brief to the request; a single interaction can be a complete scenario. No archetype, variety, choice or cast quotas.
3. **Invent freely.** Examples, patterns and archetypes (social investigation, exploration, puzzle, escort, defend, precision, survival, dynamic encounter, boss, choice/rank, world event) are starting points to borrow, mix or ignore. Familiar shapes are allowed when requested or when the idea wants them.
4. **Cast/staging advice (not gates).** Different named people often read better as different `bots_info` (live pool or newly created via ref); `bots_npc`/`quest_bots` place an identity at a point with a job. Actors may patrol/follow/move/teleport/talk - or stand still. One recurring NPC and multi-step relays are both legitimate structures.
5. **Plan the completable skeleton.** Unique step IDs, links inside the run, success/failure/timeout exits, loops that take time and exit, completion component. Verify every component/field against the live catalogue/schema - the validator enforces runtime rules.
6. **Verify.** Run `analyze_scenario` until zero errors; `design_hints` are advisory (fix cheap breakage, intentional choices may stay). Then `validate_operations` and `preview_operations`. Never claim zero errors unless the final analyzer actually reports zero, and do not claim analysis proves enjoyment or balance.

### Whole-journey experience balance

Balance is not a collection of independently reasonable item or monster values. Evaluate the player's complete path from onboarding to endgame, and the transitions between stages. Use the live `bootstrap.balance_framework.experience_balance` contract as the source for player-journey checks.

For each affected progression band:

- Map the player path from initial access through goals, acquisition routes, build growth, unlock gates, encounters, rewards and the next milestone. Derive stage boundaries from current data and owner-approved targets; do not invent level ranges.
- Compare like-for-like solo and party cohorts, representative builds/roles, ordinary and efficient routes, and adjacent progression stages. State sample sizes, data freshness and missing cohorts.
- Measure effective time between meaningful milestones, including travel, competition, waiting, consumables, fees, retries and recovery where the runtime/data supports it. A theoretical drop expectation is not a guaranteed player outcome.
- Model difficulty as several dimensions: damage pressure, survivability, clarity/counterplay, execution precision, resource/time pressure, coordination and recovery cost. Check abrupt spikes, trivialized content, mechanics introduced without preparation, and party-size unfairness.
- Verify that rewards are useful when earned, meaningful choices have real trade-offs, mandatory items have reachable sources, alternate routes exist where intended, and one farm/build/profession does not invalidate the rest of the game.
- Inspect friction and failure recovery. A challenging encounter should offer understandable feedback and a viable way to try again; a failure should not silently lock the player out of progression.
- Use evidence labels and confidence gates. Do not invent telemetry, claim player enjoyment from static validation, or call a tuning value ideal without stating its objective, evidence and uncertainty.

Report the journey stage map, milestones, cohorts, pacing/difficulty bottlenecks, progression skips/dead ends, normalized before/after metrics, viable/dominant routes, dependencies, alternatives, confidence and checks actually run. Prefer the smallest coherent changes. Never fix a symptom by blindly inflating XP, drops, stats or rewards.

### Deep balance analysis contract (`balance_framework`)

For any gameplay, economy, progression, reward or combat tuning task, read `bootstrap.balance_framework` and use the MCP prompt `balance_mrpg_content`. The framework is methodological; it intentionally does not ship fixed prices, drop rates, player curves or owner-specific exceptions. It is also a shared quality gate for ordinary create/edit tasks: when a change affects numeric gameplay outcomes (price, stats, power, chance, quantity, reward, respawn or progression requirements), apply the relevant balance checks even if the request was not named “balance”. Purely narrative/presentation changes with no gameplay effect do not require a full pass.

1. **Scope and authority.** Define the exact targets, level/tier band, player role/build, party size, intended outcome and exclusions. Treat explicit owner-approved constraints as hard boundaries. A pending suggestion or archived workspace/report is not approval.
2. **Fresh baseline.** Read current schemas and live records. Build a representative cohort with the same tier, level, role, source and progression stage; state sample size, outliers and data freshness. Do not silently substitute stale dumps or cached reports.
3. **Runtime mechanics.** Verify every material formula against the current executable server source and matching configuration/model. Record commit/version and file/function/line when available. Check chance semantics, source/player level, quantity, shared or independent rolls, caps, minimums, rounding, stacking, respawn, multiplier timing and per-player reward distribution. Mark unavailable mechanics as unverified rather than guessing.
4. **End-to-end dependency graph.** Trace relevant acquisition and consumption paths: mob drops, gathering, fishing, boxes, scenarios, quests, crafts, vendor buy/sell paths, conversions, sinks, unlocks and repeatable loops. Inspect alternate routes and shared sources; avoid double-counting expected rewards.
5. **Common units.** Calculate expected throughput using the actual chance, quantity, cycle time, travel, spawn/respawn, competition and modifiers. Express acquisition/recipe cost as effective player time at a named level, or use a currency conversion verified in the current game. Never compare unlike currencies or raw prices without conversion.
6. **Combat and progression.** When relevant, compare representative player builds/classes around the target level and intended party sizes. Include gear, skills, effective HP, damage, sustain, kill time, incoming threat, mob behavior, boss/quest/scenario scaling, crowd/AoE, spawn density and respawn as implemented. Do not reuse one scaling formula across different runtime hosts without proof.
7. **Propagation and convergence.** Recalculate all downstream systems affected by a proposed change, not only the edited row. When a trusted executable balance model exists, run the complete affected chain against one shared proposed state until a full pass produces no further field changes; verify determinism and detect cycles/oscillation. Without such a model, perform an explicit dependency sweep and mark mathematical convergence as unverified.
8. **Sensitivity and confidence.** Vary uncertain inputs over defensible ranges. Label evidence as `verified_runtime`, `live_record`, `observed`, `modeled`, `assumed` or `unknown`; do not present model estimates as observed player behavior.
9. **Required report.** Return the baseline/cohort, source references and formulas, normalized before/after metrics, impacted and unaffected dependencies, smallest proposed field deltas, side effects, confidence, sensitivity, unresolved gaps and the checks actually run.

10. **Shared model and regression suite.** Prefer one deterministic read-only model over per-task utilities. Run modules from one immutable snapshot/config/source revision and reuse parsed data; parallelize only independent modules. The bootstrap exposes `analysis_pipeline` and `regression_invariants`: source coverage, recipe integrity, tier progression, trade arbitrage, reward coverage, stat calibration, combat targets, data integrity and fixed-point verification. Use current owner-approved thresholds; do not copy workspace-specific constants. After the complete change set, recompute in dependency order until no fields change, then run a separate final pass and require identical output. If no executable model is available, mark fixed-point verification as unverified.

Important: `validate_operations` and `preview_operations` verify API/server acceptance and the proposed diff; they do **not** prove that the resulting content is balanced. Do not claim a simulation, fixed point or test unless the corresponding executable check actually ran. Expand a focused task only as far as its real dependency graph requires.

When a companion balance model or analyzer exists, prefer its shared deterministic read-only entrypoint over per-task scripts. Run domain modules against one immutable snapshot and versioned config/source revision, reuse parsed data, and invalidate cached results whenever any input hash changes. Keep tunable parameters in one versioned configuration with units, provenance and explicit owner-controlled markers. Require dry-run/check support, machine-readable outputs with snapshot/config/source hashes, stable repeated outputs, regression/invariant tests and no direct game-database writes; do not duplicate tuning constants in prompts or separate calculators.

### Executable tuning tools (`tuning_framework`)

Editor Studio ships exactly such a companion model for shared economy/balance settings, exposed as four MCP tools (disable with `MRPG_TUNING_MCP=0`). Discovery chain for an agent:

1. `tools/list` shows `tuning_read`, `tuning_report`, `tuning_content`, `tuning_solve` with unit/workflow descriptions.
2. `bootstrap_editor` returns `capabilities.tuning_tools`, the short `tuning_framework` contract (tool list, AI-writable `ai_keys`, storage-unit and per-coordinate limit rules, step sequence) and this section's companion protocol at `editor-studio/docs/AI_BALANCE_GUIDE.md`.
3. `tuning_read` with `action=help` returns the **live** `verify.max_change` limit and key list from the database — never hardcode them in a prompt.

Operational flow: `tuning_report` (respect `stale`, read `axes` and the `worst` cells; pass `context`/`level` for a bounded point-diagnosis slice of snapshot cells) → one hypothesis → `tuning_solve` with `mode=simulate` and complete replacement values for the maps (optionally filtered by `context`/`level` for point-tuning; `before`/`after` split monotonicity vs corridor violations and include the five `worst` cells of the slice, `note` explains empty candidate lists; simulation uses the live `verify.max_change` limit, i.e. exactly what the submit gate accepts) → `tuning_content` for every affected item/mob/quest/craft → a single `tuning_read action=propose` change request whose `message` states before → after, evidence figures and rollback → after human approval, repeat `tuning_report` and compare against the claim. Values are storage units (×100 coefficients: `50` = 0.5; percents are integers, integral floats/strings accepted; integer settings may always move by at least one storage unit). Targets, curves, tolerance, limits and structure are closed to AI — never move the goalposts you are measured against, and never claim an improvement that no simulation actually ran. The full step-by-step protocol with a lever-per-symptom table and a worked example is `docs/AI_BALANCE_GUIDE.md`; human-side publication/rollback is documented in `TUNING.md`.

### Live `manifest` (`api_version` `2.0`)

```http
GET /editor-studio/api/ai.php?action=manifest
```

After login (with a Bearer token or a guest session) it returns the current state:

- `capabilities` and `discovery_urls`: supported capabilities (`model_agnostic`, `session_bootstrap`, `content_authoring_workflows`, `content_quality_framework`, `data_driven_balance_workflow`,
  `auto_resource_discovery`, `mcp_jsonrpc_2_0`, `mcp_tool_annotations`, `llms_txt`,
  `global_search`, `entity_context`, `batch_get`, `rich_filter_operators`, `sorting`,
  `symbolic_refs`, `self_healing_validation`, `change_request_lifecycle`, `bearer_tokens`,
  `scoped_rbac`, `patch_json_merge`, `copy_records`, `dangerous_confirmation_gate`,
  `optimistic_concurrency`, `idempotent_propose`, `scenario_analysis`, `scenario_design_quality`,
  `scenario_corpus_dependency_check`, `similar_records_search`,
  `similar_records_create_warning`, `verify_before_propose`, `map_intelligence`,
  `map_screenshot_render`). The `recommended_workflow` field inside the manifest fixes the
  safe cycle `search_editor → get_context → analyze → similar → apply_patch → validate →
  preview → propose → manage_change_request`.
- `auth`: the role (`guest` / `admin`), the login method (`bearer_token` / `session`), the
  active `token_scopes` (`read`, `create`, `update`, `delete`), `granted_pages`,
  `direct_db_writes_allowed: false`.
- `limits`: personal limits of the account (`max_operations`, `max_pending`, `cooldown`, the
  length of `nickname`/`message`, `max_scenario_bytes`).
- `pagination`: `default_limit: 50`, `max_limit: 500`, `default_max_bytes: 524288`,
  `max_response_bytes: 8388608`.
- `error_format`: the unified error response schema.
- `operation_types`: `create`, `update`, `copy`, `delete` (both key synonyms are accepted:
  `type` and `action`).
- `temp_id_convention`: the range of temporary IDs `2000000000..2000999999`.
- `resources_summary` and `resources`: **full schemas + examples (`examples`) of the available
  resources**, including automatically discovered new tables from `db-resources.php`
  (`auto_discovered: true`). If only a compact header without schemas is needed, pass
  `?include_schemas=0`.
- `scenario_schema` and `map_schema`: allowed `components`, `on_*` events, the rules of
  delays/text/coordinates, DDNet v4 tile identifiers (`tile * 32 + 16`). `known_components` is
  the whole catalogue; every mode in `modes` offers the same list, because the server allows
  every component in every kind of scenario. `component_aliases` maps the legacy names to the
  component that replaced them — never write a legacy name into a new blueprint.
  It also lists `trigger_events`, `variable_operations`, `expression_names`, `routing_fields`,
  `step_fields`, `host_blocks` (which `on_*` blocks each DB host runs) and `authoring` — the
  short form of the scenario guide (core rules, top pitfalls, where to read the rest).

---

## 3. Authentication: scoped AI tokens and guest session

### Option A (recommended for AI/MCP): scoped Bearer AI token

The administrator issues a token in the **Guest users** section (`guests-editor.html` →
`New token`), binding it to a guest account, to a permission preset (`Read only` /
`Content author` / `Full access` or a custom set of `read`, `create`, `update`, `delete`) and,
if desired, narrowing the list of tabs (`pages`) inside the ones already granted to the guest.
Right after the issue the modal shows ready-to-copy configurations (**MCP HTTP**, **MCP
Stdio**, **Chat prompt**) with the URL and the token filled in.

```http
GET /editor-studio/api/ai.php?action=manifest
Authorization: Bearer esai_<your_token>
```

Tokens work both in the REST API (`api/ai.php`, `api/change-requests.php`,
`api/auth.php?action=status`) and in MCP (`/mcp`, `tools/mcp-stdio.mjs`), do not require a
cookie and `X-Editor-CSRF`, are stored in SQLite as a `sha256` hash and can be revoked
instantly. The token and the connection can be checked with one command:

```bash
node tools/mcp-stdio.mjs --url https://your-host/editor-studio --token esai_<your_token> --check
```

### Option B (browser session + CSRF)

```http
GET /editor-studio/api/auth.php?action=status
```

Then:

```http
POST /editor-studio/api/auth.php?action=guest_login
Content-Type: application/json
Origin: http://127.0.0.1:8080
X-Editor-CSRF: <csrf>

{
  "login": "ai_assistant",
  "password": "your-guest-password"
}
```

The response returns `role: "guest"` and an **updated** `csrf` — the new `csrf` must be used
for all following cookie `POST` requests.

---

## 4. Unified response and error format

A successful response always contains `"ok": true`.
Any error (including `400`, `401`, `403`, `404`, `405`, `409`, `413`, `415`, `429`) is returned
in a unified JSON format:

```json
{
  "ok": false,
  "code": "quest_flags_conflict",
  "error": "In operation #0: incompatible mutually exclusive quest flags: Tutorial, Type main.",
  "field": "Flags",
  "errors": [
    {
      "index": 0,
      "code": "quest_flags_conflict",
      "field": "Flags",
      "message": "In operation #0: incompatible mutually exclusive quest flags: Tutorial, Type main."
    }
  ]
}
```

The human-readable `error` and `message` texts in the example are translated: the server
produces them in Russian. The `code` values are stable, and an agent should branch on them.

| HTTP | Typical `code` | Meaning |
|---|---|---|
| `400` | `missing_action`, `missing_required_field`, `invalid_json`, `invalid_id`, `invalid_filter`, `unknown_field`, `unknown_filter_field`, `validation_failed`, `quest_flags_conflict`, `too_many_operations`, `invalid_filename` | Error of request parameters or data validation |
| `401` | `auth_required`, `session_expired` | The session is not authorized |
| `403` | `resource_forbidden`, `guest_forbidden`, `csrf_token`, `missing_origin`, `cross_origin_forbidden` | Access to the resource/action is forbidden or a POST security error |
| `404` | `unknown_resource`, `record_not_found`, `scenario_not_found`, `request_not_found` | The resource, record, scenario or change request was not found |
| `405` | `method_not_allowed` | A GET method was called through POST or vice versa |
| `409` | `version_conflict`, `base_hash_mismatch`, `request_not_pending`, `scenario_exists` | A version conflict, an outdated scenario hash or a request that was already reviewed |
| `413` | `payload_too_large` | The request body exceeds 2 MB (or a scenario > 1 MB) |
| `415` | `unsupported_media_type` | `POST` was sent without `Content-Type: application/json` |
| `429` | `rate_limited`, `too_many_pending`, `queue_full` | The rate limit was exceeded (`Retry-After` in the header) or the limit of active requests |

---

## 5. Pagination, filtering and response size limit

All list methods (`list` for database tables, `scenarios`, `maps`, reference books and
`references?source=...`) support a unified contract:

- `limit` (1..500, `50` by default; up to `1000` for reference books);
- `offset` (`>= 0`, `0` by default);
- `max_bytes` (4096..8388608, `524288` = 512 KB by default): a soft budget of the serialized
  `rows` array. If the next record would take the response beyond the budget, the selection
  stops (at least 1 row per page is guaranteed, so that `offset` always moves forward);
- Response fields: `total`, `limit`, `offset`, `has_more`, `next_offset` (`null` at the end of
  the list), `truncated` (`true` if the `max_bytes` limit was hit), `max_bytes`, `bytes`.
- **Field projection (`fields`):** in `list` and `get` for database tables only the needed
  columns can be listed, comma-separated (`?fields=ID,Name,Type`). The primary key is added
  automatically; an unknown column is rejected immediately (`400 unknown_field`).
- **Compact reading of scenarios (`summary_only=1`):** in
  `get&resource=scenarios&id=...&summary_only=1` meta-information, `sha256` and the structural
  `summary` are returned without the raw `content` body.
- **Filtering and sorting (`filter`, `sort`):**
  - `search=...` (substring search over indexed/search columns or scenario metadata);
  - `filter={"Col":"Val","Status":["A","B"],"Deleted":null,"Price":{"gte":100,"lt":1000},"Name":{"contains":"Sword"},"ScenarioData":{"not_null":true}}`
    — exact matches, `IS NULL`, `IN (...)` and the object operators `eq`, `ne`, `gt`, `gte`,
    `lt`, `lte`, `contains`, `prefix`, `like`, `in`, `is_null`, `not_null` are supported (for
    `scenarios` also `scenario_mode` and `valid_json`); a typo in a column or operator name
    returns the `did_you_mean` hint;
  - `sort=-ID` / `sort=Name` — sorting by any allowed column (`-` before the name means `DESC`,
    `ASC` by default);
  - or the flat query parameters `filter_key=...&filter_value=...` / `filter_values=a,b`.

### Example request with filtering, projection and a byte budget

```http
GET /editor-studio/api/ai.php?action=list&resource=items&filter={"Type":"Quest"}&fields=ID,Name,Description&limit=20&offset=0&max_bytes=16384
```

Response:

```json
{
  "ok": true,
  "resource": "items",
  "rows": [
    { "ID": 10, "Name": "Old Parchment", "Description": "Quest clue" }
  ],
  "total": 3,
  "limit": 20,
  "offset": 0,
  "has_more": true,
  "next_offset": 1,
  "truncated": true,
  "max_bytes": 16384,
  "bytes": 15980
}
```

---

## 6. Reference of the methods of `api/ai.php` and `api/change-requests.php`

### `GET api/ai.php?action=resources[&resource=items]`

Returns the detailed schema of one allowed resource or the map of all allowed resources.

### `GET api/ai.php?action=search&q=<query>[&resources=items,quests,scenarios][&per_resource_limit=5]`

Cross-resource search over all database tables, scenarios and maps allowed to the guest in one
call (MCP: `search_editor`). It removes the need to guess the table before reading; if a numeric
query is passed (for example, `q=42`), it additionally looks for exact matches on primary keys.
Returns the ranked list `top_matches[]`, the grouped results `groups` by resource and
`searched_resources`.

### `GET api/ai.php?action=context&resource=<res>&id=<id>[&max_relations=25]`

A 360° snapshot of an entity and its surroundings in one request (MCP: `get_context`, resource
template `mrpg://context/{resource}/{id}`). Returns the record itself (`record`), the allowed
outgoing references with names (`outbound`), the incoming related rows from allowed tables (for
example, for a quest — the quest steps `quest_bots` with bot names, rewards/items, references
to the world and mentions in `scenarios`; for a world — houses, guild houses, warehouses,
dungeons, quests, NPCs, mobs and the reference to `map`) and a warning about incomplete
references.

### `GET api/ai.php?action=get`

- **Database (one record or a batch of up to 50 IDs):**
  `?action=get&resource=quests&id=12&fields=ID,Name,WorldID,ScenarioData&include_references=1`
  or in a batch `?action=get&resource=items&ids=10,11,12&fields=ID,Name,Type` (returns
  `rows[]`, `found_ids[]`, `missing_ids[]`).
- **Scenario:** `?action=get&resource=scenarios&id=dungeon_gate.json&include_references=1`
  (or `&summary_only=1`).
- **DDNet v4 map:** `?action=get&resource=maps&world=1&include_entities=1&include_minimap=1&x=18736&y=1584`

  Returns the full map data (not only collisions): sizes in tiles/pixels
  (`width_tiles * 32`), all layers (`game_layer`, `front_layer`, `switch_layer`, `tele_layer`,
  `speedup_layer`, `visual_layers` with the categories
  `architecture`/`interior`/`terrain`/`nature`/`water`/`props`/`sky_bg`, `quad_layers`, the
  list of tilesets `images`, `groups` with parallax, `map_info`), the terrain profile
  `terrain` (composition and ground heights), the recognized `structures`
  (`castle_or_guild_hall`, `house`, `shop_or_service`, `dungeon_or_ruins`,
  `cave_or_underground`, `building`) with bbox and the number of floors, the named
  `#zone`/`#action_zone`/`#text`, the correlated database objects `world_objects` (houses,
  guild houses, warehouses, aethries, NPCs, mobs, portals, dungeons) and the extended
  `point_check` (`terrain_context` with the roof/floor/environment type and
  `nearest_standable_point`, the overlapping visual layers `visual_layers_at_point`,
  `inside_structure`, `nearby_structures`, `nearby_objects`) and the visual-aware
  `placement` block described below.

#### Visual-aware placement (`point_check.placement` and `placement_check`)

Collision is only half of a correct position. The map paints layers **after** characters: the
FRONT tile layer (counters, crates, bushes, wall tops) and every world-aligned *foreground*
visual tile layer. An NPC standing there passes the collision test and is then drawn half-hidden
inside furniture. The analysis therefore scores every point with one shared deterministic model
(`api/map-placement.php`), which mirrors what the client actually draws:
- a tile layer is only counted when it has a tileset (`image_index >= 0`); every shipped MRPG map
  keeps its front layer with `image = -1`, i.e. as a collision-only copy that is never rendered;
- foreground *doodad* layers (grass, leaves, small plants) are `sparse`: decoration at the feet,
  never body cover;
- only solid foreground art (architecture, interiors, water) hides an entity.

- blockers — `solid`/`death`/`nohook`/`water` tiles, no floor under the feet, out of bounds;
- visibility — `placement_covered_by_front_layer` (front tile over the body) and
  `placement_foreground_decor_cover` (foreground visual layer over the body). Decor that
  covers only the feet cell (grass, a small stone) is `placement_front_decor_at_feet`: the
  figure stays visible, so it costs score but never hides the spot;
- context — `placement_narrow_niche`, `placement_wall_on_one_side`, `placement_object_crowding`
  (other NPCs/mobs/boards within `object_distance` tiles), `placement_outside_target_structure`,
  `placement_on_entity_tile`, bonuses for open sides and a spot inside the requested structure.

The result is a `verdict` (`ideal` | `good` | `risky` | `poor` | `hidden` | `invalid`), a
`score` 0…100, bilingual `issues[]` with `code`/`severity`/`message`/`message_en`, the
`footprint` (characters 1x2 tiles, point records 1x1, anchored at the feet) and
`coverage` (`front_layer_cells`, `front_layer_body_cells`, `foreground_decor_cells`,
`foreground_body_cells`, `clear`).

`analyze_map&resource=maps&world=1&x=..&y=..` accepts `kind`
(`npc`|`quest_bot`|`mob`|`warehouse`|`quest_board`|`point`), `candidate_radius` (default 8) and
`candidate_limit` (default 5) and returns:

- `point_check.safe_for_placement` — collision **and** visibility; `collision_safe` keeps the
  old collision-only answer;
- `point_check.visual_visibility` — `clear` | `feet_decor` (only the feet cell is decorated:
  grass, a small prop) | `behind_front_layer` | `under_foreground_decor` | `blocked` (the cell
  itself is unusable, so its decoration means nothing);
- `point_check.terrain_context.nearest_standable_point` — the nearest spot that is standable
  **and** visually clear (`score`, `verdict`, `visual_clear`), not merely collision-free;
- `point_check.placement.candidates[]` — ranked clean spots (score desc, distance asc) with the
  same issues, so a position can be picked without guessing. A candidate is a promise: never in a
  wall, never floating, never under front-layer/foreground decoration (not even on the feet).
  Inside a building the search first scans that building (`placement.search.scope =
  structure`) and only falls back to the plain radius when the building has no free spot;
- `placement_layer` in the map summary — `front_layer_rendered` plus how many cells of the map
  are covered by the front layer / foreground / background visual layers and how many carry
  sparse doodads.

`placement_check` (and `check_points`, `audit_world_positions`, `validate_operations`) use the
same model: the answer carries `visibility`, `geometry.visual` and ranked `alternatives[]`
that never sit under front-layer decor, and a body-covering point raises the warning
`placement_covered_by_front_layer` with a ready-to-use `suggested_fix` (decor on the feet cell
alone is only `info` with `placement_front_decor_at_feet`). Take coordinates from
`alternatives[0]`/`candidates[0]` instead of a collision-free tile that the map paints over.

### `GET api/ai.php?action=references`

- For a specific record or scenario file: `?action=references&resource=items&id=10` (outgoing
  and incoming references only over the tables and scenarios allowed to the guest).
- For a reference book: `?action=references&source=attributes&search=Str&limit=50`.
- Without parameters: the full dependency graph of the schema between the available resources.

### `GET api/ai.php?action=analyze[&resource=scenarios|maps][&id=file.json | &world=1]`

Deep analysis of scenarios or maps (read-only, `scope: read`):

- **Scenarios (`resource=scenarios`):**
  - **One file** (`&id=dungeon_gate.json`): `summary` (steps/events), the inventory of
    components `components` (`type`, `count`, `steps`, `status`: `known` | `legacy` |
    `unknown`), `unknown_component_types`, type-safe outgoing `references` with an existence
    check in the database (`exists`, `label`), aggregated `dependencies` by table
    (refs/unique/missing) and the `dependency_ok` flag, the incoming references `inbound` (who
    references the scenario, including `items.Data.use_scenario.name`), and `reuse` — other
    scenarios that use the same component types (to reuse logic instead of duplicating it). The
    response contains `baseHash` (SHA-256) for the following `propose`.
  - **The whole directory** (without `&id=`): the summary `mode=corpus` — `scanned` /
    `truncated` (up to 200 files), invalid JSON (`invalid` with `parse_error`), the histogram
    `components` (in how many scenarios every type occurs), `reference_total` and the report
    `missing_references` (up to 100 rows: `filename`, `path`, `target`, `id`) for all
    references of scenarios to bots/items/worlds/quests — a ready map of broken dependencies.
    The `search` parameter filters the files by the same fields as `list`.
- **Maps (`resource=maps`):**
  `?action=analyze&resource=maps&world=1[&target=guild_house:1|house:1|zone:1|spawn|overview][&structure_kind=castle_or_guild_hall|house|...][&x=...&y=...&radius=...][&compact=1]`
  (or `&path=main.map`, MCP tool `analyze_map`).

  Returns a structural and semantic analysis of the map: the classification of visual layers
  and tilesets, the terrain profile (`terrain.elevation_profile`), the catalog of recognized
  structures (`structures.items` with the type `castle_or_guild_hall` / `house` /
  `shop_or_service` / `dungeon_or_ruins` / `cave_or_underground` / `building`, coordinates and
  bound database objects), the named zones, the context of the point (`point_check` +
  `nearest_standable_point`) and the semantic ASCII minimap of the selected area
  (`region_analysis.semantic_minimap`).

- **Scenarios stored in the DB** (`&source=dungeons|items|quest_bots&id=<record id>`, MCP
  `analyze_scenario` with `source`): reads `dungeons.Scenario` or `ScenarioData`, tells how the
  server runs it (`runs_as`: dungeon base steps, universal `on_*` blocks, or a world `on_use`
  when `items.Data.use_scenario` is set), lists every run with its steps, triggers and
  component histogram and whether the server executes it (`executed_by_server`), and returns
  validation `errors`/`warnings`, `missing_references` and `design_hints`.
- **`design_hints`** (file and DB analysis): gameplay mistakes the validator lets through —
  `parallel_cutscene`, `camera_zero` (also an unread component `delay`), `tagged_wave_kill_target`,
  `unknown_mob_tag`, `variable_never_written`/`variable_never_read`, `instant_loop`,
  `no_completion`, `base_steps_on_items`. Each hint has `code`, `severity`, `path`, `message`;
  the codes are explained in the guide section `pitfalls`.

For database records (bots, items, worlds) use `references`.

### `GET api/ai.php?action=scenario_guide[&section=<name>]`

The scenario authoring guide (read-only, `scope: read`; MCP tool `get_scenario_guide`, resource
`mrpg://scenario-guide`, prompt `design_mrpg_scenario`). Read it before creating or editing any
scenario. Sections:

| Section | Content |
| --- | --- |
| `runtime` | Where scenarios live (files, `dungeons.Scenario`, `items.ScenarioData` + `Data.use_scenario`, `quest_bots.ScenarioData`), modes, server entry points, the run lifecycle |
| `structure` | File, step and common component fields; positions; ids |
| `logic` | `all_of` / `any_of` / `sequential`, ordinary and decisive links, decisions on entry vs waiting, loops, state |
| `expressions` | Operators, `players`, `alive`, `avg_level`, `max_level`, `step_time`, `${var}`, `@tag`, `hp(@tag)`, `event_value`, texts |
| `triggers` | Events, filters, `when`, `once`, `do`/`goto`, ready-made trigger JSON |
| `actors_and_tags` | Mob tags, respawn rules, actors, roles, actions, camera |
| `components` | Every component: what it does, the fields that matter, outputs, tips |
| `event_blocks` | Which `on_*` block runs when, for items and quest bots |
| `patterns` | Cutscene, gated fight, waves, boss phases, random branch, counter loop, objective vs timer, choice menu, item fork, event scoring, escorts, world event from an item |
| `pitfalls` | Mistakes with fixes (codes shared with `design_hints`) |
| `examples` | `scenarios/example_01…31_*.json`, `dynamic_boss.json`, `tutorial_data.json`: topic, level, live mode/steps/components |
| `db_examples` | Annotated scenarios that live in the DB (four dungeons, summon items 411–437, quest-bot cutscenes) and how to read them |
| `workflow`, `checklist` | The authoring procedure and the final review list |

Without `section` the whole guide is returned (`guide`); an unknown section answers
`400 unknown_section` with `allowed`.

### `GET api/ai.php?action=map_screenshot&world=<id>[&target=overview][&mode=hybrid|visual|schematic][&format=json|png]`

Server-side rendering of a PNG screenshot of the map or of a specific structure/area
(read-only, `scope: read`; MCP tool `get_map_screenshot`):

- **Modes (`mode`):**
  - `hybrid` (default) — a real visual render of the tilesets (built-in RGBA and external
    `data/mapres/*.png`) and of the map quads + semi-transparent outlines of structures/houses/
    castles, labels, markers of spawns/database objects and a coordinate ruler;
  - `visual` — the pure in-game visual look without schematic overlays;
  - `schematic` — a structural and collision scheme (ground, walls of structures, interiors,
    caves, water, death, houses, services, spawns, database objects).
- **Frame area (`target` or coordinates):** `overview`, `spawn`, `guild_house:<id>`,
  `house:<id>`, `zone:<num|name>`, `structure:<id>`, `warehouse:<id>`, `aether:<id>`, or
  `x`/`y`/`radius` (`radius_tiles`), `x0..y1`, `tx0..ty1`; optionally `highlight_x`/
  `highlight_y` (a red crosshair on the point), `width` (256..1600), `height` (256..1200),
  `show_grid`, `show_structures`, `show_labels`, `show_objects`, `show_collision`.
- **Format (`format`):** `json` (returns `image_base64`, `data_uri`, `viewport`,
  `coordinate_mapping` with the exact formula for converting image pixels into MRPG world
  coordinates and the list of visible structures/zones) or `png` (returns binary
  `Content-Type: image/png` + the header `X-Map-Viewport`). Through MCP
  `get_map_screenshot` the image is returned as a native multimodal block `type: "image"`
  (`image/png`) without duplicating base64 in the text.

### `GET api/ai.php?action=similar&resource=<res>&name=<Name>[&limit=5]`

Search for similar **existing** records before creating a new one (anti-duplicates, read-only).
It works with any database table that has a human-readable column (`items`, `quests`,
`bots_npc`, `worlds`, …) and with reference books (`skills`, `attributes`, …). Scoring is the
Dice coefficient over bigrams of the normalized text (lowercase, no punctuation, the Russian
letter "yo" U+0451 is folded to "ye" U+0435) plus
a bonus for containment; case-insensitive. Response: `candidates: [{id, label, score,
score_percent}]` (by descending score), `scanned` (how many rows the prefilter looked at),
`threshold`. Resources without a name column (for example, `quest_bots`) return an empty list.

In addition, `validate`/`preview`/`propose` on `create` automatically add the entry
`similar_records_found` with the list of similar records (score ≥ 62%) to `warnings` — the
agent must compare them before sending the request.

### `POST api/ai.php?action=apply_patch`

**Verify-before-propose** (read-only, no writes to the database/SQLite/files; `scope: read`):
runs exactly the same validation as `propose`, then returns the original record/file and the
merged result.

Body: `{ "resource": "items", "id": 142, "patch_json": { "Data": { "bonus": { "strength": 8 } } }, "expected_before": { "Name": "Old Sword" } }`
(for a scenario: `{ "resource": "scenarios", "filename": "guard_intro.json", "patch_json": {"scenario_mode": "universal"}, "baseHash": "<sha256>" }`).

Response on success: `before`, `after`/`record`, `diff` (field by field for the database,
`scenario_json_diff` for a scenario), `changed_fields`, `noop`, `sha256_before`/`summary_after`
(for scenarios), `normalized_operation`, `warnings`. On an invalid patch — the same `errors[]` /
`code` that `propose` would return, with the status `400|403|409`.

The order of applying the operation is identical to `propose`: first the current record is
read, then `patch_json` (RFC 7396) is applied on top of it. Use this step **between `get` and
`propose`**: if `noop` or the patch is invalid — fix it before sending.

### `POST api/ai.php?action=validate`

Full check of the `operations` array (database schemas, JSON fields, enums, lengths,
uniqueness, quest flag conflicts, check of scenario names and structure `steps` / `on_*`, check
of references and `tempId` `2000000000..2000999999`, check of `baseHash`). **Changes nothing**
and **does not spend the cooldown**. For `create` operations it additionally looks for similar
existing records automatically and adds the warning `similar_records_found` (see
`action=similar`).

### `POST api/ai.php?action=preview`

Dry-run analysis: runs the whole validation + calculates the per-row and per-field `diff`,
checks `before`, the affected relations and warnings (for example, the deletion of an object
that is in use or the change of an already existing scenario). Does not write to the
database/SQLite.

### `POST api/ai.php?action=propose`

Creates a new request in SQLite (`status: "pending"`, `version: 1`) or **updates a pending
request** of the same guest (`request_id` + `version`).

### Maintaining a request through `api/ai.php` / MCP `manage_change_request` and `api/change-requests.php`

The agent can run the whole lifecycle of its requests directly through the unified AI API and
the MCP tool `manage_change_request` (`list` | `get` | `reply` | `withdraw`):

- `GET api/ai.php?action=history` — the list of own requests (`requests[]`) and the audit log;
- `GET api/ai.php?action=request&id=cr_...[&include_messages=1]` — the detailed status of the
  request, its operations and the discussion messages with the administrator;
- `POST api/ai.php?action=request_reply` (`{ "id": "cr_...", "text": "..." }`, scope `create`
  or `update`) — reply in the thread of own request;
- `POST api/ai.php?action=request_withdraw` (`{ "id": "cr_..." }`, scope `update` or `delete`)
  — withdraw a request that has not been reviewed yet (`pending`).

For the web interface the analogous methods of `api/change-requests.php` are also available
(`mine`, `get`, `messages`, `message`, `mark_read`, `withdraw`).

### Built-in editor chat: `chat_status` / `chat` and AI settings

Every editor page has a collapsible AI assistant panel (bottom-right launcher, `Ctrl+/`
toggles it). The chat is deliberately isolated from the external AI API: it lives in its
own endpoint + library (`api/ai-chat.php` + `api/ai-chat-lib.php`), so changes to the
external REST/MCP surface (`api/ai.php`, `api/mcp.php`) cannot break it and vice versa;
the panel talks to the actions below on `api/ai-chat.php`. The assistant runs an **agent loop** with
editor tools — it can search records, open entities, read the scenario guide, analyze
scenario files, validate operations and create Change Requests (scenarios, content,
balance) — and returns deep links the panel renders as action cards. It still **never
writes data directly**: created requests are ordinary pending Change Requests reviewed by
an administrator, exactly like the external API flow. The external REST/MCP API is
unchanged and keeps working outside the editor.

- `GET api/ai-chat.php?action=chat_status` — `{ ok, configured, model, source, guest_bound }`:
  whether a chat provider is configured, without exposing any secrets.
- `POST api/ai-chat.php?action=chat` — body `{ messages: [{role: "user"|"assistant", content}],
  editor?, page? }` (last message must be the user's; at most 40 messages / 60k characters
  are forwarded) → `{ ok, reply, model, actions: [{tool, label, url}], changes: [{type, resource, id, label, url, fields: [{name, before, after}]}] }`. Tools available
  to the model: `search_records`, `open_entity`, `entity_context`, `scenario_guide`,
  `analyze_scenario`, `validate_operations`, `create_change_request`, `list_records`, `analyze_map`, `editor_link`,
  `editor_source`. `open_entity` opens a record by name/ID in one step (best match +
  context + editor URL) and is what "open the Big Pig item"-style requests resolve to.
  The loop allows max 8 rounds / 20 calls, caches identical tool calls per request
  (duplicates — including duplicate Change Request submissions — are short-circuited),
  forces a final tool-free answer round, and falls back to a reply built from the links
  and findings already collected instead of a generic step-budget error.
  Successful `create_change_request` calls return a before/after summary per
  operation (what changed, where, field values before → after); the chat
  response forwards it as `changes` and the panel renders visual diff cards
  under the reply. Model-facing instructions (system prompt, tool
  descriptions, priming) are professional English; provider calls retry once
  on transient failures (network/408/429/5xx), empty provider tool-call IDs
  are replaced with generated ones, and the Anthropic system prompt is sent
  with prompt caching. Provider replies shaped as content-part arrays are accepted, a
  `temperature` rejection (reasoning models) is retried once without it, a
  pasted `/chat/completions` or `/messages` suffix is stripped from saved
  Base URLs, and the probe reports `model_found` plus the exact
  `priming_detail` when the priming completion fails (the card shows both). Request bodies are encoded with invalid-UTF-8 substitution
  and a sanitized retry (non-finite numbers), so a stray bad byte in DB
  text or a provider reply no longer aborts the whole request with
  "failed to build the provider request". Search and open tools honor the bound guest
  identity's page permissions. Creation requests are executed end-to-end in
  the turn: the assistant clones the closest live template (reusing its
  world/bot IDs and coordinates as grounded facts), grounds world events
  with `analyze_map`, iterates validate → fix → submit, and asks clarifying
  questions only when no template or default exists. Operations pass through the same normalization as the REST/MCP
  path (`action` alias, auto-assigned `tempId` for create/copy, symbolic
  `ref` → `$alias` resolution, misplaced `tempId`/`ref` hoisted from
  `data`), so a create without an explicit tempId validates instead of
  failing with `invalid_temp_id`. The bound service guest always carries
  the full editor page set (rebinding repairs a stale guest row), giving
  the chat the same editor rights as a full-access external token. The
  tool budget is 14 rounds / 40 calls; the prompt teaches copy-operation
  cloning over retyping truncated records and at most 3 research calls
  before the first validation. Tool arguments that fail JSON decoding (typically truncated by the
  provider's output limit) are reported to the model verbatim instead of
  being executed as empty arguments; transient provider failures retry
  twice with growing backoff; validation verdicts carry up to 25 errors
  with totals; `open_entity` promotes an exact case-insensitive name
  match over fuzzy ranking. The agent loop also refuses
  permission-asking endings ("allow one more validate call?"): such a
  reply is detected and bounced back with an instruction to execute
  (validate → fix → submit) in the same turn — exactly like an external
  API client drives a task to a submitted Change Request. Questions to
  the user remain only for dangerous-operation consent and template-less
  creative decisions. Authoring is original and map-grounded: templates
  teach formats and rules, the submitted artifact is composed fresh, and
  every position is derived from `analyze_map` of the target world
  (overview pass, then a focused `x`/`y`/`radius_tiles` region around the
  chosen arena; pixel = tile*32+16) — template coordinates are never
  transplanted, and a copy operation is reserved for explicitly requested
  exact duplicates. The loop converges under budget pressure: checkpoint
  instructions at the budget midpoint and near its end stop new research
  and force validate → submit, endings that defer execution to the "next
  message" are bounced back like permission asks, the budget is 16
  rounds / 50 calls, and `invalid_data` validation errors now carry the
  precise field message (unknown field, encoding, size, reference type)
  instead of a generic internal-error text. Everything is enabled by default: the bound
  service guest always carries all editor pages (the stored row
  self-repairs on identity load), its token is issued with every scope
  (read/create/update/delete), the submit-time resource gate evaluates
  the bound identity rather than the browser session (a valid payload no
  longer dies with "section not enabled for your guest account"), and
  the bound chat runs on maximal default limits. Assistant replies render Markdown headings, lists,
  and tables in the panel.
  Reads run as the current session or the bound guest (see below); `create_change_request`
  runs **only** as the bound guest and requires the user's confirmation for dangerous
  operations (`confirm_dangerous`).

Provider configuration is managed on **Settings → AI assistant** (admin only) and stored
server-side; the key is write-only over the API and never returned to the browser:

- `GET api/ai-chat.php?action=ai_chat_settings` (admin) — public settings snapshot
  (`configured`, `source`, `base_url`, `model`, `has_key`, `guest_bound`, `last_probe`).
- `POST api/ai-chat.php?action=ai_chat_settings_save` (admin) — `{ api_key?, base_url?, model?,
  provider?, preset?, clear_key? }`; an empty `api_key` keeps the saved one, `clear_key: true`
  removes it (the Settings card has a dedicated Clear key button). The response is the public
  settings snapshot with the **effective** `base_url` (preset/env/default resolved), a
  last-4 `key_last4` hint and `saved_at`; the card clears the key field only after a
  successful save and never overwrites typed values with empty response fields, so a failed
  save keeps everything you entered. The `ai_chat` row is owned exclusively by
  the chat library: whole-config saves (`store_settings_save`) neither
  overwrite it from a stale snapshot nor delete it as a leftover key, settings
  writes substitute invalid UTF-8 instead of corrupting the row, and the save
  re-reads the persisted snapshot and repairs it once if anything clobbered
  it — the card likewise refuses to report success unless the response
  confirms `has_key`, and load/probe responses never overwrite fields you
  have edited since they were last applied.
- `POST api/ai-chat.php?action=ai_chat_probe` (admin) — the "test / relearn the base"
  check: pings the provider (`GET /models`), rebuilds the knowledge snapshot, then runs a
  real **priming completion** (system prompt with the fresh snapshot; the model confirms
  its role/rules and names the loaded sources). The summary is stored in
  `last_probe.summary` (`priming: ok|failed`), returned as `priming_summary`, and shown
  in Settings — so the button visibly teaches the model, even when a provider does not
  support `/models` listing. This is the "relearn the base" check after changing the
  key/model or updating the editors.
- `POST api/ai-chat.php?action=ai_chat_bind_guest` / `ai_chat_unbind_guest` (admin) — creates
  (or reuses) the service guest `AI assistant`, issues it a scoped AI token
  (`read`/`create`/`update`) kept server-side, and binds it to the chat; unbind revokes
  the token. The bound guest owns the Change Requests the assistant creates.

Provider type is selectable in the same card (`Auto` detects Anthropic by the base URL host).
OpenAI-compatible providers use `/chat/completions` with a Bearer key. **Anthropic (Claude)**
uses the native Messages API (`/v1/messages`, `x-api-key` + `anthropic-version`, `tool_use`
blocks; tools are translated automatically): a Claude key (`sk-ant-…`), Base URL
`https://api.anthropic.com/v1` (or Auto) and a Claude model name (e.g. `claude-sonnet-4-5`)
are all you need.

Settings → AI assistant starts with a provider dropdown (OpenAI, Anthropic Claude, Google
Gemini, OpenRouter, Groq, DeepSeek, Mistral AI, xAI, Together AI, Fireworks AI, local
Ollama/LM Studio, Custom): picking one fills Base URL, the model hint and the protocol type
**before** you paste the key; local presets work without a key at all. The catalog lives
server-side in `ai_chat_provider_presets()` and is returned by `ai_chat_settings`.

Environment variables remain a fallback when no key is saved in settings (the key never
reaches the browser either way):

| Variable | Default |
|---|---|
| `EDITOR_STUDIO_LLM_API_KEY` | — (chat disabled without a saved or env key) |
| `EDITOR_STUDIO_LLM_BASE_URL` | `https://api.openai.com/v1` |
| `EDITOR_STUDIO_LLM_MODEL` | `gpt-4o-mini` |

**Editor knowledge snapshot (memory).** Connecting a key (settings save) and every
`ai_chat_probe` ("relearn the base") rebuild a snapshot stored in settings: the editor
rules are always in the system prompt, and the snapshot adds a manifest of whitelisted
editor sources (`SCENARIO_LOGIC.md`, `AI_API.md`, `EDITOR_GUIDE.md`, `STRUCTURE.md`,
scenario guide/schema sources, component registry, page loader, OpenAPI) with sha256
hashes, plus a **digest** (section headings/structure extracted from each source), so
the model actually receives the editors' content in the prompt — not only file names.
The snapshot section (manifest + digest) is injected into every chat system prompt;
full source texts are served on demand by the `editor_source` tool. Re-running the probe recomputes
hashes, so editor updates since the previous snapshot are detected and reported
(`knowledge.changed` in the probe response, `knowledge` in `ai_chat_settings`) and the
model sees the fresh manifest on its next message.

Without any key, `chat_status` reports `configured: false` and `chat` fails with code
`chat_not_configured` (HTTP 503), which the panel shows as a setup hint.

---

## 7. End-to-end workflow of an AI agent

Below is the full sequence from the first connection to sending a corrected multi-step batch
and revising it after the administrator's remark.

### Step 1. Study the contract and get a session

1. Read the contract without login: `GET api/ai.php?action=openapi`.
2. Get the initial `csrf`: `GET api/auth.php?action=status`.
3. Log in as a guest: `POST api/auth.php?action=guest_login` (with the headers `Origin` and
   `X-Editor-CSRF`), save the new `csrf` from the response.
4. Load the live permissions and schemas: `GET api/ai.php?action=manifest`.

### Step 2. Study the scenarios and similar records, then read the objects

1. **Scenario analysis** (structure, dependencies, reuse of components):
   - `GET api/ai.php?action=analyze&resource=scenarios` — the summary for the whole directory
     (histogram of components, `missing_references` for bots/items/worlds/quests, invalid JSON);
   - `GET api/ai.php?action=analyze&resource=scenarios&id=guard_intro.json` — a deep analysis of
     one file (the inventory `components` with the statuses `known/legacy/unknown` and the
     `replacement` of a legacy name, the allowed
     `references`, `dependencies` with `missing`, the incoming `inbound`, `reuse` — scenarios
     with the same components, `design_hints`). Use the found components instead of creating
     new ones from scratch.
   - Before writing scenario logic read `GET api/ai.php?action=scenario_guide` (or a section:
     `patterns`, `pitfalls`, `examples`, `db_examples`) and open the closest example file or DB
     scenario (`...&action=analyze&resource=scenarios&source=dungeons&id=1`).
2. **Search for similar records** before creating an item (anti-duplicates):
   `GET api/ai.php?action=similar&resource=items&name=Guardian Key` — candidates with
   `score_percent`; if similar records exist, extend the request or reuse them. (The validation
   will also add `similar_records_found` to `warnings` automatically.)
3. Find the target quest bot and the scenario with `fields` and `search`:
   `GET api/ai.php?action=list&resource=quest_bots&search=Guardian&fields=ID,Name,QuestID,ScenarioData`
4. Get the detailed record and the incoming/outgoing relations:
   `GET api/ai.php?action=get&resource=quest_bots&id=5&include_references=1`
5. Read the related scenario file and remember its `sha256` as the future `baseHash`:
   `GET api/ai.php?action=get&resource=scenarios&id=guard_intro.json&include_references=1`
6. Check the coordinates of the spawn or the portal on the world map:
   `GET api/ai.php?action=get&resource=maps&world=1&x=1040&y=784`

   For example, the agent discovers: `guard_intro.json` references a non-existent
   `item_id: 99999`, and the quest lacks the new key item.

### Step 3. Prepare a multi-step batch of changes with symbolic references `ref` / `$alias` (or `tempId`) and `baseHash`

Instead of picking the numbers `2000000001..` by hand, you can specify `"ref": "guard_key"` on
a `create`/`copy` operation and reference it as `"$guard_key"` in `data` or `patch_json` of any
following operations of the batch (including nested JSON objects and scenarios). The server
automatically assigns a deterministic `tempId`, performs the substitution and returns the map
`resolved_refs: { "guard_key": 2000000001 }`. Explicit `tempId`s are still fully supported:

```json
{
  "operations": [
    {
      "resource": "items",
      "action": "create",
      "ref": "guard_key",
      "data": {
        "Name": "Guardian Key",
        "Description": "Opens the citadel gate.",
        "Group": "Quest",
        "Type": "Default",
        "Data": { "Icon": 14 }
      }
    },
    {
      "resource": "scenarios",
      "action": "update",
      "id": "guard_intro.json",
      "baseHash": "4e1243bd22c66e76c2ba9eddc1f91394e57f9f83...",
      "data": {
        "content": {
          "scenario_mode": "default",
          "steps": [
            {
              "id": "start",
              "components": [
                { "type": "message", "delay": 0, "chat": "Take the key and open the gate!" },
                { "type": "item_condition", "item_id": "$guard_key", "required": 1, "remove": false }
              ]
            }
          ]
        }
      }
    }
  ]
}
```

During validation (`validate`), preview (`preview`) and sending (`propose`) the errors contain
self-healing hints (`did_you_mean`, `allowed`, `expected_type`, `default`, `hint`), so that the
agent fixes typos and schemas in one iteration. When the administrator approves the request
(`approve`), the engine automatically creates the record in `tw_items_list`, gets its real
auto-increment `ID` (for example, `142`) and substitutes the temporary ID inside
`guard_intro.json` before writing to disk — within one protected transaction with a rollback of
the file on failure.

### Step 4. Check with `validate`

```http
POST /editor-studio/api/ai.php?action=validate
Content-Type: application/json
Origin: http://127.0.0.1:8080
X-Editor-CSRF: <new_csrf>
```

If `"valid": false` — fix the operations by the exact codes `errors[].index`, `errors[].code`,
`errors[].field`. If `warnings` contains `similar_records_found` — check `similar[]` and make
sure that the objects are not duplicated.

### Step 5. Check the patch on the server (`apply_patch`) and the diff of the batch (`preview`)

First a **read-only** check of every point `patch_json` against the current record/file
(nothing is written, the cooldown is not spent):

```http
POST /editor-studio/api/ai.php?action=apply_patch
Content-Type: application/json
Origin: http://127.0.0.1:8080
X-Editor-CSRF: <new_csrf>

{
  "resource": "scenarios",
  "filename": "guard_intro.json",
  "patch_json": { "steps": [ { "id": "start", "components": [ { "type": "quest_action", "action": "accept", "quest_id": 42 } ] } ] },
  "baseHash": "4e1243bd22c66e76c2ba9eddc1f91394e57f9f83..."
}
```

Response: `before`/`after`, `diff` by JSON paths, `changed_fields`, `noop`, `summary_after` and
the same `errors[]` that `propose` would return (the patch is applied by the server to the
current data — a client-side merge is not needed). If `noop: true` or the patch is invalid —
fix it before sending.

Then a dry-run of the whole batch (`analysis.items[].diff`, affected relations, `warnings`):

```http
POST /editor-studio/api/ai.php?action=preview
Content-Type: application/json
Origin: http://127.0.0.1:8080
X-Editor-CSRF: <new_csrf>
```

Make sure by `analysis.items[].diff` and `warnings` that no extra fields are touched and that
the references are consistent.

### Step 6. Send the request through `propose`

```http
POST /editor-studio/api/ai.php?action=propose
Content-Type: application/json
Origin: http://127.0.0.1:8080
X-Editor-CSRF: <new_csrf>

{
  "message": "Fixed a broken reference in guard_intro.json: created the item Guardian Key.",
  "idempotency_key": "ai-fix-guard-intro-2026-11-27",
  "operations": [ ... ]
}
```

The response contains `request.id` (for example, `cr_7c1d...`) and `request.version: 1`. A
repeat of the same HTTP request with the same `idempotency_key` returns the same request with
`"duplicate": true`.

### Step 7. Track the administrator's answer and revise the draft

1. Check the messages: `GET api/change-requests.php?action=messages&id=cr_7c1d...`.
2. If the administrator asked to correct the text or the parameters (while
   `status === "pending"`), send the updated batch through the same `propose`, passing
   `request_id` and the current `version`:

```json
{
  "request_id": "cr_7c1d...",
  "version": 1,
  "message": "Clarified the item description after the administrator's remark.",
  "operations": [ ... ]
}
```

If the request was already changed while the batch was being prepared, the server returns `409`
(`code: "version_conflict"`, `version: 2`); if the request was already approved/rejected —
`409` (`code: "request_not_pending"`). After a repeated `propose` (`revised: true`,
`version: 2`) the request is ready for the final approval by the administrator in
`change-requests.html`.

---

## 8. Safe data improvement (`patch_json`, `copy`, `expected_before`, `confirm_dangerous`, `history`)

- **Partial JSON update without data loss (`patch_json`)**: with `type: "update"` (or
  `action: "update"`) pass `patch_json: {"Data": {"bonus": {"strength": 8}}}` for database
  tables or `patch_json: {"scenario_mode": "universal"}` for `scenarios` — the server applies
  an RFC 7396 JSON Merge Patch on top of the current record in the database/on disk, keeping all
  untouched fields, steps and triggers.
- **Copying existing objects (`type: "copy"`)**: specify `source_id` (for the database) or
  `source_filename` + the new `filename` (for scenarios), and optionally `data` / `patch_json`
  for point differences — the server clones the record into a new `create` operation.
- **Optimistic check of database records (`expected_before`)**: pass
  `expected_before: {"Name": "Old Sword"}` on `update`/`delete` — if the record was already
  changed in the database, the operation is rejected with `409 version_conflict`.
- **Protection from dangerous changes (`confirm_dangerous`)**: deletion (`delete`), clearing
  non-empty JSON fields, deleting non-empty scenario sections, changing critical resources
  (`worlds`, `dungeons`, `vouchers`) and batches of > 10 operations are marked with the flag
  `requires_confirmation: true` and the list `dangerous_actions`. To send such a request in
  `propose`, `"confirm_dangerous": true` must be passed explicitly (otherwise
  `400 confirmation_required` is returned).
- **Action log (`GET api/ai.php?action=history`)**: returns the history of requests and the
  audit log of the current actor without revealing system paths and the administrator's IP
  addresses.

### Eidolon items

Choose `Group=Equipment` and `Type=Equip eidolon`. Search `bots_info` by name,
verify the skin in `JsonTeeInfo`, then use that record's numeric ID in the item.
An example of the Data field follows.

```json
{"eidolon":{"bot_id":2,"story":"A companion from the ocean."}}
```

The story is optional plain text up to 600 Unicode characters. Keep unrelated
Data fields when editing. The bot supplies the name and appearance. Item IDs
do not select bots. Validate dependencies before applying the change request.

For crafts, `tuning_content` reports base cost per output unit, including
materials at InitialPrice and the batch fee. Personal discounts and bonus
outputs are excluded. A null estimate with missing_price_ids needs review.
The difference from the output's InitialPrice is not realized profit.

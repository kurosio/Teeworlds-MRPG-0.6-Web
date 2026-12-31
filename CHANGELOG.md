# Changelog

## Unreleased

- The scenario list stopped paying for the whole library on every request. `api/scenario-files.php`
  used to read every file, hash it and `json_decode` it — up to 8 MiB per scenario — just to fill
  the size and summary columns of the list. It now keeps a metadata index in
  `var/cache/scenario-index.json`: one entry per file, keyed by the signature
  `mtime:size:inode`, holding the byte size, SHA-256, JSON validity and the search summary. A list
  request therefore does one `stat` per file and decodes only the files that really changed; in the
  PHP-WASM harness a warm list of 60 scenarios (2.9 MB) takes ~10 ms instead of ~236 ms, and the
  index that buys it is ~21 KB. The index is a cache, never a source of truth: if `var/` cannot be
  created or written the listing silently falls back to the old path, a corrupt index is rebuilt,
  a batch of file operations drops the affected entries, and a deleted scenario leaves the index on
  the next list. `tests/php-harness.mjs` pins the behaviour — a second list decodes nothing, a
  modified file is decoded alone, a deleted file is pruned, and a *new* PHP process serves the list
  from the index instead of the files.
- Scenario authoring is no longer rationed. The volume limits that a rich scenario could hit are
  now one corridor in one place (`CR_MAX_OPERATIONS_*` in `api/db-core.php`): 5000 operations per
  Change Request for an administrator (was 1000), 5000 as the ceiling for guest/AI limits and
  1000 by default (was 500/100), the same 5000 for dependency operations attached to a draft
  analysis (was 100) and for applying a sync profile (was 1000). The scenario file cap went from
  1 MiB to 8 MiB (`SCENARIO_MAX_BYTES`), and the API response budget from 2 MiB to 8 MiB
  (`AI_MAX_RESPONSE_MAX_BYTES`) so an agent can read back what it just wrote — otherwise writing
  a large scenario would have produced a file that no read call can return. The settings fields
  in `change-requests.html` and `guests-editor.html` accept the new ceiling, the OpenAPI document
  and the MCP schema name the same numbers, and the AI authoring playbook now states the real
  limits and forbids splitting a design into fragments or dropping content to fit a quota.
  `tests/content-limits.test.cjs` pins the corridor: it fails if the request ceiling drops below
  5000, if a limit reappears as a literal `500`/`1000` next to operations, if the response budget
  becomes smaller than the scenario file, or if the playbook drifts back to the old numbers.
- The documentation was checked for dead references and cleaned where they were real:
  `MAP_THEMES.md` pointed at a test file that had been split into `map-themes-model` and
  `map-themes-page`, `AI_API.md` listed `api/api.php` among the files with mutating methods (no
  such file), the map picker notice and its header comment still named `api/map-file.php` and
  `api/map-asset.php` (both are `api/map.php?action=file|asset` today), `STRUCTURE.md` used a
  non-existent `EditorCore/utils.js` path and a bare `api.php` for scenario files, and the
  scenario-size sentence now states the real 8 MiB cap. References to the game repository's own
  docs and to install-time configs were verified and left alone. To keep the other 500+ references
  honest, `npm run check:docs` (`tools/check-docs.mjs`) resolves every path in backticks and every
  markdown link across the 20 documents that are not the changelog, and
  `tests/docs-links.test.cjs` runs it inside `npm test` — 472 links, 0 dead.

- The editors were audited for defects and three classes of real crashes were fixed. Opening a
  `<dialog>` could kill the handler that was opening it: a second `showModal()` on an open dialog
  throws `InvalidStateError` (double click on "New board" or on a timeline button was enough) and
  a browser without the dialog API (`Safari < 15.4`, embedded webviews) throws `TypeError`
  instead of showing anything. All 13 opens and 10 closes, in nine modules and in
  `quest-boards-editor.html`, now go through `EditorCore.utils.openDialog()` /
  `closeDialog()`: they are idempotent, fall back to the `open` attribute (and dispatch `close`)
  where `showModal`/`close` are missing, and never throw. A 2d context that the browser refuses
  to hand out (`getContext('2d') === null`) no longer takes the whole render pass with it — the
  blueprint minimap and the cutscene camera trajectory return early instead of throwing.
  `structuredClone` was called directly in `map-themes-editor.html`, `quests-editor.html` and
  `vouchers-editor.html` (10 call sites) although `EditorCore.utils.cloneData` exists precisely
  for environments without it: the page died with `ReferenceError` in the middle of an action.
  Four items from the audit were checked and left alone because they are already safe: the
  `localStorage` reads in `db-sync.js`/`ui-manager.js` sit inside `try`, and both `new Date(...)`
  parses in `field-renderer.js`/`ui.js` are followed by a `Number.isFinite` check; the single
  `<button>` without `type` inside a form is the intended submit button of `map-themes-editor`.
  Verification: `tests/editor-robustness.test.cjs` (11 cases) covers the helpers, the static
  ban on direct `showModal`/`close`/`structuredClone`/unguarded `getContext`, and boots the
  scenario page with the dialog API deleted and canvas contexts returning `null`; every case was
  run against the pre-fix code first and does fail there. `npm run audit:editors` is the audit
  itself, repeatable: all 25 pages boot on the real `page-loader`, every button is clicked twice
  (that double click is what found the last page), fields and forms are exercised, and the
  report covers uncaught errors, dangling `aria-*`/`label[for]` references and duplicate ids —
  25 pages, 0 findings now, `InvalidStateError` on `scenario-editor` and `quest-boards-editor`
  before the fix.
- Every `<dialog>` now has an accessible name: three static ones (`#board-dialog`, `#picker`,
  the cutscene settings window) point at their visible heading with `aria-labelledby`, the
  cutscene timeline got an `id` on its `<h2>`, and the two dialogs built in code — the map
  preview and the balance check result — set `aria-label` when their title is filled
  (`«Результат проверки»` is translated). Before, a screen reader announced all six as an
  unnamed "dialog". Both the audit tool and `tests/editor-robustness.test.cjs` fail on a
  `<dialog>` without `aria-label`, a resolvable `aria-labelledby` or `title`.

- The editor got a calmer, softer look and a measurable contrast floor, both themes included.
  Design tokens were rebalanced in `editor-core/theme/editor-theme.css`: the dark theme no
  longer sits on near-black (`--editor-bg #0a0a0c → #0c0e12`, body text `#eceef2 → #e4e8ef`,
  `--editor-surface*`, borders and tinted shadows follow) and the light theme is paper instead
  of `#ffffff` (`#f4f6fa` / `#fcfdff` / `#eef1f7`). Light-theme status colors were unusable as
  text: accent 3.1:1, warning 3.4:1, success 3.8:1, danger 4.1:1, secondary 4.4:1 on a panel —
  now 4.7–5.6:1 (`#0d7566`, `#8f5a12`, `#157a52`, `#b8374a`, `#6d4fc4`), and the `amber`/`teal`
  accent presets were darkened for the same reason.
  New tokens close the holes that made components look broken in one theme: `--editor-muted`
  (was referenced with a `#94a3b8` fallback but never declared, so the light theme rendered
  slate), `--editor-text-placeholder` (placeholders were `muted` at 85% opacity ≈ 4.4:1),
  `--editor-on-accent` / `--editor-on-danger` (the primary button was white on a pastel accent
  with a text shadow — 2.1:1), `--editor-primary-hover` / `--editor-danger-hover`,
  `--editor-row-stripe`, `--editor-ease` / `--editor-dur-fast` / `--editor-dur`.
  Painting fixes: the sync panel, schema results and validation hints stopped hardcoding pastel
  hexes (1.9–2.9:1 on white in the light theme), pull/push badges use the accent tokens, tables
  got a 2% zebra, tabular numerals and a hairline under the sticky header, all 125 transition
  durations now come from the motion tokens, and `prefers-reduced-motion` still overrides them.
  Verification is a command, not an opinion: `npm run audit:design` prints the measured WCAG
  ratio of every text token on every surface plus all accent presets, `tools/check.mjs`
  (section 4.3) fails the build when a color token exists in one theme only, when a text token
  drops below AA or when `var(--editor-*)` points at nothing, `npm run test:design` covers the
  same contract (12 cases), and `tools/design-preview.html` is a live gallery with theme and
  accent switches. Full suite: 1084 tests, 0 failures, 120 skipped (environment-only).

- Map analysis was split into single-purpose modules and its placement model now mirrors what the
  client really draws — both verified against the eight shipped MRPG maps (`main`, `Forest`,
  `tutorial`, `sea`, `resonance`, `Trial-Echoing-Lotus`, `True or False`, `dm1-mmorpg`).
  Structure: `api/map-analysis.php` (3328 lines) became the orchestrator over
  `map-tiles.php` (tile/tileset vocabulary), `map-visual.php` (visual layer scan → masks),
  `map-geometry.php` (floors/roofs/profile/bbox metrics), `map-structures.php` (kind
  recognition) and `map-world-objects.php` (the only DB part); the analysis output is
  byte-identical to before the split on all eight maps.
  Accuracy, measured on those maps: the FRONT tile layer is only treated as cover when it has a
  tileset — every shipped map keeps it as `image = -1`, i.e. collision-only and never drawn, so
  432 phantom decor cells on `main.map` and the whole "hidden" set on `Forest.map`/`resonance.map`
  were false positives; foreground doodad layers (grass/leaves) are now `sparse` decoration that
  never hides the body, while architecture/interior/water art still does. Usable floor went from
  854 → 2272 cells on `Forest.map` and from 552 → 1240 on `resonance.map`; `main.map` keeps 196
  genuinely covered cells (freeze/city art). Candidates are now strict (never in a wall, floating
  or under any front/foreground art, feet included) and a point inside a building searches that
  building first (`placement.search.scope = structure`), with `image -1` front layers reported as
  `placement_layer.front_layer_rendered = false`, a new `placement_sparse_decor` info issue,
  `visual_visibility = blocked` for unusable cells and cache version 5. New tests:
  `npm run test:placement` covers both front-layer cases on synthetic DDNet maps, and
  `MRPG_MAP_DIR=<dir> npm run test:maps` audits real maps (0 candidates in walls/covered, every
  structure with free floor gets spots).

- Map analysis learned to see what the game draws: placement is no longer decided by
  collision alone. New shared model `api/map-placement.php` builds per-cell decor bits
  (FRONT tile layer, foreground and background visual tile layers), evaluates a tile for
  an entity footprint (1x2 for characters, 1x1 for point records) and ranks clean
  alternatives. Because the FRONT layer is painted over characters, a spot that is free
  for the physics engine can still hide an NPC inside crates/behind a counter — exactly
  the placement the AI used to propose.
  `analyze_map&x&y` now returns `point_check.placement` (verdict
  `ideal|good|risky|poor|hidden|invalid`, score, bilingual issues, coverage, clearance)
  with ranked `placement.candidates`, `visual_visibility`, `safe_for_placement` that
  includes visibility (`collision_safe` keeps the old meaning), a nearest spot that is
  standable *and* clear, and a `placement_layer` coverage summary for the whole map;
  new parameters `kind`, `candidate_radius`, `candidate_limit`. `placement_check`,
  `check_points` and `validate_operations` share the same model: they report
  `visibility`, `geometry.visual`, warn with `placement_covered_by_front_layer` when the body
  is covered (decor on the feet cell alone is `placement_front_decor_at_feet`, `info`) and
  return `alternatives` that are never under front-layer decor. Cache version of the
  static map bundle bumped to 4 (the decor layer is part of it).

- Game compatibility audit against Teeworlds-MRPG-0.6 (server): editor DB
  columns all exist in the game DDL, the scenario guide catalog matches the
  server component registry exactly (41 types), `use_scenario` fields match
  the server parser, and all shipped maps are datafile v4 as the editor
  expects. One real incompatibility fixed: `mob_control`/`on_spawn`
  `invulnerable` is a JSON boolean in the server (`get<bool>()`), but the
  guide, MCP/server instructions and schema texts taught the string form
  `"true"/"false"` (valid only for `mob_attack`) — scenarios written from
  those texts fail to load in the game. Texts corrected to booleans and the
  scenario validator now rejects non-boolean `mob_control.invulnerable`
  with a precise field error (the `on_spawn` check already existed).


- Stability/performance pass: the guest-users list (`store_guest_users_all`,
  pulled by every `load_cfg(true)`) is now memoized per request and
  invalidated by each writer (insert/update/delete), joining the existing
  settings-load cache — repeated config loads within a request no longer
  rescan the guest table. The built-in PHP server (`router.php`) now sends
  the same static cache policy as Apache (vendor assets 30 days;
  editor-core/localization JS/CSS one hour with must-revalidate) instead of
  no caching at all.


- The built-in AI chat is now an agent: it searches the base, opens entities
  with relations, reads the scenario guide, analyzes scenario files,
  validates operations and creates Change Requests (scenarios, content,
  balance) with deep links rendered as action cards in the panel. The
  provider key is managed on **Settings → AI assistant** (write-only, stored
  server-side; env vars remain a fallback), with a "test connection and
  relearn the base" probe button and a one-click bind of the service guest
  `AI assistant` (scoped AI token kept server-side) whose identity the
  assistant uses to submit requests for admin review. Provider type
  (OpenAI-compatible or native Anthropic/Claude, auto-detected by base URL)
  is selectable in the same settings card, so a Claude API key works
  directly in the chat with full tool use. The settings card opens with a
  provider dropdown (OpenAI, Claude, Gemini, OpenRouter, Groq, DeepSeek,
  Mistral, xAI, Together, Fireworks, local Ollama/LM Studio, Custom) that
  fills base URL, model hint and protocol type before the key field; local
  presets need no key. Connecting a key (and every "relearn the base" probe)
  rebuilds the editor knowledge snapshot — rules in the system prompt plus a
  sha256 manifest of whitelisted editor sources (guide, schemas, registry,
  docs) injected into each chat and served in full via the new
  `editor_source` tool; repeated probes detect and report changed sources,
  so editor updates refresh the assistant's memory. Agent-loop stability
  follow-up: `open_entity` resolves "open the X item" requests in one step,
  identical tool calls are cached per request, the final loop round is forced
  tool-free with a deterministic fallback built from collected links/findings,
  the snapshot now carries a heading digest injected into the prompt, and the
  probe button runs a real priming completion whose summary is stored and
  shown in Settings ("Model learned the base"). Settings save fix: the typed
  API key is now cleared only after a successful save (previously it was
  wiped even when the server rejected the request), typed Base URL/model are
  never blanked by an empty response field, busy states always reset, public
  settings echo the effective Base URL with a last-4 key hint and saved-at
  stamp, and the card gained a working Clear key button. Professionalism and
  visualization follow-up: all model-facing instructions (system prompt with
  an explicit safety/workflow model, tool descriptions, priming prompt,
  tool-result errors) are rewritten as professional English; the transport
  caches the Anthropic system prompt, retries once on transient provider
  failures, and tolerates empty provider tool-call IDs; the assistant's
  answers are more visual — Markdown headings/lists/tables render styled in
  the panel, and every created Change Request shows diff cards describing
  what changed where, with field values before → after. Settings-reset
  follow-up: the shared whole-config save (`store_settings_save`) deleted
  every settings key absent from its snapshot and overwrote keys from stale
  snapshots, which could wipe the AI chat settings row; `ai_chat` is now
  owned exclusively by the chat library (excluded from both upserts and
  leftover deletion), settings writes substitute invalid UTF-8 instead of
  corrupting the row, the AI save verifies and repairs the persisted
  snapshot, and the card protects user-edited fields from load/probe
  responses and refuses success unless the response confirms the stored key.
  Connection/probe audit follow-up: provider replies in content-part array
  shape are now parsed (previously read as empty, failing priming), a
  `temperature` rejection from reasoning models is retried once without the
  parameter, a pasted `/chat/completions` or `/messages` suffix is stripped
  from saved Base URLs, the probe verifies the configured model exists in
  the provider list and retries the priming completion once, and the exact
  priming failure reason (`priming_detail`) is stored and shown in Settings
  instead of a generic message. Encoding follow-up: building the provider
  request failed outright ("Не удалось собрать запрос к провайдеру") whenever
  the payload contained invalid UTF-8 (legacy non-UTF-8 bytes in game-DB
  strings, provider lone surrogates) or non-finite numbers (INF/NAN), because
  `json_encode` returns false for the whole payload; request bodies are now
  encoded with invalid-UTF-8 substitution everywhere along the chat path
  (tool results and tool-call arguments included) with a sanitized retry,
  and a terminal failure reports the exact JSON error. Capability parity
  follow-up: internal chat search/open passed `guestPages=null`, which for
  the bound AI guest resolved to the absent session guest's empty page list
  and denied every database resource ("Big Pig" not found while the record
  existed) — both tools now pass the identity's guest pages. The chat also
  gains external-API parity tools `list_records` (filter browsing of live
  templates) and `analyze_map` (world structure/entity analysis), and the
  system prompt now mandates executing creations to a submitted Change
  Request in the same turn: clone the closest live template reusing its
  world/bot IDs and coordinates as grounded facts, iterate
  validate → fix → submit, and ask questions only when no template exists —
  instead of ending with a prose draft and coordinate requests. Parity
  follow-up from the next transcript ("Oink Omen" summon): the first
  creation turn exhausted the 8-round tool budget on research and stopped
  at a prose draft, and the retry died on `invalid_temp_id` because the
  chat executor skipped the external path's operation extraction
  (auto-assigned tempId for create/copy, `action`→`type`). Chat
  validate/create now run the same normalization plus a chat-specific
  hoisting pass (tempId/ref misplaced into `data` are lifted to operation
  level; a string tempId becomes a symbolic ref), the loop budget rises to
  14 rounds / 40 calls with prompt-level research discipline (batch calls,
  at most 3 research calls before the first validation), tool results keep
  a 20 000-character window with a visible truncation marker, the prompt
  teaches copy-operation cloning instead of retyping truncated records,
  and the bound service guest always carries the full editor page set —
  the same rights as a full-access external API token. Quality pass:
  malformed tool-call arguments (typically a large operations payload cut
  by the provider's output limit) were silently decoded as empty
  arguments and executed, producing confusing downstream errors — they
  are now reported to the model with the exact JSON error and a
  resend/split instruction without executing the call; transient provider
  failures retry twice with growing backoff (400 ms → 1.2 s);
  validation verdicts show up to 25 errors plus totals instead of a
  flat 10; `open_entity` promotes an exact case-insensitive name match
  over the fuzzy ranking so "Big Pig" opens Big Pig, not Big Pig Tail.
  Autonomy follow-up: the assistant could end a creation turn by asking
  the user to allow another `validate_operations` call — behaviour the
  external API never shows, since its client simply drives the task to a
  submitted Change Request. The loop now detects permission-asking
  endings (RU/EN phrasing) and bounces them back (bounded to two nudges)
  with an execute-now instruction, and the prompt carries an explicit
  autonomy mandate reserving questions for dangerous-operation consent
  and template-less creative decisions only. Defaults follow-up: a
  validated summon item still could not be submitted — the CR resource
  gate (`cr_assert_guest_resources`) evaluated the browser session's
  guest pages (empty for an admin session) instead of the bound service
  guest, refusing with "Раздел «Предметы» не включён…". The gate now
  accepts explicit identity pages/token-actor overrides and the chat
  passes its bound identity; the guest row self-repairs to the full page
  set on identity load, the bound token is issued with all scopes
  (read/create/update/delete) by default, and bound chat runs on maximal
  default limits — everything possible is on for the internal API unless
  an administrator deliberately restricts the service guest. Authoring
  follow-up: the assistant was taught to clone templates (copy operation)
  and transplant their coordinates; it now authors original content —
  templates and the guide teach formats/component fields/rules, the
  submitted item/scenario is a fresh composition with its own name, steps
  and values, and every position is derived from `analyze_map` of the
  target world (overview, then regional `x`/`y`/`radius_tiles` focus;
  pixel = tile*32+16, doors flank the arena, spawns land on structure
  tiles). `analyze_map` gains the external API's regional parameters,
  and copy operations are reserved for explicitly requested exact
  duplicates. Convergence follow-up from the "Thunder Keg" transcript:
  the turn burned its whole budget on template research and ended with
  "next message I'll close the gap", while `create` for items kept
  failing with a masked `invalid_data` — the validator replaced precise
  `CrInputError` field messages with a generic internal-error text, so
  the model could not see which field was rejected. The validator now
  surfaces those field messages (unknown field/encoding/size/reference
  type), JSON encoding on the shared write paths tolerates invalid
  UTF-8, the loop injects budget checkpoints at the midpoint and near
  the end (stop researching, validate → fix → submit), endings deferring
  work to the next message are bounced back like permission asks, and
  the budget rises to 16 rounds / 50 calls. The chat was then split into its own independent
  connection files (`api/ai-chat.php` endpoint + `api/ai-chat-lib.php`),
  fully separated from the external AI API (`api/ai.php`/`api/mcp.php`)
  so neither contour can break the other; a guard test enforces the split.
  The external
  REST/MCP AI API is unchanged.
- Built-in AI chat on every editor page: a collapsible assistant panel
  (`editor-core/shell/ai-chat.js`, bottom-right launcher, `Ctrl+/` toggles,
  unread badge, per-editor suggestion chips, persisted history) talking
  through the AI API — new `action=chat_status` / `action=chat` in `ai.php`
  proxy the conversation to an OpenAI-compatible provider configured only by
  server environment variables (`EDITOR_STUDIO_LLM_API_KEY`,
  `EDITOR_STUDIO_LLM_BASE_URL`, `EDITOR_STUDIO_LLM_MODEL`); without a key the
  panel shows a setup hint. The chat never writes data — edits still go
  through Change Requests; it answers with the current page as context and
  renders model output safely (escaped markup, http(s) links only).
- AI scenario contract refreshed to guide 1.5: new `cutscenes` guide section
  (camera tracks with strictly increasing key times, `at`/`execution_time_s`
  timing, manifest sounds, cinematic level balancing, skippable editor groups,
  group-vote choice), three new design recipes (`camera_tour`,
  `skippable_cutscene`, `group_vote`), four new pitfalls, and two new
  `analyze_scenario` design hints (`camera_keys_order`,
  `cinematic_unbalanced`). The example library grows to 32 scenarios:
  `example_32_court_verdict_cutscene.json` demonstrates the modern cutscene
  toolkit end-to-end (cinematic + fire-disabled opening, point and actor
  camera tracks, a global sound, a skippable group, a vote with a tie route),
  `example_06` is modernized the same way, and every example is stored in the
  canonical editor format. A new guard test fails if any registered component
  type loses its example, so all 41 types stay demonstrated.
- Camera track editor (map dialog) is now a full keyframe editor: keys can be
  dragged directly on the map, clicking the drawn path inserts a key on that
  segment (time by position along the segment, easing inherited), a timeline
  strip under the map retimes keys by dragging (clamped to stay strictly
  increasing) or with arrow keys, and the selected key has numeric time/X/Y
  and easing controls. New actions: play/pause animated preview along the
  eased path (the path is now drawn sampled through the actual easing, with
  key numbers and the follow-actor anchor marker), add a key at the preview
  point, duplicate, delete and reverse the whole track (segment easings are
  mirrored). Edits happen on a working copy, so Cancel now truly discards.
  Pure helpers (`cameraInsertKey`, `cameraClampTime`, `cameraAddAtTime`,
  `cameraDuplicateKey`, `cameraReversed`, `cameraSortKeys`) are exported from
  `EditorCore.ScenarioCutscenes` and unit-tested; saving a camera component
  from the modal form sorts its keys by time, and the cutscene timeline
  draws key ticks inside camera segments.
- Scenario editor modularized: the ~6900-line inline `<script type="module">` of
  `scenario-editor.html` (244 methods of one `ScenarioEditor` class) moved verbatim
  into the `scenario/` zone — `scenario-editor-core.js` (class shell: binding,
  state, history/undo, keyboard), nine feature modules attaching their methods to
  `ScenarioEditor.prototype` (variables, triggers, lifecycle, render, navigator,
  modal, persistence, links, viewstate) and `scenario-app.js` (bootstrap), loaded
  in that order from the now markup-only page (~470 lines). Behaviour is unchanged
  (the full suite boots the real editor); `tests/scenario-editor-modules.test.cjs`
  guards the split (load order, no duplicate methods, no inline script, size
  limits), and `tests/helpers/core-file.cjs` gained `scenarioEditorSource()` /
  `scenarioEditorClassSource()` for tests that used to slice the class out of the
  page. `tools/i18n-audit.mjs` also migrated off the removed jsdom
  `ResourceLoader` API to `requestInterceptor` (broken since the jsdom 31 upgrade).
- Editor Studio audit hardening: jsdom upgraded 26 → 31 (the `ResourceLoader`
  API is gone; `tests/helpers/page-boot.cjs` now serves local files through
  `requestInterceptor`) and `npm audit` is clean (0 vulnerabilities — the high
  parse5 advisory is gone). Two new environment-independent guards:
  `tests/pages-smoke.test.cjs` boots all 25 pages on the real loader scripts
  and fails on any init error, and `tests/php-syntax.test.cjs` parses every
  PHP file with `php-parser` so a syntax error is caught even where PHP CLI
  is absent (previously 113 php-wasm tests silently skipped there).
- AI scenario contract: `ai-schema.php` and `ai-scenario-guide.php` now
  document every registered component — `camera`, `sound` and `cinematic`
  blocks (there was none), `choice` voting (`mode`, `tie_break`),
  `message.actor_tag`, `dungeon_complete.successful`, the universal
  `execution_time_s`/`at`/`pass_step_id` in the shared text, a `cutscene_groups`
  section (skippable/invoke/awards) and `delay_s` in definitions. The new
  node-only suite `tests/ai-schema-parity.test.cjs` proves the registry, the
  guide, `scenario_known_component_types()` and the schema stay in sync
  without needing PHP CLI, and `tests/helpers/page-boot.cjs` now fails fast
  with a named missing marker instead of timing out when the scenario page
  structure changes. `npm audit fix` cleared the moderate
  `postcss-selector-parser` advisory; the high `parse5` one (via dev-only
  jsdom) needs a breaking jsdom upgrade and remains open.
- Editor Studio structure: `editor-core/` modules are now grouped into
  responsibility zones (`foundation/`, `forms/`, `data/`, `maps/`, `scenario/`,
  `tuning/`, `shell/`, `theme/`; `page-loader.js` stays at the root as the
  composition root), the scenario page styles moved from the inline `<style>`
  block to `editor-core/scenario/scenario-editor.css`, and
  `tools/check.mjs` now fails on a core module that no page or loader
  includes. Tests resolve core files by name through
  `tests/helpers/core-file.cjs`, so they do not depend on the zone a module
  lives in.
- Editor Studio fixes: all cutscene/scenario UI strings are English-source
  again (108 strings moved to the RU dictionary, so `tools/check.mjs` and the
  i18n suite pass), cutscene previews load through `EditorCore.Http` instead
  of raw `fetch`, `ai-schema.php` documents `execution_time_s`/`at` for
  `spawn_mobs` and `mob_condition`, and opening a component modal without
  edits no longer injects `at: 0`/`execution_time_s: 0`, so an untouched
  scenario round-trips with an identical sha256.
- Scenarios (performance/refactor): link analysis is now a single-pass index in
  the new pure module `editor-core/scenario/scenario-links.js` (`EditorCore.ScenarioLinks`
  — inbound/outgoing/dangling/cross-event/problems per step), rebuilt with the
  editor indexes on every render. Step cards, component flags, collapsed
  previews, navigator counts, the overview warning and the list arrows read the
  index instead of each re-scanning all steps/components (previously O(n²) per
  render: one full scan per step for its inbound badge alone); delete/reset/
  prune flows build a fresh index so they never act on stale data. Schema link
  field lists are cached per component type. In the graph, edge topology is
  cached per data version (invalidated on render/applyLink/clearLink) instead
  of being recomputed on every connect-drag frame, and auto-layout depth
  computation is O(steps+edges) via an incoming-adjacency map instead of
  scanning all edges per node. `renderNavigator` reuses the view state already
  computed by `renderAll`.
- Scenarios (component form layout): the component-edit fields moved from a
  flex-wrap packing (ragged rows, empty row tails, misaligned labels) to a
  strict adaptive grid — two equal columns on wide screens, one column under
  720px; list/tag/textarea fields span the whole row, number/toggle fields
  keep their column without stretching the control to half the modal, and
  label/help spacing inside each field card is unified so neighbouring labels
  sit on one line. The "Try values" row stops squeezing its labels on phones.
- Scenarios (list view work polish): a full re-render no longer jumps the page —
  `renderAll` captures and synchronously restores the page and navigator scroll
  positions (scrolling to a freshly added/duplicated step still wins); the
  navigator marks the step currently in view (scrollspy) and keeps its row
  visible; "Collapse all" / "Expand all" navigator buttons fold/unfold every
  step at once; the overview stat cards gained tinted icon chips (the context
  card swaps to a warning icon with its amber state); group headings stick
  under the top chrome while their steps scroll by.
- Scenarios (graph view): fixed entering graph mode becoming impossible after
  leaving a fullscreen graph back to the step list — the `bp-fullscreen` body
  class (which hides the header with the List/Graph tabs) leaked into the list;
  every exit from the graph (tab, toolbar button, re-entry) now clears it, and a
  stale view-mode state re-activates the canvas instead of leaving it dead.
  Visual refresh: deeper backdrop with a top glow and bluer grid, gradient node
  cards with stronger hover/selection depth, pin halos on the hovered row,
  node actions kept visible on touch screens (no hover), distinct Fit vs
  Fullscreen icons, and clicking the zoom percentage resets it to 100%.
- Scenarios: collapsed steps now show a one-line preview in the header (player
  message, component names, outgoing link targets); component rows flag links to
  missing steps (red) and to other events (amber) with a named pill, mirroring the
  graph; the navigator marks steps with dead links and labels empty steps; group
  headings show a step-count pill; the header overview context card turns amber with
  a broken-link count and click/Enter focuses the first offender, and the
  "Add a new step" button carries the step count.
- Scenarios: deleting a step (or a group with its steps) now resets every link that
  targeted it back to the initial empty value — the default transition
  (*Continue chain* / *Keep waiting*) — instead of leaving a `⚠ missing` target that
  blocked saving. The step header shows an inbound-link count, the delete dialogs name
  the links that will be reset, a loaded file with dangling links is healed the same
  way (with a warning and an unsaved-changes mark), and the component form marks dead
  targets in red with an explanation, a per-card "Empty: …" hint and a one-click
  **Reset** button. The outcome cards in the component window were restyled (icon
  chips, equal cards that stack on narrow screens) and their duplicated component-name
  heading replaced by an *Outcomes* label.

- Scenarios: a component name now says where the component lives, and the palette of every mode
  is the same split the server enforces: no prefix — every scenario type and both forms, `group_`
  — a group only, `dungeon_` — a dungeon only. `universal_door_control` and `dungeon_door_control`
  are one `door_control`, `world_complete` is `scenario_complete`, `set_group_*` is `group_set_*`,
  and the item, pick-up and marker objectives lost their `universal_` prefix.
- Scenarios: the legacy names (`universal_door_control`, `dungeon_door_control`,
  `universal_condition_item`, `universal_pick_item_task`, `universal_shootmarkers`,
  `world_complete`, `set_group_flags`, `set_group_lives`, `world_group_lives`, `set_group_spawn`,
  `quest_condition`) are aliases of the component that replaced them, in the server
  (`ComponentRegistry::Aliases()`), in the editor and in the PHP side, so an old file keeps its
  steps. `dungeon_complete` stays a preset and keeps its `successful` flag; the quest gate is the
  `dynamic_condition` preset to `quest_state` with `step -1` and no progress reminder.
- Scenarios: a file saved with an older editor name (`check_has_item`, `accept_quest`,
  `reset_quest`, `check_quest_accepted`, `check_quest_finished`, `check_quest_step_finished`,
  `universal_teleport`, `universal_use_chat`, `dungeon_use_chat_code`) is converted when it is
  opened: the editor renames the component,
  moves `chat` to `code` and `condition` to `quest_state`, reports how many components it
  changed and marks the scenario as unsaved. The PHP validation names the replacement in its
  `legacy_component_type` warning, the AI schema returns the same map in `component_aliases`,
  and the bundled scenarios use the current names.
- Scenarios: every component form shows **Run time (ticks)** (`execution_time`), which the
  server reads for each component, the modal no longer injects that field for three types only,
  and the unused `actionSchemas` table is gone — the components are the only catalogue.
- Scenarios: `door_control` is described as what the server runs — a door that stops the
  players of its own scenario and the mobs it spawned, while everybody else walks through and
  does not see it — instead of a personal door with no effect in practice, and
  `SCENARIO_LOGIC.md` gains the rules that follow from it: two players on one map never share a
  door (single-player scenarios stay independent), the same wall may hold the doors of both, and a
  mob cannot leave the arena through a closed door.
- Editor Studio UI/UX pass: the menu is now grouped by the user's task
  (*Game content*, *Characters and creatures*, *Quests and progression*,
  *World and maps*, *Administration*) while every editor key, permission and
  deep link stays the same. Scenarios moved next to quests instead of living in
  a separate technical group.
- Every CRUD editor shows the same save-state chip (Saved / Unsaved changes /
  Saving… / Saved just now / Save failed with Retry / Draft — awaiting review)
  with text, icon and an `aria-live` announcement instead of colour alone.
  Tab titles in the shell get an unsaved-changes dot fed by the editor frames.
- The Ctrl+K palette renders grouped results (open tabs, editor groups,
  actions), shows shortcuts on the right and matches Russian translations of
  titles and hints, so `предметы` finds *Items*.
- Typography tokens were raised to a 14 px body scale; small labels no longer
  drop below 11.5 px. The map optimizer now prints the saved size **and** the
  saved percentage as the highlighted result.
- Quests: every step has **Move up / Move down** buttons next to the drag handle (same move
  logic, disabled at the edges, focus follows the step), and icon-only step actions carry
  `aria-label`s. Drag-and-drop is unchanged.
- CRUD forms: Worlds, Aethers, Dungeons and Collecting nodes now use the shared section
  metadata, so their forms are grouped (*Basic information* → gameplay → relations → advanced)
  instead of one long grid. Worlds and Items lists show the record type.
- Map themes: **Apply** shows a short summary (world, theme, textures/rules, exclusions,
  baseline and a replaced-theme warning) before writing the map, and an edited preset is marked
  **Modified — not saved** until it is saved.
- Accessibility: new `editor-core/foundation/a11y.js` turns `title` on icon-only controls into
  `aria-label`, hides decorative icons from screen readers and does the same for dynamically
  rendered lists, cards and dialogs.
- Warehouse, Vouchers and Mobs join the shared form sections (*Basic information*, *Placement*,
  *Gameplay parameters*, *Rewards*), so their forms read like the other CRUD editors.
- Map themes: the preview can switch between **Base map** and **Preview result** without a new
  request or a second renderer, so the visual difference is one click away.
- Editor Studio structural clean-up: data copies and page settings now go through the shared
  `utils.cloneData()` and the new `utils.storage` (`Page.storage`) instead of the copied
  `JSON.parse(JSON.stringify(...))` blocks and hand-written `try { localStorage } catch {}`
  in Crafts, Quests, Warehouse, Vouchers, Scenarios, Map themes, Settings, Change requests and
  the Studio shell — private mode and a quota overflow are handled once. The scenario graph has
  one pointer-drag measurement (`dragOrigin` / `selectionStart`) instead of the same offset and
  "moved" boilerplate in six handlers. Removed dead code: an unused `templateApi` helper and
  the CSS of the deleted map-template admin form (12 rules). `tools/check.mjs` now fails on a
  new page-level JSON copy, a direct `localStorage` call in a page, and a second HTML-escaping
  implementation in a core module. The PHP/JS parity fixtures exist once: `tests/reference-fixtures.mjs`
  is now a re-export of `reference-fixtures.cjs` instead of a second copy of the same data.
- Fixed a distant (high-latency) server being treated as unavailable, and every
  failure now names its real cause. The connect timeout is 30 s instead of
  OpenSSH's 10 s, the session is kept alive (`ServerAliveCountMax=6`,
  `TCPKeepAlive=yes`), and every `TARGET` accepts its own patience —
  `TARGET = cn ssh://root@host /root/mmorpg TIMEOUT=180 RETRIES=7 RETRY_DELAY=45`
  (the parent stays optional, so `TARGET = cn ssh://root@host TIMEOUT=60` works).
  The error of a failed remote call is no longer discarded: the log shows
  `cannot list /root/mmorpg/maps — ssh: connect to host …: Connection timed out`
  or `find: unrecognized: -printf`, plus a plain sentence and a keystroke-sized
  hint. A timeout, a dropped connection or a refused port is queued with a short
  backoff (10 s, 20 s, 40 s … at most 2 min), while an error that needs a human
  (rejected key, missing `findutils`) waits 1 min, 2 min … at most 10 min; the
  reason is stored in the queue and printed by `file-sync status`. A folder that
  was removed from `PATH` leaves the queue instead of being retried forever.
- A pass now says what it compared instead of only "everything is up to date":
  `cn/maps: up to date — 42 file(s) on the master, 42 at /root/mmorpg/maps`, and a
  send names the destination folder. A target folder that stays empty while the
  master has files, and an `EXCLUDE`/`INCLUDE` list that hides every file, are
  warned about instead of looking like a healthy no-op.

- Added `INCLUDE` to `sync.conf`: `PATH` names a folder, `INCLUDE` lines limit it to
  the listed files, so a single file inside a folder (`server_data/wiki_content.txt`,
  `server_data/tutorial_data.json`) can travel without the rest. A pattern with a
  slash matches inside the folder or relative to `ROOT`, otherwise it matches the
  file name; with `INCLUDE`, `EXCLUDE` and `DELETE` apply to the allowed files only,
  so nothing outside the list is ever sent or removed. `INCLUDE` is validated like a
  path (relative, no `..`). `file-sync config` shows the list.

- Cleaned up the `tools.sh file-sync install` output: the installer summary is
  printed unchanged (it no longer lost its "Next steps" items to an output filter),
  the autostart line reports the real interval from `sync.conf`
  (`one pass every 900s`) instead of the literal word `INTERVAL`, the key log says
  whether the key came from or was written to the configuration, and the tool is
  named explicitly (`$FILE_SYNC_BIN`) instead of relying on "a copy in another data
  dir". `install.sh --dry-run` no longer fails with "ROOT is missing" on a fresh
  data dir, and the quick install passes `SYNC_CONFIG`/`TOOLS_DATA_DIR`/
  `TOOLS_CODE_DIR` to the installer so a sudo re-run keeps the same paths.

- Added a quick install for `file-sync` to `tools.sh`: `file-sync install` creates the
  data folder and configuration, installs the unit, enables the autostart and starts
  the service in one command (idempotent, `--no-start` behaviour without systemd), and
  `file-sync status` reports the configuration, the servers and whether the autostart
  is really enabled. Both are also entries 16 and 17 of the interactive menu.
- `file-sync` now says "run this with sudo" instead of a raw `Permission denied` when
  the 0600 configuration belongs to the service user, and `install.sh` keeps `HOME`,
  `KEY_FILE` and the data dir when it re-runs itself with sudo.

- Fixed a broken `update` on an installation whose data folder was the checkout
  itself: `TOOLS_DATA_ROOT` now keeps data out of the code (it moves to
  `<data dir>/data` only in that case), the copy of the host scripts into the data
  dir was removed — it duplicated code and could overwrite the worktree — and
  `tools.sh` resolves the same code/data pair whether it is started from the data
  folder, from `/opt` or by systemd.
- Fixed `setup-server.sh`: `shq` was missing from the module the script sources, so
  the remote folder was never created (`mkdir: missing operand`); the quoting helper
  now lives in `lib/common.sh`, shared with `check-server.sh`.
- `file-sync` uses one SSH key for everything: `KEY_FILE` in `sync.conf` (written by
  `install.sh`/`setup-server.sh`), `FILE_SYNC_KEY` in the environment as an override,
  and the installed unit exports it — so a server prepared by `setup-server.sh`
  passes `doctor` instead of reporting "no SSH login".
- Fixed `file-sync` not finding a configuration that lives in a legacy data root:
  a copy running from `<data dir>/tools/file-sync` now reads that data dir (its own
  `sync.conf` is the marker), so `/root/web-tools/tools/file-sync/sync.conf` is used
  instead of the default path. A missing configuration now lists every candidate it
  looked at, names the file it found and the exact `--config` command, instead of only
  the default path; `setup-server.sh` checks the configuration before touching SSH and
  its "no terminal" message shows the `ssh-copy-id`/`-p` form that actually works.
  The installed unit also exports `TOOLS_DATA_DIR`.

- One layout for every utility: code in the Git checkout, data in `TOOLS_DATA_DIR`
  under `tools/<name>`. `prepare` **and** `update` now create the data folder of
  every utility (`discord`, `file-sync`, …) and the utility's configuration file
  if it has one — mode 600, owned by the service user, never overwriting an
  existing file — so `file-sync` is usable right after a plain `./tools.sh update`
  instead of needing a second installer. `update` reports how to add the service
  when its unit is absent, and `tools/file-sync/` resolves the data dir exactly
  like `tools.sh`: `TOOLS_DATA_DIR`, then `git config tools.dataDir` in the code
  checkout (which keeps legacy `/root/web-tools` installs working), then
  `/var/lib/teeworlds-mrpg-0.6-web`; a data dir inside the checkout is refused.
  STRUCTURE.md documents the code/data table and the per-utility data folders.

- Added `tools/file-sync/`: a plain-Bash utility that mirrors the folders listed in
  `sync.conf` to remote servers over SSH with a systemd autostart. `install.sh`
  creates the configuration, the folders and the interval service; `setup-server.sh`
  and `check-server.sh` prepare and verify the remote servers;
  `./file-sync test` runs offline regression tests, which `./tools.sh test` also runs.
  A failing folder is retried inside the pass and then queued with a backoff
  (30 s to 10 min), so an offline server never blocks the other folders; the
  queue is reported by `status` and cleared when the server returns.
  The configuration now lives in `TOOLS_DATA_DIR/tools/file-sync/sync.conf`
  instead of the checkout, and `ROOT` defaults to that data folder, so
  synchronizing never dirties the worktree and `./tools.sh update` keeps working.
  `install.sh` moves an old `tools/file-sync/sync.conf` out of the checkout,
  creates local `PATH` folders only with `--create-folders`, and `doctor`
  reports a `ROOT` that still points inside the checkout.

- Documented the complete MariaDB setup for the game database in README: installation of 11.4 LTS from the official repository, `mrpg_shared` on the central server (only that schema is deployed there), the optional per-game-server `mrpg_local`, separate game-server and studio accounts (`@'172.%'` for the container), the `60-mrpg.cnf` settings that must not be changed, firewall rules, pre-flight connection checks and a symptom table. DOCKER.md now points to that section.
- Consolidated stack readiness, systemd activation, diagnostics, and dependency checks into shared helpers; service names now have a single source of truth.
- Added rollback snapshots for image/container changes. Failed updates restore the previous Git revision only when the worktree is still clean; concurrent edits are preserved. Failed first installs remove only the new unit/logrotate files from that attempt.
- Aligned Windows Compose validation with Linux (Compose 2.20+) and added the same Git/image rollback path, with early config checks and clearer failures.
- Extended offline regression coverage for install failure, update rollback, image restoration, first-start cleanup, concurrent worktree changes, and uninstall data preservation. Uninstall removes existing autostart even with `--no-systemd`, but retains the unit when Docker is unavailable, systemd cannot verify/stop/disable it, or Compose cleanup fails.

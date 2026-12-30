<?php
// Public model-agnostic AI onboarding & auto-discovery entrypoint (/ai and /ai/).
//
// Zero private server secrets, zero filesystem paths, zero game DB content:
// exposes only public connection instructions, machine-readable URLs,
// OpenAPI / MCP capability descriptors, auth scopes, and safe workflow rules.
//
// Modes:
//   - GET /ai?format=json or Accept: application/json -> pure JSON onboarding manifest
//   - GET /ai (HTML) -> human-friendly & LLM-readable HTML onboarding + embedded JSON + token tester

declare(strict_types=1);

require_once __DIR__ . '/../api/db-core.php';

apply_security_headers();

$baseUrl = editor_public_base_url();

$doc = [
    'schema_version' => 'v1',
    'api_version' => '2.0',
    'service' => 'Teeworlds-MRPG-0.6 Editor Studio AI Platform',
    'model_agnostic' => true,
    'description' => 'Universal AI content creation, analysis, validation, and Change Request platform for Teeworlds-MRPG-0.6.',
    'urls' => [
        'studio' => $baseUrl . '/',
        'onboarding_html' => $baseUrl . '/ai/',
        'onboarding_json' => $baseUrl . '/ai/?format=json',
        'llms_txt' => $baseUrl . '/llms.txt', // alias, requires rewrite
        'llms_txt_api' => $baseUrl . '/api/ai.php?action=llms_txt',
        'discovery_api' => $baseUrl . '/api/ai.php?action=discovery',
        'discovery_manifest' => $baseUrl . '/.well-known/ai-plugin.json', // alias, requires rewrite
        'openapi_3_1' => $baseUrl . '/api/ai.php?action=openapi',
        'openapi_direct' => $baseUrl . '/openapi.json', // alias, requires rewrite
        'mcp_api' => $baseUrl . '/api/mcp.php',
        'mcp_http' => $baseUrl . '/mcp', // alias, requires rewrite
        'rest_api' => $baseUrl . '/api/ai.php',
        'bootstrap_api' => $baseUrl . '/api/ai.php?action=bootstrap',
        'auth_status' => $baseUrl . '/api/auth.php?action=status',
        'guest_login' => $baseUrl . '/api/auth.php?action=guest_login',
    ],
    'auth' => [
        'recommended' => 'Scoped Bearer AI Token (issued by Studio administrator in Guest users)',
        'header' => 'Authorization: Bearer esai_<token>',
        'alt_header' => 'X-AI-Token: esai_<token>',
        'scopes' => ['read', 'create', 'update', 'delete'],
        'fallback' => 'Guest cookie session via POST api/auth.php?action=guest_login (requires X-Editor-CSRF on POST)',
        'safety_boundary' => 'AI tokens strictly map to guest permissions. Direct SQL/disk mutations are impossible; writes create Change Requests queued for human administrator approval.',
    ],
    'quickstart_steps' => [
        '1. Authenticate with Authorization: Bearer esai_<token> (or guest cookie session).',
        '2. Initialize once per connection/token: GET api/ai.php?action=bootstrap (or MCP bootstrap_editor / resource mrpg://bootstrap). It returns your live permissions, allowed resources and compact task workflows; keep include_schemas=0 for fast startup.',
        '2b. Load only what the current task needs: get_schema(resource), then read current records/context and relevant cookbook or scenario-guide sections.',
        '2c. Select task_profiles.content, balance, scenario or map from bootstrap; use only the resources exposed by that profile. The bootstrap includes session.writable_resources and capabilities, so never infer write access from scopes alone.',
        '2d. The content_quality_framework is the shared gate for every create/edit: run only relevant duplicate, dependency, quest, scenario, map-placement and text checks for the changed content.',
        '2e. The balance framework is an additional gate whenever creation or editing changes numeric gameplay/economy outcomes (price, stats, power, chance, quantity, reward, respawn or progression requirements); apply relevant checks even when the task was not explicitly called a balance task.',
        '3. Orient in 1 call: GET api/ai.php?action=search&q=<term> (MCP search_editor) and GET api/ai.php?action=context&resource=worlds|quests|items|bots_info&id=<id> (MCP get_context).',
        '3a. Before creating, inspect the closest working example and the producer -> content -> consumer/unlock path. Verify all IDs/references and keep linked new records in one ref/$alias batch.',
        '3b. For balance work read bootstrap.balance_framework and use MCP prompt balance_mrpg_content: verify current server mechanics, build the full relevant acquisition/reward graph, normalize effective time/value, model combat by class and party when relevant, propagate downstream effects and report confidence/sensitivity. API validation alone does not prove balance.',
        '3c. Reuse unchanged read results within the task. Batch known IDs (up to 50), project only required fields and paginate with bounded max_bytes; do not re-bootstrap or reload schemas for every operation.',
        '4. Analyze before authoring: GET api/ai.php?action=analyze&resource=scenarios (corpus overview) and GET api/ai.php?action=similar&resource=<res>&name=<Name> (MCP find_similar) to avoid duplicates.',
        '4b. Before writing a scenario read GET api/ai.php?action=scenario_guide (MCP get_scenario_guide / prompt design_mrp_scenario): runtime hosts, logic, components, patterns, pitfalls, experience_design and examples. Compare two or three closest examples by player verb and encounter structure; re-read live DB scenarios before reuse.',
        '4c. For a new scenario, read bootstrap.scenario_design_framework and guide experience_design. Write a brief (player promise, primary verb, core loop, signature mechanic, meaningful agency, pacing, failure/recovery, cast_and_route), choose one archetype plus at most two supporting mechanics, and avoid the default dialogue -> waves -> boss unless it fits the request. Use only documented components/fields. Cast a distinct bots_info per named NPC and stage movement (patrol/follow/move_to/teleport); multi-step quests relay between different NPCs at different verified points — never one BotID rooted at one point for every step (playbook cast_and_quests).',
        '5. For spatial placement on maps, call GET api/ai.php?action=analyze&resource=maps&world=<id> (MCP analyze_map) and GET api/ai.php?action=map_screenshot&world=<id>&target=overview|guild_house:1|house:1 (MCP get_map_screenshot) to visually inspect a real PNG screenshot.',
        '6. Read multiple records in 1 call with GET action=get&resource=<res>&ids=1,2,3 (MCP get_record ids=[...]); filter with operators ({"Level":{"gte":5}}) and sort=-ID in list. Keep sha256 from scenario get as baseHash.',
        '7. Author multi-object batches cleanly using symbolic "ref":"alias" and "$alias" across FKs, DSL ("[$ore/3]"), and JSON, or draft minimal patch_json (RFC 7396 merge patch) / type="copy".',
        '8. Verify patch_json server-side without writing: POST api/ai.php?action=apply_patch (MCP apply_patch), then validate & dry-run via action=validate and action=preview.',
        '9. Submit Change Request: POST api/ai.php?action=propose with a descriptive message, preview_hash and an idempotency_key (confirm_dangerous=true only after reviewing dangerous_actions).',
        '10. Close the review loop: inspect admin feedback, reply, revise, or withdraw pending requests via GET action=request / POST action=request_reply / POST action=request_withdraw (MCP manage_change_request).',
    ],
    'operation_formats' => [
        'supported_types' => ['create', 'update', 'copy', 'delete'],
        'type_alias' => 'Either "type" or "action" may be supplied on each operation object.',
        'patch_json' => 'On update/copy, supply patch_json: {"Data": {"bonus": {...}}} (DB) or patch_json: {...} (scenarios) to preserve unrelated existing fields.',
        'symbolic_refs' => 'Declare "ref": "my_item" on any DB create/copy op and reference "$my_item" in FK columns, DSL strings ("[$my_item/3]"), or JSON within the same batch.',
        'temp_id' => 'Omit tempId on DB create/copy for automatic 2000000001+ assignment, or pass explicit tempId (2000000000..2000999999) for cross-references in the same batch.',
        'verify_before_propose' => 'POST action=apply_patch {resource, id|filename, patch_json, baseHash?} — server-side merge of patch_json against the live record/file (read-only). Returns before/after/diff/noop and the same errors action=propose would emit. Never propose an unverified patch.',
    ],
    'mcp' => [
        'protocolVersion' => '2024-11-05',
        'supportedVersions' => ['2024-11-05', '2025-03-26', '2025-06-18'],
        'transports' => [
            'http_json_rpc_2_0' => $baseUrl . '/api/mcp.php', // alias: /mcp (requires rewrite)
            'stdio_bridge_command' => 'node tools/mcp-stdio.mjs --url ' . $baseUrl . ' --token <AI_TOKEN>',
            'stdio_health_check' => 'node tools/mcp-stdio.mjs --url ' . $baseUrl . ' --token <AI_TOKEN> --check',
        ],
        'resources' => [
            'mrpg://bootstrap', 'mrpg://manifest', 'mrpg://cookbook', 'mrpg://scenario-guide', 'mrpg://openapi', 'mrpg://llms.txt',
            'mrpg://schema/{resource}', 'mrpg://context/{resource}/{id}',
        ],
        'tools' => [
            'bootstrap_editor', 'get_manifest', 'get_schema', 'search_editor', 'get_context',
            'list_records', 'get_record', 'get_references',
            'analyze_scenario', 'get_scenario_guide', 'analyze_map', 'get_map_screenshot', 'find_similar',
            ...(getenv('MRPG_TUNING_MCP') === '0' ? [] : ['tuning_read', 'tuning_report', 'tuning_content', 'tuning_solve', 'tuning_encounter', 'tuning_loot']),
            'validate_operations', 'preview_operations', 'apply_patch', 'propose_changes',
            'manage_change_request', 'copy_record', 'patch_json_record', 'get_history',
            'placement_check', 'check_points', 'audit_world_positions',
        ],
    ],
];

$format = strtolower(trim((string)($_GET['format'] ?? '')));
$accept = strtolower((string)($_SERVER['HTTP_ACCEPT'] ?? ''));
$wantsJson = $format === 'json' || (str_contains($accept, 'application/json') && !str_contains($accept, 'text/html'));

if ($wantsJson) {
    respond($doc);
}

$h = static fn(string $v): string => htmlspecialchars($v, ENT_QUOTES | ENT_SUBSTITUTE, 'UTF-8');
$docJson = (string)json_encode($doc, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT);
header('Content-Type: text/html; charset=utf-8');
?>
<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>AI &amp; MCP Onboarding • Teeworlds-MRPG-0.6 Editor Studio</title>
  <link rel="alternate" type="application/json" title="AI Onboarding JSON" href="?format=json" />
  <link rel="service-desc" type="application/json" title="OpenAPI 3.1.0" href="../api/ai.php?action=openapi" />
  <link rel="ai-plugin" type="application/json" href="../api/ai.php?action=discovery" />
  <link rel="stylesheet" href="../vendor/fontawesome/css/all.min.css" />
  <link rel="stylesheet" href="../editor-core/theme/editor-theme.css" />
  <link rel="stylesheet" href="../editor-core/theme/editor-template.css" />
  <link rel="stylesheet" href="../editor-core/theme/tailwind.css" />
  <script src="../editor-core/foundation/tailwind-theme.js"></script>
  <script src="../editor-core/forms/ui.js"></script>
  <script src="../localization/index.js"></script>
  <script src="../localization/lang_en.js"></script>
  <script src="../localization/lang_ru.js"></script>
  <script src="../editor-core/foundation/i18n.js"></script>
  <style>
    .ai-wrap { max-width: 1100px; margin: 0 auto; padding: 28px 18px 60px; }
    .ai-hero { border: 1px solid var(--editor-line); background: var(--editor-surface); border-radius: var(--editor-radius-lg); padding: 24px; }
    .ai-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(300px, 1fr)); gap: 16px; margin-top: 18px; }
    .ai-card { border: 1px solid var(--editor-line); background: var(--editor-surface); border-radius: var(--editor-radius-md); padding: 18px; }
    .ai-pre { background: var(--editor-soft-bg); border: 1px solid var(--editor-soft-border); border-radius: 10px; padding: 12px; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12px; overflow-x: auto; white-space: pre-wrap; word-break: break-word; }
    .ai-workbench-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 340px), 1fr)); gap: 16px; }
    .ai-workbench-grid > div { min-width: 0; }
    .ai-workbench-input { width: 100%; margin-top: 6px; font-family: ui-monospace, monospace; }
    .ai-review { max-height: 580px; overflow: auto; overflow-wrap: anywhere; }
    .ai-review details { padding: 8px; border-bottom: 1px solid var(--editor-line); }
    .ai-review summary { cursor: pointer; }
    .ai-field-diff { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 150px), 1fr)); gap: 8px; }
    .ai-field-diff section { min-width: 0; }
    .ai-field-diff .ai-pre { max-height: 220px; }
    .ai-review .ai-pre { margin-top: 8px; max-height: 320px; overflow: auto; }
    .ai-pill { display: inline-flex; align-items: center; gap: 6px; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; border: 1px solid color-mix(in srgb, var(--editor-accent) 45%, transparent); color: var(--editor-accent); background: color-mix(in srgb, var(--editor-accent) 10%, transparent); }
    .ai-kv { display: grid; grid-template-columns: max-content minmax(0, 1fr); gap: 6px 14px; font-size: 13px; }
    .ai-kv dt { color: var(--editor-text-muted); font-weight: 600; }
    .ai-kv dd { word-break: break-all; font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 12.5px; }
    .ai-tabs { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .ai-tab { padding: 5px 11px; border-radius: 8px; font-size: 12px; font-weight: 600; border: 1px solid var(--editor-soft-border-strong); background: var(--editor-soft-bg); color: var(--editor-text-muted); cursor: pointer; }
    .ai-tab.is-active { color: var(--editor-accent); border-color: color-mix(in srgb, var(--editor-accent) 55%, transparent); background: color-mix(in srgb, var(--editor-accent) 12%, transparent); }
  </style>
</head>
<body class="editor-theme">
  <main class="ai-wrap">
    <section class="ai-hero">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <span class="ai-pill"><i class="fa-solid fa-robot"></i> Model-Agnostic Universal AI &amp; MCP Entrypoint</span>
        <div class="flex flex-wrap gap-2">
          <a class="editor-btn editor-btn-secondary" href="?format=json"><i class="fa-solid fa-code"></i><span>JSON Discovery</span></a>
          <a class="editor-btn editor-btn-secondary" href="../api/ai.php?action=llms_txt"><i class="fa-solid fa-file-lines"></i><span>llms.txt</span></a>
          <a class="editor-btn editor-btn-secondary" href="../api/ai.php?action=openapi"><i class="fa-solid fa-file-code"></i><span>OpenAPI 3.1.0</span></a>
          <a class="editor-btn editor-btn-secondary" href="../"><i class="fa-solid fa-arrow-left"></i><span>Open Studio</span></a>
        </div>
      </div>
      <a class="editor-btn editor-btn-primary mt-3" href="#ai-workbench">Open CR workbench</a>
      <h1 class="text-2xl font-bold mt-3">Teeworlds-MRPG-0.6 Editor Studio — AI Connection Guide</h1>
      <p class="editor-muted-text mt-2 text-sm">
        Share this single URL (<code><?= $h($baseUrl . '/ai/') ?></code>) or <code><?= $h($baseUrl . '/llms.txt') ?></code> with any AI assistant (ChatGPT / OpenAI, Claude, Gemini, Codex, Cursor, Windsurf, VS Code, or local LLMs). Everything needed for schema discovery, cross-resource search, composite world/quest context, map screenshots, safe JSON editing, symbolic batch linking, and MCP connection is exposed here without leaking secrets.
      </p>
    </section>

    <div class="ai-grid">
      <section class="ai-card">
        <h2 class="font-bold text-base mb-3"><i class="fa-solid fa-compass text-accent mr-1.5"></i> Discovery &amp; Endpoints</h2>
        <dl class="ai-kv">
          <dt>JSON Onboarding</dt><dd><a class="underline" href="?format=json"><?= $h($baseUrl . '/ai/?format=json') ?></a></dd>
          <dt>llms.txt Guide</dt><dd><a class="underline" href="../api/ai.php?action=llms_txt"><?= $h($baseUrl . '/api/ai.php?action=llms_txt') ?></a> <span class="editor-muted-text">(alias: /llms.txt)</span></dd>
          <dt>Plugin Descriptor</dt><dd><a class="underline" href="../api/ai.php?action=discovery"><?= $h($baseUrl . '/api/ai.php?action=discovery') ?></a> <span class="editor-muted-text">(alias: /.well-known/ai-plugin.json)</span></dd>
          <dt>OpenAPI 3.1.0</dt><dd><a class="underline" href="../api/ai.php?action=openapi"><?= $h($baseUrl . '/api/ai.php?action=openapi') ?></a> <span class="editor-muted-text">(alias: /openapi.json — only with rewrite)</span></dd>
          <dt>MCP (HTTP RPC 2.0)</dt><dd><a class="underline" href="../api/mcp.php"><?= $h($baseUrl . '/api/mcp.php') ?></a> <span class="editor-muted-text">(alias: /mcp — only with rewrite)</span></dd>
          <dt>REST API</dt><dd><?= $h($baseUrl . '/api/ai.php?action=manifest') ?></dd>
        </dl>
      </section>

      <section class="ai-card">
        <h2 class="font-bold text-base mb-3"><i class="fa-solid fa-shield-halved text-accent mr-1.5"></i> Scoped Auth &amp; Safety Rules</h2>
        <ul class="text-sm space-y-1.5">
          <li><strong>Header:</strong> <code>Authorization: Bearer esai_&lt;token&gt;</code> (or <code>X-AI-Token</code>)</li>
          <li><strong>Scopes:</strong> <code>read</code>, <code>create</code>, <code>update</code>, <code>delete</code> — enforced server-side per operation</li>
          <li><strong>No Direct DB Writes:</strong> every write becomes a Change Request reviewed by an administrator</li>
          <li><strong>Fast Context &amp; Maps:</strong> use <code>search_editor</code>, <code>get_context</code>, <code>analyze_map</code>, and <code>get_map_screenshot</code> (native PNG)</li>
          <li><strong>Atomic Linking &amp; Safe Patch:</strong> link new batch rows via <code>"ref":"alias"</code> / <code>"$alias"</code>; edit JSON via <code>patch_json</code> + <code>apply_patch</code></li>
          <li><strong>Confirmation Gate:</strong> deletions, bulk &gt;10 ops, clearing JSON, or editing worlds/dungeons/vouchers require <code>confirm_dangerous: true</code></li>
        </ul>
      </section>
    </div>

    <section class="ai-card mt-4">
      <div class="flex flex-wrap items-center justify-between gap-2 mb-2">
        <h2 class="font-bold text-base" id="snippet-heading"><i class="fa-solid fa-plug text-accent mr-1.5"></i> Ready-to-Paste Client Configs &amp; Prompts</h2>
        <button type="button" class="editor-btn editor-btn-secondary editor-btn--xs" id="copy-active-snippet"><i class="fa-solid fa-copy"></i><span>Copy</span></button>
      </div>
      <div class="ai-tabs" id="snippet-tabs" role="tablist" aria-labelledby="snippet-heading"></div>
      <pre class="ai-pre" id="snippet-output" role="tabpanel"></pre>
      <div class="text-xs editor-muted-text mt-2">Tip: paste your token below and enable “Insert token into snippets” to generate copy-ready configs in browser memory.</div>
    </section>

    <section class="ai-card mt-4" id="ai-workbench">
      <h2 class="font-bold text-base mb-2"><i class="fa-solid fa-key text-accent mr-1.5"></i> CR workbench</h2>
      <p class="text-xs editor-muted-text mb-3">Use your Studio session or enter a guest-scoped AI key to review a JSON package. Eligible guest accounts can send the reviewed package to the Change Request queue.</p>
      <div class="flex flex-wrap gap-2">
        <input id="ai-token-input" type="password" aria-label="Guest AI key" spellcheck="false" class="editor-input form-input flex-1 min-w-[240px]" placeholder="esai_..." autocomplete="off" />
        <button type="button" class="editor-btn editor-btn-primary" id="ai-test-btn"><i class="fa-solid fa-circle-check"></i><span>Test Connection</span></button>
      </div>
      <label class="inline-flex items-center gap-2 text-xs editor-muted-text mt-2 cursor-pointer">
        <input id="ai-fill-snippets" type="checkbox" />
        <span>Insert pasted token into the copyable snippets above (memory only)</span>
      </label>
      <pre class="ai-pre mt-3 hidden" id="ai-test-out" aria-live="polite"></pre>
      <details class="mt-4">
        <summary class="font-semibold">Find source records and related content</summary>
        <form id="ai-search-form" class="flex flex-wrap gap-2 mt-2">
          <input id="ai-query" class="editor-input" type="search" aria-label="Record name, ID, or filename" placeholder="Record name, ID, or filename" required maxlength="200" />
          <button class="editor-btn editor-btn-secondary">Search Studio</button>
        </form>
        <p id="ai-search-status" class="text-sm mt-2" role="status"></p>
        <div id="ai-search-result" class="ai-review"></div>
      </details>
      <div class="ai-workbench-grid mt-4">
        <div>
          <label for="ai-operations" class="font-semibold">Operations JSON</label>
          <textarea id="ai-operations" class="editor-input ai-workbench-input" rows="15" spellcheck="false" placeholder='{"operations":[…]}'></textarea>
          <div class="flex flex-wrap gap-2 mt-2">
            <label class="text-sm">Import JSON <input id="ai-json-file" type="file" accept=".json,application/json" /></label>
            <button type="button" class="editor-btn editor-btn-secondary" id="ai-format">Format JSON</button>
            <button type="button" class="editor-btn editor-btn-primary" id="ai-preview">Preview changes</button>
          </div>
          <label class="block text-sm mt-4" for="ai-message">Change Request summary</label>
          <textarea id="ai-message" class="editor-input ai-workbench-input" rows="3" maxlength="800" placeholder="Purpose, affected worlds or resources, and checks performed"></textarea>
          <label class="text-sm mt-2" id="ai-confirm-row" hidden><input type="checkbox" id="ai-confirm"> I reviewed the changes that require confirmation</label><br>
          <button type="button" class="editor-btn editor-btn-primary mt-2" id="ai-submit" disabled>Send for review</button>
        </div>
        <div>
          <h3 class="font-semibold">Review</h3>
          <p class="text-sm mt-2 editor-muted-text" id="ai-review-status" role="status">Preview the package to see field changes, references and warnings.</p>
          <div id="ai-review-result" class="ai-review mt-2"></div>
        </div>
      </div>
    </section>
  </main>

  <script src="<?= $h((parse_url($baseUrl, PHP_URL_PATH) ?? '') . '/ai/workbench.js') ?>" defer></script>

  <!-- Machine-readable JSON manifest embedded for HTML-only web fetchers -->
  <script type="application/json" id="ai-discovery-manifest"><?= str_replace('</', '<\/', $docJson) ?></script>

  <script>
  (() => {
    const BASE_URL = <?= json_encode($baseUrl, JSON_UNESCAPED_SLASHES) ?>;
    let activeTab = 'mcp-http';

    const getTokenPlaceholder = () => {
      const fill = document.getElementById('ai-fill-snippets')?.checked;
      const val = (document.getElementById('ai-token-input')?.value || '').trim();
      return (fill && val) ? val : 'esai_<YOUR_TOKEN>';
    };

    const buildSnippet = (tab) => {
      const tok = getTokenPlaceholder();
      if (tab === 'mcp-http') {
        return JSON.stringify({
          mcpServers: {
            'mrpg-editor-studio': {
              url: `${BASE_URL}/api/mcp.php`,
              headers: {
                Authorization: `Bearer ${tok}`,
              },
            },
          },
        }, null, 2);
      }
      if (tab === 'mcp-stdio') {
        return JSON.stringify({
          mcpServers: {
            'mrpg-editor-studio': {
              command: 'node',
              args: ['tools/mcp-stdio.mjs', '--url', BASE_URL],
              env: {
                EDITOR_STUDIO_TOKEN: tok,
              },
            },
          },
        }, null, 2) + `\n\n# Health check:\n# node tools/mcp-stdio.mjs --url ${BASE_URL} --token ${tok} --check`;
      }
      if (tab === 'chat-prompt') {
        return `Connect to Teeworlds-MRPG-0.6 Editor Studio at ${BASE_URL}:
1. Authenticate with Authorization: Bearer ${tok}; call MCP bootstrap_editor once per connection/credential (or read mrpg://bootstrap). Keep include_schemas=false.
2. Select the narrowest bootstrap task_profiles entry (content, balance, scenario, map). Use only its listed resources and matching workflow; a null workflow means the capability is unavailable.
3. Respect session.scopes, session.available_resources, session.writable_resources and capabilities. Scopes alone do not prove a resource is writable. Direct DB/file writes are unavailable; propose_changes creates an administrator-reviewed Change Request only.
4. Fetch get_schema only for target resources, search_editor/find_similar before creation, then get_record/get_context for the target and dependencies. Reuse unchanged read results; batch known IDs (max 50), project fields and paginate.
4. CONTENT QUALITY: read bootstrap.content_quality_framework and run only checks relevant to the touched domains. Confirm purpose/progression, reference closure and acquisition/use paths; for quests verify giver/board/prerequisites, task/dialogue consistency and item availability; for scenarios validate host, independent on_* runs, graph, timers, tags and exits; for placement check map geometry; verify text tokens and display limits against current runtime.
5. EDIT: preserve unrelated fields; prefer minimal RFC 7396 patch_json. Keep the latest scenario sha256 as baseHash and use expected_before for important DB values. Verify with apply_patch. Re-run only affected content_quality_framework checks; numeric gameplay/economy changes must also pass the relevant balance_framework checks before preview.
6. BALANCE: read bootstrap.balance_framework and follow the balance_mrpg_content MCP prompt. Define target cohort and approved constraints; compare live like-for-like records; verify exact current server formulas/config, chance semantics, caps, rounding, stacking and per-player rules; trace acquisition + consumption paths (drops, nodes, fishing, boxes, quests, crafts, vendors, conversions, sinks and unlocks); normalize yield/cost as effective player time or verified currency value; model relevant class/build/party combat, crowd, AoE, spawn and respawn. Run relevant regression invariants: source coverage, recipe integrity, tier progression, trade arbitrage, reward coverage, stat calibration, combat targets and data integrity. Use one immutable snapshot/config/source revision across shared analyzers, reuse parsed data and invalidate caches when any input changes. Propagate changes through dependent systems until no fields change, then run a separate deterministic final pass and detect cycles. If no executable model exists, mark convergence unverified. Run sensitivity checks. Report sources, units, sample size, before/after metrics, side effects, confidence and unknowns. Never present assumptions as facts or API validation as proof of balance.
7. SCENARIOS: read bootstrap.scenario_design_framework + guide experience_design, patterns, components, pitfalls and examples. Resolve the host first; compare 2–3 closest examples and choose a distinct player verb/signature mechanic. Write a design brief and graph before JSON; keep every on_* block independent; use only documented fields; make choices consequential, random branches fair and boss phases require different counterplay. Run analyze_scenario repeatedly until zero errors and no unexplained design_hints; never claim an unrun check.
8. MAPS/PLACEMENT: inspect get_context + analyze_map + focused screenshot; use placement_check/check_points and nearest_standable_point for every changed position. Use the correct world and resource coordinate fields; coordinates are world pixels unless schema says otherwise.
9. Finalize only the requested change: validate_operations -> preview_operations; fix all errors and review warnings/dangerous_actions and the exact diff. Call propose_changes only after explicit user intent and only with sufficient scope. Never set confirm_dangerous without reviewing the returned actions.
10. On baseHash/version/expected_before conflict, re-read and rebuild; never blindly retry. Track admin feedback and revise/withdraw with manage_change_request.`;
      }
      return `# 1. Public discovery
curl -s "${BASE_URL}/api/ai.php?action=llms_txt"

# 2. Initialize once (compact; no full schema dump)
curl -s -H "Authorization: Bearer ${tok}" "${BASE_URL}/api/ai.php?action=bootstrap"

# 3. Cross-resource search
curl -s -H "Authorization: Bearer ${tok}" "${BASE_URL}/api/ai.php?action=search&q=sword"

# 4. World composite context
curl -s -H "Authorization: Bearer ${tok}" "${BASE_URL}/api/ai.php?action=context&resource=worlds&id=0"`;
    };

    const renderSnippet = () => {
      const out = document.getElementById('snippet-output');
      if (out) out.textContent = buildSnippet(activeTab);
    };

    const copyText = async (text) => {
      try {
        await navigator.clipboard.writeText(text);
        return true;
      } catch {
        return false;
      }
    };

    window.EditorCore.UI.mountTabs(document.getElementById('snippet-tabs'), {
      useRoot: true,
      containerClass: 'ai-tabs',
      buttonClass: 'ai-tab',
      activeClassName: 'is-active',
      role: 'tablist',
      active: activeTab,
      tabs: [
        { id: 'mcp-http', title: 'MCP HTTP (Cursor / Windsurf / VS Code / Claude Code)', data: { tab: 'mcp-http' }, panelId: 'snippet-output' },
        { id: 'mcp-stdio', title: 'MCP Stdio (Claude Desktop / Codex)', data: { tab: 'mcp-stdio' }, panelId: 'snippet-output' },
        { id: 'chat-prompt', title: 'Chat Prompt (ChatGPT / Claude / Gemini)', data: { tab: 'chat-prompt' }, panelId: 'snippet-output' },
        { id: 'curl', title: 'cURL Quickstart', data: { tab: 'curl' }, panelId: 'snippet-output' },
      ],
      onChange: tab => {
        activeTab = tab;
        renderSnippet();
      },
    });

    document.getElementById('copy-active-snippet')?.addEventListener('click', async (e) => {
      const btn = e.currentTarget;
      const ok = await copyText(buildSnippet(activeTab));
      if (ok && btn) {
        const span = btn.querySelector('span');
        const prev = span ? span.textContent : '';
        if (span) span.textContent = 'Copied!';
        setTimeout(() => { if (span) span.textContent = prev || 'Copy'; }, 1400);
      }
    });

    document.getElementById('ai-fill-snippets')?.addEventListener('change', renderSnippet);
    document.getElementById('ai-token-input')?.addEventListener('input', () => {
      if (document.getElementById('ai-fill-snippets')?.checked) renderSnippet();
    });

    renderSnippet();

    document.getElementById('ai-test-btn')?.addEventListener('click', async () => {
      const tok = (document.getElementById('ai-token-input')?.value || '').trim();
      const out = document.getElementById('ai-test-out');
      if (!out) return;
      out.classList.remove('hidden');
      if (!tok) {
        out.textContent = 'Enter a Bearer token (esai_...) first.';
        return;
      }
      out.textContent = 'Checking MCP protocol, tools & token access...';
      const btn = document.getElementById('ai-test-btn');
      if (btn) btn.disabled = true;
      const rpc = async (id, method, params = {}) => {
        const response = await fetch('../api/mcp.php', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${tok}`,
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({ jsonrpc: '2.0', id, method, params }),
          signal: AbortSignal.timeout(20000),
        });
        const raw = await response.text();
        let payload;
        try {
          payload = JSON.parse(raw);
        } catch {
          throw new Error(`MCP ${method} returned a non-JSON response (HTTP ${response.status}).`);
        }
        if (!response.ok) {
          const detail = payload?.error?.message || payload?.error || payload?.message;
          throw new Error(`MCP ${method} failed (HTTP ${response.status})${detail ? `: ${detail}` : ''}`);
        }
        if (payload?.jsonrpc !== '2.0' || payload?.id !== id || payload?.error) {
          throw new Error(payload?.error?.message || `Invalid JSON-RPC response for ${method}.`);
        }
        return payload.result;
      };
      try {
        const init = await rpc(1, 'initialize', {
          protocolVersion: '2025-06-18',
          capabilities: {},
          clientInfo: { name: 'editor-studio-connection-check', version: '1.0.0' },
        });
        const tools = await rpc(2, 'tools/list');
        const manifestResult = await rpc(3, 'tools/call', {
          name: 'bootstrap_editor',
          arguments: { include_schemas: false },
        });
        const bootstrap = manifestResult?.structuredContent;
        if (manifestResult?.isError || !bootstrap?.ready || !bootstrap?.session) {
          throw new Error(bootstrap?.error || 'Authenticated bootstrap check failed.');
        }
        out.textContent = JSON.stringify({
          ok: true,
          endpoint: '../api/mcp.php',
          server: init?.serverInfo || null,
          protocolVersion: init?.protocolVersion || null,
          tools_count: tools?.tools?.length ?? 0,
          authenticated: true,
          session: bootstrap.session,
          workflow_profiles: Object.keys(bootstrap.workflows || {}),
        }, null, 2);
      } catch (err) {
        out.textContent = `Connection failed: ${err.message || err}`;
      } finally {
        if (btn) btn.disabled = false;
      }
    });
  })();
  </script>
</body>
</html>

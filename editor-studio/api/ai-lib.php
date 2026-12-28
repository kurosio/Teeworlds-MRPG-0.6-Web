<?php
// Библиотека общего AI API: проверка прав гостя/админа, расширенный поиск и
// чтение, разбор карт DDNet v4, анализ входящих/исходящих связей, комплексная
// валидация операций (БД + файлы сценариев) и построение предпросмотра с diff.
//
// Все операции здесь не изменяют игровую БД и не пишут файлы на диск.

declare(strict_types=1);

require_once __DIR__ . '/db-core.php';
require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/ai-schema.php';
require_once __DIR__ . '/ai-scenario-guide.php';
require_once __DIR__ . '/map-analysis.php';
require_once __DIR__ . '/map-render.php';
require_once __DIR__ . '/change-requests-lib.php';
require_once __DIR__ . '/ai-placement-validation.php';

const AI_MAP_READ_TABS = [
    'quests', 'bots_npc', 'bots_mobs', 'warehouses', 'worlds',
    'crafts', 'dungeons', 'aethers', 'nodes_collecting',
];

const AI_MAP_MAX_BYTES = 50331648;
const AI_MAP_MAX_UNCOMPRESSED = 536870912;
const AI_DEFAULT_RESPONSE_MAX_BYTES = 524288;
const AI_MAX_RESPONSE_MAX_BYTES = 2097152;

/** Карта прав справочников (согласована с api/db.php SOURCE_TABS). */
function ai_lookup_tabs(): array
{
    return [
        'quests' => ['quests', 'bots_npc', 'quest_boards', 'scenarios'],
        'quest_boards' => ['quests', 'quest_boards'],
        'items' => ['items', 'crafts', 'warehouses', 'quests', 'bots_info', 'bots_mobs', 'nodes_collecting', 'scenarios'],
        'worlds' => ['worlds', 'crafts', 'warehouses', 'quests', 'quest_boards', 'bots_mobs', 'bots_npc', 'nodes_collecting', 'dungeons', 'aethers', 'items', 'scenarios'],
        'skills' => ['items', 'bots_mobs', 'quests'],
        'bots' => ['bots_info', 'bots_mobs', 'bots_npc', 'quests', 'dungeons', 'scenarios'],
        'attributes' => ['items', 'bots_mobs'],
    ];
}

function ai_effective_guest_pages(?array $override = null): array
{
    return $override !== null ? array_values($override) : editor_guest_pages();
}

/**
 * Действующие лимиты гостя: у администратора — общие настройки, у гостя — с
 * учётом его аккаунта. Одна функция на REST (api/ai.php) и MCP (api/mcp.php):
 * оба собирали этот массив одинаково, но с разными размерами (600–700 строк).
 */
function ai_effective_limits(bool $isAdmin, ?array $account): array
{
    if ($isAdmin) {
        $cfg = guest_cfg();
        return [
            'max_pending' => $cfg['max_pending'],
            'cooldown' => $cfg['cooldown'],
            'max_operations' => 500,
            'custom' => false,
        ];
    }
    return guest_effective_limits($account);
}

/** The limits block that api/ai.php and api/mcp.php pass to ai_build_manifest(). */
function ai_manifest_limits(array $effectiveLimits): array
{
    return [
        'nickname' => ['min' => CR_NICK_MIN, 'max' => CR_NICK_MAX],
        'message' => ['min' => CR_MESSAGE_MIN, 'max' => CR_MESSAGE_MAX],
        'max_operations' => $effectiveLimits['max_operations'],
        'max_pending' => $effectiveLimits['max_pending'],
        'cooldown' => $effectiveLimits['cooldown'],
        'max_scenario_bytes' => SCENARIO_MAX_BYTES,
    ];
}

/**
 * Известен ли ресурс и можно ли его читать этой роли.
 *
 * Четыре обработчика api/ai.php проверяли это одинаково (и одинаково
 * ошибались текстом), а набор «виртуальных» ресурсов у них отличался, поэтому
 * он передаётся параметром. Отказ — сразу ответом, код и поле ошибки прежние.
 *
 * @param list<string> $virtual ресурсы без таблицы: scenarios, maps
 */
function ai_require_readable_resource(string $resource, string $role, array $virtual, string $message = 'Доступ к ресурсу «%s» запрещён вашей учётной записи.'): void
{
    if ($resource === '') {
        ai_fail('missing_required_field', 'Укажите параметр resource.', 400, 'resource');
    }
    $known = isset(editor_resources()[$resource]) || isset(ai_schema_lookups()[$resource]) || in_array($resource, $virtual, true);
    if (!$known) {
        ai_fail('unknown_resource', "Неизвестный ресурс «{$resource}».", 404, 'resource');
    }
    if (!ai_can_read_resource($resource, $role)) {
        ai_fail('resource_forbidden', sprintf($message, $resource), 403, 'resource');
    }
}

function ai_can_read_resource(string $resource, string $role, ?array $guestPages = null): bool
{
    if ($role === EDITOR_ROLE_ADMIN) {
        if ($resource === 'scenarios' || $resource === 'maps') {
            return true;
        }
        if (isset(ai_schema_lookups()[$resource])) {
            return true;
        }
        return isset(editor_resources()[$resource]);
    }
    if ($role !== EDITOR_ROLE_GUEST) {
        return false;
    }

    $pages = ai_effective_guest_pages($guestPages);
    if ($resource === 'scenarios') {
        return in_array('scenarios', $pages, true);
    }
    if ($resource === 'maps') {
        return (bool)array_intersect(AI_MAP_READ_TABS, $pages);
    }
    $lookups = ai_schema_lookups();
    if (isset($lookups[$resource])) {
        return (bool)array_intersect($lookups[$resource]['tabs'] ?? [], $pages);
    }
    $R = editor_resources()[$resource] ?? null;
    if ($R === null || empty($R['guest'])) {
        return false;
    }
    return in_array($resource, editor_guest_read_resources($pages), true);
}

function ai_can_write_resource(string $resource, string $role, ?array $guestPages = null): bool
{
    if ($role === EDITOR_ROLE_ADMIN) {
        return $resource === 'scenarios' || isset(editor_resources()[$resource]);
    }
    if ($role !== EDITOR_ROLE_GUEST) {
        return false;
    }
    $pages = ai_effective_guest_pages($guestPages);
    if ($resource === 'scenarios') {
        return in_array('scenarios', $pages, true);
    }
    if ($resource === 'maps' || isset(ai_schema_lookups()[$resource])) {
        return false;
    }
    $R = editor_resources()[$resource] ?? null;
    if ($R === null || empty($R['guest'])) {
        return false;
    }
    return in_array($resource, editor_guest_write_resources($pages), true);
}

function ai_can_read_lookup_source(string $source, string $role, ?array $guestPages = null): bool
{
    if ($role === EDITOR_ROLE_ADMIN) {
        return isset(ai_lookup_tabs()[$source]);
    }
    if ($role !== EDITOR_ROLE_GUEST) {
        return false;
    }
    $tabs = ai_lookup_tabs()[$source] ?? null;
    if ($tabs === null) {
        return false;
    }
    return (bool)array_intersect($tabs, ai_effective_guest_pages($guestPages));
}

function ai_table_to_resource_map(): array
{
    static $map = null;
    if ($map === null) {
        $map = [];
        foreach (editor_resources() as $key => $R) {
            $map[$R['table']] = $key;
        }
        foreach (ai_schema_lookups() as $key => $L) {
            $map[$L['table']] = $key;
        }
    }
    return $map;
}

/** Формирование каталога ресурсов (только разрешённых текущей сессии). */
function ai_allowed_resources(string $role, ?array $guestPages = null, bool $includeExamples = true): array
{
    static $cache = [];
    $scopes = ai_actor_scopes();
    $cacheKey = $role . '|' . ($guestPages === null ? '*' : implode(',', $guestPages)) . '|' . implode(',', $scopes) . '|' . ($includeExamples ? '1' : '0');
    if (isset($cache[$cacheKey])) {
        return $cache[$cacheKey];
    }

    $refSchema = editor_reference_schema();
    $out = [];

    foreach (editor_resources() as $key => $R) {
        if (!ai_can_read_resource($key, $role, $guestPages)) {
            continue;
        }
        $meta = ai_schema_for_resource($key) ?? [];
        $entry = [
            'kind' => 'database',
            'resource' => $key,
            'title' => (string)$R['title'],
            'table' => (string)$R['table'],
            'pk' => (string)$R['pk'],
            'label_column' => $R['label'] ?? null,
            'allow_zero_id' => !empty($meta['allow_zero_id']),
            'auto_discovered' => !empty($meta['auto_discovered']),
            'permissions' => [
                'read' => true,
                'propose' => ai_can_write_resource($key, $role, $guestPages),
            ],
            'writable_columns' => $R['columns'],
            'search_columns' => $R['search'] ?? [],
            'json_columns' => $R['json'] ?? [],
            'direct_refs' => $R['refs'] ?? [],
            'reference_rules' => $refSchema[$key] ?? [],
            'required_on_create' => $meta['required_on_create'] ?? [],
            'unique_keys' => $meta['unique_keys'] ?? [],
            'columns_schema' => $meta['columns'] ?? [],
        ];
        if ($includeExamples) {
            $entry['examples'] = ai_schema_example_for($key, $R, $meta);
        }
        $out[$key] = $entry;
    }

    foreach (ai_schema_lookups() as $key => $L) {
        if (!ai_can_read_resource($key, $role, $guestPages)) {
            continue;
        }
        $out[$key] = [
            'kind' => 'lookup',
            'resource' => $key,
            'title' => (string)$L['title'],
            'table' => (string)$L['table'],
            'pk' => (string)$L['pk'],
            'label_column' => (string)$L['label'],
            'permissions' => ['read' => true, 'propose' => false],
            'columns' => $L['columns'],
            'search_columns' => $L['search'],
        ];
    }

    if (ai_can_read_resource('scenarios', $role, $guestPages)) {
        $scEntry = [
            'kind' => 'file',
            'resource' => 'scenarios',
            'title' => 'Сценарии (файлы)',
            'pk' => 'filename',
            'label_column' => 'filename',
            'permissions' => [
                'read' => true,
                'propose' => ai_can_write_resource('scenarios', $role, $guestPages),
            ],
            'max_bytes' => SCENARIO_MAX_BYTES,
            'filename_pattern' => '^[A-Za-z0-9_\\p{L}][A-Za-z0-9\\p{L}._ -]*\\.json$',
            'supports_base_hash' => true,
            'supports_patch_json' => true,
        ];
        if ($includeExamples) {
            $scEntry['examples'] = ai_schema_examples()['scenarios'] ?? [];
        }
        $out['scenarios'] = $scEntry;
    }

    if (ai_can_read_resource('maps', $role, $guestPages)) {
        $out['maps'] = [
            'kind' => 'map_metadata',
            'resource' => 'maps',
            'title' => 'Карты миров (визуальный, структурный и семантический анализ + скриншоты)',
            'pk' => 'world_id',
            'permissions' => ['read' => true, 'propose' => false],
            'tile_size_px' => 32,
            'supports_semantic_analysis' => true,
            'supports_structure_recognition' => true,
            'supports_screenshot' => true,
            'screenshot_modes' => array_keys(ai_map_screenshot_modes()),
            'structure_kinds' => array_keys(ai_map_structure_kinds_catalog()),
        ];
    }

    if (count($cache) >= 16) {
        array_shift($cache);
    }
    return $cache[$cacheKey] = $out;
}

/** Манифест возможностей API для AI-агента. */
function ai_build_manifest(string $role, ?array $account, array $limits, ?array $guestPages = null, bool $includeSchemas = true, bool $includeDomainSchemas = true): array
{
    $resources = ai_allowed_resources($role, $guestPages, $includeSchemas);
    $scenarioAware = isset($resources['scenarios']) || isset($resources['items']) || isset($resources['quest_bots']) || isset($resources['dungeons']);

    $lookupsAllowed = [];
    foreach (array_keys(ai_lookup_tabs()) as $src) {
        if (ai_can_read_lookup_source($src, $role, $guestPages)) {
            $lookupsAllowed[] = $src;
        }
    }

    $tokenActor = editor_ai_token_actor();
    $manifest = [
        'api_version' => '2.0',
        'service' => 'Teeworlds-MRPG-0.6 Editor Studio Universal AI API',
        'openapi' => 'api/ai.php?action=openapi',
        'discovery_urls' => [
            'landing' => 'ai/',
            'llms_txt' => 'llms.txt',
            'llms_txt_api' => 'api/ai.php?action=llms_txt',
            'plugin_manifest' => 'api/ai.php?action=discovery',
            'openapi' => 'api/ai.php?action=openapi',
            'openapi_direct' => 'openapi.json',
            'mcp_http' => 'api/mcp.php',
            'mcp_direct' => 'mcp',
            'rest_api' => 'api/ai.php',
            'bootstrap' => 'api/ai.php?action=bootstrap',
        ],
        'capabilities' => [
            'model_agnostic' => true,
            'session_bootstrap' => true,
            'content_authoring_workflows' => true,
            'content_quality_framework' => true,
            'data_driven_balance_workflow' => true,
            'auto_resource_discovery' => true,
            'openapi_3_1' => true,
            'mcp_jsonrpc_2_0' => true,
            'llms_txt' => true,
            'bearer_tokens' => true,
            'scoped_rbac' => true,
            'global_search' => true,
            'composite_context' => true,
            'batch_get' => true,
            'advanced_filtering_and_sorting' => true,
            'symbolic_refs' => true,
            'self_healing_validation_hints' => true,
            'patch_json_merge' => true,
            'copy_records' => true,
            'dangerous_confirmation_gate' => true,
            'optimistic_concurrency' => true,
            'idempotent_propose' => true,
            'change_request_lifecycle' => true,
            'scenario_analysis' => true,
            'scenario_design_quality' => true,
            'scenario_corpus_dependency_check' => true,
            'similar_records_search' => true,
            'similar_records_create_warning' => true,
            'verify_before_propose' => true,
            'map_semantic_analysis' => true,
            'map_structure_recognition' => true,
            'map_screenshot_rendering' => true,
        ],
        'auth' => [
            'role' => $role,
            'auth_method' => $tokenActor !== null ? 'bearer_token' : 'session',
            'token_scopes' => ai_actor_scopes(),
            'account_login' => $account['login'] ?? null,
            'account_name' => $account['name'] ?? null,
            'granted_pages' => $role === EDITOR_ROLE_ADMIN ? array_keys(editor_guest_page_catalog()) : ai_effective_guest_pages($guestPages),
            'direct_db_writes_allowed' => false,
            'submission_workflow' => 'guest_change_request',
        ],
        'limits' => $limits,
        'pagination' => [
            'default_limit' => 50,
            'max_limit' => 500,
            'default_max_bytes' => AI_DEFAULT_RESPONSE_MAX_BYTES,
            'max_response_bytes' => AI_MAX_RESPONSE_MAX_BYTES,
        ],
        'error_format' => [
            'ok' => false,
            'code' => 'string_machine_code',
            'error' => 'string_human_message',
            'optional_fields' => ['field', 'errors', 'warnings', 'allowed', 'conflicts', 'dangerous_actions', 'requires_confirmation', 'version', 'retry_after'],
        ],
        'operation_types' => ['create', 'update', 'copy', 'delete'],
        'operation_aliases' => ['action' => 'Optional alias for type (create|update|copy|delete)'],
        'endpoints' => [
            'discovery' => ['method' => 'GET', 'params' => [], 'auth' => 'public'],
            'openapi' => ['method' => 'GET', 'params' => [], 'auth' => 'public'],
            'llms_txt' => ['method' => 'GET', 'params' => [], 'auth' => 'public'],
            'manifest' => ['method' => 'GET', 'params' => ['include_schemas?']],
            'bootstrap' => ['method' => 'GET', 'params' => ['include_schemas?'], 'auth' => 'read', 'mutates' => false],
            'resources' => ['method' => 'GET', 'params' => ['resource?', 'include_examples?']],
            'search' => ['method' => 'GET', 'params' => ['q|search', 'resources?', 'limit_per_resource?'], 'auth' => 'read', 'mutates' => false],
            'context' => ['method' => 'GET', 'params' => ['resource', 'id|file'], 'auth' => 'read', 'mutates' => false],
            'list' => ['method' => 'GET', 'params' => ['resource', 'search?', 'filter?', 'filter_key?', 'filter_value?', 'filter_values?', 'sort?', 'fields?', 'limit?', 'offset?', 'max_bytes?', 'decode?']],
            'get' => ['method' => 'GET', 'params' => ['resource', 'id|ids|file|world|path', 'fields?', 'summary_only?', 'include_references?', 'include_entities?', 'include_minimap?', 'target?', 'x?', 'y?']],
            'references' => ['method' => 'GET', 'params' => ['resource? & id?', 'source? & search?', 'limit?', 'offset?', 'max_bytes?']],
            'history' => ['method' => 'GET', 'params' => ['resource?', 'id?', 'limit?', 'offset?']],
            'request' => ['method' => 'GET', 'params' => ['id'], 'auth' => 'read', 'mutates' => false],
            'request_reply' => ['method' => 'POST', 'body' => ['id', 'body'], 'auth' => 'create|update', 'mutates' => 'sqlite_change_requests_only'],
            'request_withdraw' => ['method' => 'POST', 'body' => ['id'], 'auth' => 'update|delete', 'mutates' => 'sqlite_change_requests_only'],
            'chat_status' => ['method' => 'GET', 'params' => [], 'auth' => 'read', 'mutates' => false],
            'chat' => ['method' => 'POST', 'body' => ['messages' => '[{role: user|assistant, content}], editor?, page?'], 'auth' => 'session', 'mutates' => 'change_requests_only_via_bound_guest'],
            'ai_chat_settings' => ['method' => 'GET', 'params' => [], 'auth' => 'admin'],
            'ai_chat_settings_save' => ['method' => 'POST', 'body' => ['api_key?', 'base_url?', 'model?', 'clear_key?'], 'auth' => 'admin'],
            'ai_chat_probe' => ['method' => 'POST', 'body' => [], 'auth' => 'admin', 'mutates' => 'settings_last_probe_only'],
            'ai_chat_bind_guest' => ['method' => 'POST', 'body' => [], 'auth' => 'admin', 'mutates' => 'guest+token'],
            'ai_chat_unbind_guest' => ['method' => 'POST', 'body' => [], 'auth' => 'admin', 'mutates' => 'token_revoke'],
            'scenario_guide' => ['method' => 'GET', 'params' => ['section?'], 'auth' => 'read', 'mutates' => false],
            'placement_check' => ['method' => 'GET|POST', 'params' => ['kind', 'world_id|path', 'px|tile|x & y|tile_x & tile_y', 'radius?', 'id?'], 'auth' => 'read', 'mutates' => false],
            'check_points' => ['method' => 'GET|POST', 'params' => ['points[≤200]', 'world_id?|path?'], 'auth' => 'read', 'mutates' => false],
            'audit_world_positions' => ['method' => 'GET|POST', 'params' => ['world_id'], 'auth' => 'read', 'mutates' => false],
            'analyze' => ['method' => 'GET', 'params' => ['resource=scenarios|maps', 'id?|file?|world?|path?', 'source=dungeons|items|quest_bots?', 'target?', 'structure_kind?', 'x?', 'y?', 'radius?', 'search?', 'compact?'], 'auth' => 'read', 'mutates' => false],
            'map_screenshot' => ['method' => 'GET', 'params' => ['world|world_id|path', 'mode=hybrid|visual|schematic?', 'target?', 'format=json|png?', 'x?', 'y?', 'radius?', 'width?', 'height?', 'highlight_x?', 'highlight_y?'], 'auth' => 'read', 'mutates' => false],
            'similar' => ['method' => 'GET', 'params' => ['resource', 'name|q', 'limit?'], 'auth' => 'read', 'mutates' => false],
            'validate' => ['method' => 'POST', 'body' => ['operations' => 'array<op>'], 'mutates' => false],
            'preview' => ['method' => 'POST', 'body' => ['operations' => 'array<op>'], 'mutates' => false],
            'apply_patch' => ['method' => 'POST', 'body' => ['resource', 'id|filename', 'patch_json', 'data?', 'baseHash?', 'expected_before?'], 'auth' => 'read', 'mutates' => false],
            'propose' => ['method' => 'POST', 'body' => ['message', 'nickname?', 'operations', 'confirm_dangerous?', 'idempotency_key?', 'request_id?', 'version?'], 'mutates' => 'sqlite_change_requests_only'],
        ],
        'temp_id_convention' => [
            'min' => GUEST_TEMP_ID_BASE,
            'max' => GUEST_TEMP_ID_MAX,
            'auto_assign_when_omitted' => true,
            'symbolic_refs' => true,
            'note' => 'Database create/copy operations can declare "ref": "my_alias" and reference it anywhere in the same batch as "$my_alias" (in FK columns, DSL strings like "[$my_ore/3]", or JSON payloads). Explicit numeric tempId (2000000000..2000999999) or auto-assignment also remain fully supported.',
        ],
        'recommended_workflow' => [
            'bootstrap' => 'Initialize once per connection with GET action=bootstrap (REST), MCP bootstrap_editor, or resource mrpg://bootstrap. Returns live role, scopes, permitted resources, limits and compact task workflows without fetching every schema.',
            'orient' => 'Orient in 1 call via GET action=search&q=<term> (cross-resource search) and GET action=context&resource=worlds|quests|items|bots_info&id=<id> (complete related snapshot).',
            'content_quality' => 'For every create/edit, read bootstrap.content_quality_framework and apply only relevant checks for the changed domains: purpose, duplicates, dependencies/reachability, quest semantics, scenario control flow, map placement and runtime text. Use current guide/server semantics; validate/preview alone does not prove content quality.',
            'balance_analysis' => 'For gameplay/economy tuning, read bootstrap.balance_framework and use MCP prompt balance_mrpg_content. Verify current runtime mechanics and live baselines, trace the relevant acquisition/consumption graph, normalize effective time/value, model combat only when relevant, propagate downstream effects, assess sensitivity and report confidence. Never treat validate/preview as proof of balance.',
            'scenario_authoring' => 'Before writing a scenario read GET action=scenario_guide (runtime semantics, component catalogue, patterns, pitfalls, annotated example files and live DB scenarios); analyze a DB scenario with GET action=analyze&resource=scenarios&source=dungeons|items|quest_bots&id=<id>.',
            'scenario_design' => 'For new or redesigned scenarios, read bootstrap.scenario_design_framework and guide section experience_design. Write a player-experience brief, compare 2–3 closest examples by player verb and encounter structure, select one archetype plus at most two supporting mechanics, vary a meaningful dimension where appropriate, use only registered components/fields, then iteratively analyze and resolve errors/design_hints before validate/preview.',
            'analyze' => 'Inspect scenarios (GET action=analyze&resource=scenarios[&id=file.json]) and world maps (GET action=analyze&resource=maps&world=<id> + GET action=map_screenshot&world=<id>&target=overview) before authoring.',
            'similar' => 'Before creating any object, find likely duplicates: GET api/ai.php?action=similar&resource=<resource>&name=<Name>. A create operation also returns warning similar_records_found when similar rows exist.',
            'read' => 'Read one or multiple records in one call: GET action=get&resource=<res>&id=<id> or &ids=1,2,3 (with include_references=1; for scenarios keep sha256 as baseHash).',
            'verify' => 'Apply patch_json server-side without writing: POST action=apply_patch {resource, id|filename, patch_json, baseHash?}. It returns before/after/diff plus the same errors action=propose would produce.',
            'submit' => 'Validate -> preview -> propose (using ref/"$alias" to link new rows in one batch). Track admin feedback, reply, revise, or withdraw pending requests via GET action=request / POST action=request_reply / POST action=request_withdraw.',
        ],
        'resources_summary' => array_map(static fn(array $r): array => [
            'kind' => $r['kind'],
            'title' => $r['title'],
            'pk' => $r['pk'],
            'permissions' => $r['permissions'],
        ], $resources),
        'lookup_sources' => $lookupsAllowed,
    ];

    if ($includeSchemas) {
        $manifest['resources'] = $resources;
    }

    if ($includeDomainSchemas && $scenarioAware) {
        $manifest['scenario_schema'] = ai_schema_scenario_definitions();
    }
    if ($includeDomainSchemas && isset($resources['maps'])) {
        $manifest['map_schema'] = ai_schema_map_definitions();
    }

    return $manifest;
}

/**
 * Compact, permission-aware initialization contract for an AI authoring session.
 * The bootstrap is deliberately deterministic and cheap: no full schemas, corpus scans,
 * map parsing or database reads are performed here.
 *
 * @return array<string, mixed>
 */
function ai_build_bootstrap(
    string $role,
    ?array $account,
    array $limits,
    ?array $guestPages = null,
    bool $includeSchemas = false
): array {
    $manifest = ai_build_manifest($role, $account, $limits, $guestPages, $includeSchemas, $includeSchemas);
    $resourceKeys = array_keys($manifest['resources_summary'] ?? []);
    $resourceSet = array_fill_keys($resourceKeys, true);
    $scopes = array_values(array_filter(
        is_array($manifest['auth']['token_scopes'] ?? null) ? $manifest['auth']['token_scopes'] : [],
        'is_string'
    ));
    // A resource is writable only when its ACL allows proposals and the session
    // holds at least one write scope; the submission handler still enforces the
    // exact scope required by each operation.
    $canProposeScope = array_intersect(['create', 'update', 'delete'], $scopes) !== [];
    $writableResources = [];
    foreach ($manifest['resources_summary'] ?? [] as $key => $resource) {
        $permission = is_array($resource['permissions'] ?? null) ? $resource['permissions'] : [];
        if ($canProposeScope && !empty($permission['propose'])) {
            $writableResources[] = (string)$key;
        }
    }
    sort($writableResources, SORT_STRING);
    $canSubmitChangeRequests = $writableResources !== [];
    $canRead = in_array('read', $scopes, true);
    $scenarioEnabled = isset($resourceSet['scenarios'])
        || isset($resourceSet['items'])
        || isset($resourceSet['dungeons'])
        || isset($resourceSet['quest_bots']);
    $mapEnabled = isset($resourceSet['maps']);
    $hasItems = isset($resourceSet['items']);
    $hasQuests = isset($resourceSet['quests']);
    $hasBots = isset($resourceSet['bots_info']) || isset($resourceSet['bots_mobs']) || isset($resourceSet['bots_npc']);
    $hasEconomy = $hasItems || isset($resourceSet['crafts']) || isset($resourceSet['warehouses']) || isset($resourceSet['nodes_collecting']);
    $balanceEnabled = $hasEconomy || $hasQuests || $hasBots
        || isset($resourceSet['quest_bots']) || isset($resourceSet['dungeons']);
    $balanceResources = array_values(array_intersect($resourceKeys, [
        'items', 'bots_mobs', 'bots_info', 'bots_npc', 'quests', 'quest_bots',
        'crafts', 'warehouses', 'nodes_collecting', 'dungeons', 'worlds',
        'aethers', 'quest_boards', 'quest_board_links', 'scenarios',
        'attributes', 'skills', 'maps',
    ]));

    $workflows = [
        'general' => [
            'purpose' => 'Inspect existing content and make a minimal, evidence-backed change.',
            'steps' => ['search_editor', 'get_schema(resource)', 'get_record or get_context', 'find_similar when creating', 'validate_operations', 'preview_operations', 'propose_changes when requested and permitted'],
            'quality' => ['Treat live data and resource schemas as the source of truth.', 'Inspect references and dependencies before changing linked content.', 'Keep one coherent task batch; do not load unrelated resources.'],
        ],
        'create' => [
            'purpose' => 'Create compatible content without duplicating existing records.',
            'steps' => ['get_schema(target)', 'search_editor(target)', 'find_similar(target,name)', 'get_context when relationships matter', 'draft one dependency-aware batch using ref/$alias', 'validate_operations', 'preview_operations', 'propose_changes when requested and permitted'],
            'quality' => [
                'Use content_quality_framework as the shared authoring gate and apply only domains touched by this change.',
                'Use required fields, enums and examples from the live schema; verify runtime limits and semantics against current server code where relevant.',
                'Reuse naming, progression and relationship conventions. Check duplicates by purpose and behavior, not name alone.',
                'Trace the relevant producer -> record -> consumer or unlock path; avoid orphan records, unreachable ingredients and duplicate functionality.',
                'Never invent persistent IDs; use symbolic refs for linked records created in the same atomic batch.',
                'When coordinates or world placement matter, use analyze_map, screenshots and placement_check/check_points; never infer coordinates from a minimap alone.',
                'Check dialogue, placeholders and numeric statements against actual objectives, rewards and runtime-supported tokens.',
            ],
        ],
        'edit' => [
            'purpose' => 'Edit existing content while preserving unrelated data.',
            'steps' => ['get_record(include_references=true)', 'get_schema(target)', 'inspect dependent records', 'draft minimal patch_json', 'apply_patch', 'validate_operations', 'preview_operations', 'propose_changes when requested and permitted'],
            'quality' => [
                'Read the latest record and inbound/outbound references before editing; preserve unspecified fields and dependent behavior.',
                'Prefer RFC 7396 patch_json over replacing nested JSON documents.',
                'Apply only relevant content-quality and balance checks for affected domains; do not run unrelated full audits.',
                'Keep scenario sha256 as baseHash and DB expected_before values where applicable.',
                'On a version/hash conflict, re-read and rebuild; never blindly retry.',
            ],
        ],
        'balance' => [
            'purpose' => 'Produce an evidence-backed balance diagnosis and minimal change set from live MRPG data and verified runtime mechanics.',
            'steps' => [
                'confirm target, progression band, player role/party size, desired outcome, approved constraints and data freshness',
                'get_schema for relevant resources; read targets and a representative like-for-like cohort with list_records, get_record and get_context',
                'verify exact server formulas, configuration, rounding, caps, stacking and special cases against the current runtime source/model; cite version and source locations',
                'when shared economy/balance tuning settings are in scope, use the tuning_framework MCP tools (tuning_report, tuning_solve simulate/solve, tuning_content) instead of recomputing combat from raw coefficients',
                'map the affected acquisition and reward graph: drops, gathering, fishing, boxes, scenarios, quests, crafts, vendors, conversions, sinks and unlock dependencies',
                'normalize relevant costs and outputs into an explicit common unit (effective player time or verified currency value) at the correct source/player level',
                'for combat, evaluate representative player builds/classes and neighboring levels, party sizes, kill time, incoming threat, sustain, crowd/AoE, spawn density and respawn',
                'propagate each proposed change through every affected subsystem; recalculate until stable when a trusted model is available, otherwise report the dependency sweep as unverified',
                'run bounded sensitivity checks for uncertain rates/assumptions; separate robust conclusions from threshold-sensitive ones',
                'draft the smallest field-owned delta set with before/after metrics, side effects, confidence and unresolved evidence gaps',
                'validate_operations and preview_operations; review warnings and exact diff (validation is not proof of balance)',
            ],
            'quality' => [
                'Do not choose values by intuition or raw number similarity. Every proposed numeric value needs a baseline, unit, formula and evidence trail.',
                'Separate verified runtime facts, live DB facts, observed measurements, model estimates, assumptions and unknowns. Never present an estimate as measured behavior.',
                'Compare like-for-like records and cohorts by level, tier, role, source, party size and progression stage; state sample size and outliers.',
                'Account for expected chance, quantity, cycle time, travel/respawn limits, competition, multipliers, output quantity, conversion and per-player reward rules as the actual implementation defines them.',
                'Inspect both acquisition and consumption: recipe inputs/outputs/fees, alternate sources, shop buy/sell paths, rewards, boxes, sinks and repeatable loops. Avoid double-counting a shared source or reward.',
                'For combat, model effective player builds and actual mob attributes/behavior; do not assume normal, boss, quest and scenario mobs share the same scaling rules.',
                'Respect explicit owner-approved constraints and frozen decisions. Archived reports and workspace notes are context, not approval; unresolved conflicts require the owner rather than an invented compromise.',
                'Do not assume chance fields are percentages, box weights are normalized, bonuses stack additively, or rounding is conventional; verify each behavior in current code.',
                'Assign each proposed field to one change owner, coalesce duplicate operations and preserve all unrelated data.',
                'Do not claim convergence, simulation or test coverage unless the corresponding executable model/check actually ran successfully.',
                'Do not submit a balance change until the user asked for the change.',
            ],
        ],
    ];
    if ($scenarioEnabled) {
        $workflows['scenario'] = [
            'purpose' => 'Create or revise a runtime-compatible scenario blueprint.',
            'steps' => ['get_scenario_guide(section=runtime|logic|components|patterns|pitfalls)', 'read target scenario or owning DB record', 'analyze_scenario', 'get_schema for linked DB resources', 'draft steps/events/links', 'validate_operations', 'preview_operations', 'propose_changes when requested and permitted'],
            'quality' => [
                'Read scenario_design_framework and guide section experience_design before designing a new scenario; define a distinct player promise, primary verb, core loop and signature mechanic.',
                'Compare two or three closest examples by player verb and encounter structure; avoid a renamed copy and vary a meaningful design dimension when the task allows it.',
                'Use only components, fields, aliases and features exposed by the live scenario schema/guide and matching server runtime.',
                'Treat every on_* event block as an independent run with its own steps, variables, tags, actors and triggers.',
                'Design the step/link graph before filling components; every wait, loop, objective and branch needs a valid success/failure/timeout route.',
                'Use call_step_id for reusable phase steps: the called step runs once, then the run continues with the caller\'s own successor. An explicit link, timeout_step_id or goto inside the phase leaves it without returning; recursive calls are refused by the server.',
                'Keep mob tags and actor tags separate; create each tag in the same run before reading it; check tagged wave counts against spawned counts.',
                'Use sequential + execution_time for ordered cutscenes; distinguish tick-based execution_time/delay from second-based wait durations and timeouts.',
                'Weapon fire must be disabled explicitly for the whole cutscene (the server never does it by itself): open it with character_restrictions (movement_disabled true, fire_disabled true), keep fire_disabled true for every shot, and clear all flags (fire_disabled false) at the end and on every exit.',
                'In dodge phases, disable damage on the mob with mob_control (invulnerable "true"), let telegraphed mob_attack areas with prepare be the only player damage (the outline plus jittering projectile fill show the exact hit zone), and restore invulnerable "false" on every phase exit.',
                'Keep step IDs, link targets, trigger scopes and referenced DB IDs consistent. Resolve analyzer errors and review every design_hint/warning.',
            ],
        ];
    }
    if ($mapEnabled) {
        $workflows['map_placement'] = [
            'purpose' => 'Place objects using actual map geometry and server-aware checks.',
            'steps' => ['get_context(resource=worlds,id=...)', 'analyze_map(compact=true)', 'get_map_screenshot(target=overview or focused region)', 'placement_check or check_points', 'validate_operations', 'preview_operations'],
            'quality' => [
                'Use world-pixel coordinates and schema-specific coordinate fields.',
                'Inspect a focused screenshot as well as structural map analysis.',
                'Run placement_check/check_points for each proposed point and audit_world_positions for a batch when available.',
                'Check collision, standability, spacing, world ownership and nearby entities before proposing positions.',
            ],
        ];
    }
    $profiles = [
        'content' => ['resources' => array_values(array_intersect($resourceKeys, ['items', 'quests', 'bots_info', 'bots_npc', 'bots_mobs', 'crafts', 'warehouses', 'nodes_collecting', 'aethers', 'dungeons', 'scenarios'])), 'workflow' => 'create'],
        'balance' => ['resources' => $balanceResources, 'workflow' => $balanceEnabled ? 'balance' : null],
        'scenario' => ['resources' => array_values(array_intersect($resourceKeys, ['scenarios', 'items', 'quests', 'bots_info', 'bots_npc', 'bots_mobs', 'dungeons'])), 'workflow' => $scenarioEnabled ? 'scenario' : null],
        'map' => ['resources' => $mapEnabled ? ['maps'] : [], 'workflow' => $mapEnabled ? 'map_placement' : null],
    ];

    return [
        'ok' => true,
        'bootstrap_version' => '2.1',
        'contract' => [
            'initialized' => true,
            'include_schemas' => $includeSchemas,
            'resources_are_permission_filtered' => true,
            'writable_resources_are_operation_scoped' => true,
            'direct_mutations' => false,
        ],
        'ready' => true,
        'session' => [
            'role' => $manifest['auth']['role'] ?? $role,
            'auth_method' => $manifest['auth']['auth_method'] ?? 'unknown',
            'scopes' => $scopes,
            'granted_pages' => $manifest['auth']['granted_pages'] ?? [],
            'available_resources' => $resourceKeys,
            'writable_resources' => $writableResources,
            'can_submit_change_requests' => $canSubmitChangeRequests,
            'direct_db_writes_allowed' => false,
            'limits' => $manifest['limits'] ?? $limits,
        ],
        'manifest' => $manifest,
        'capabilities' => [
            'content_authoring' => $hasItems || $hasQuests || $hasBots,
            'content_quality' => $hasItems || $hasQuests || $hasBots || $scenarioEnabled || $mapEnabled,
            'balance_analysis' => $hasEconomy || $hasQuests || $hasBots,
            'tuning_tools' => isset($resourceSet['balance'], $resourceSet['economy']),
            'scenario_authoring' => $scenarioEnabled,
            'scenario_design_quality' => $scenarioEnabled,
            'map_analysis' => $mapEnabled,
            'search' => $canRead,
            'safe_preview' => $canRead,
            'change_request_submission' => $canSubmitChangeRequests,
        ],
        'task_profiles' => $profiles,
        'workflows' => $workflows,
        'content_quality_framework' => [
            'version' => '1.0',
            'available' => $hasItems || $hasQuests || $hasBots || $scenarioEnabled || $mapEnabled,
            'trigger' => 'Apply to every content create/edit, but run only checks relevant to the touched resource and its actual dependencies. Do not expand a focused task into a full-game audit.',
            'principle' => 'Content must be runtime-compatible, reachable in progression, connected to a meaningful source and/or use, coherent with neighboring content, and understandable to players; API acceptance alone is insufficient.',
            'authority' => [
                'live_data' => 'Use current Editor Studio schemas, records, references, cookbook and scenario guide. Treat archive reports, dumps and older plans as examples, not current truth.',
                'runtime' => 'Verify behavior, field limits, text tokens, task semantics, coordinates and timing against the current matching server source. API validate/preview does not prove all runtime or presentation behavior.',
                'owner_rules' => 'Explicit owner-approved constraints are authoritative; archived proposals and pending changes are not approval.',
            ],
            'domains' => [
                'core_content' => array_values(array_intersect($resourceKeys, ['items', 'attributes', 'skills', 'bots_info', 'bots_mobs', 'bots_npc', 'crafts', 'warehouses', 'nodes_collecting', 'worlds', 'aethers'])),
                'quests' => array_values(array_intersect($resourceKeys, ['quests', 'quest_bots', 'quest_boards', 'quest_board_links', 'items', 'bots_info', 'bots_npc', 'bots_mobs', 'worlds', 'scenarios'])),
                'scenarios' => array_values(array_intersect($resourceKeys, ['scenarios', 'items', 'quest_bots', 'dungeons', 'quests', 'bots_info', 'bots_mobs', 'worlds'])),
                'world_placement' => $mapEnabled ? ['maps'] : [],
            ],
            'pipeline' => [
                'scope_and_baseline' => 'Define player-facing purpose, target progression/role, world and runtime host. Search existing content, find similar records, inspect the closest working examples and get_context for the target plus relevant dependencies.',
                'resource_contract' => 'Load only target schemas and needed references. Verify required fields, enum pairs, JSON formats, foreign keys, display/storage limits and runtime semantics from current sources; do not assume API validation covers every constraint.',
                'dependency_graph' => 'Trace the relevant producer -> content -> consumer/unlock path: sources, recipes, shops, quests, scenarios, rewards, item effects, mob/NPC references and world entry points. Identify missing links, circular paths, duplicates and orphan records.',
                'items_and_crafting' => 'For items, state their gameplay role and a valid acquisition path plus intended consumer/use where applicable. For crafts, recursively verify ingredient reachability at the intended progression stage, positive inputs/outputs and absence of self-recipes or cycles.',
                'quest_integrity' => 'Verify quest acquisition via NPC giver, board, prerequisite or intentional scenario route; continuous step order; valid NPC/world references; required action:true dialogue lines for task progression; task targets and required items reachable before use; correct hand-in semantics; and reward handoff. Compare objective quantities and targets with dialogue/completion text and inspect same-step NPC ordering for skipped tasks or rewards.',
                'scenario_integrity' => 'Resolve the host first (dungeon base run, item on_* block, quest-bot on_* block or scenario file). Treat each on_* block as an isolated run; design the graph before components; validate links, exits, waits, timeouts, loops, IDs, mob/actor tags and trigger targets against the live guide. Use call_step_id for reusable phases; keep the called step without a link so the run returns to the caller\'s successor.',
                'world_placement' => 'For every relevant position, inspect analyze_map and a focused screenshot; use placement_check/check_points and nearest valid points. Use resource-specific coordinate columns and the correct world; run bulk position audits when available.',
                'dialogue_and_text' => 'Check spelling, punctuation, formatting, supported placeholders/tokens, name/description limits and intentional lore/proper nouns against current runtime rules. Ensure every stated count, item, NPC, location and reward matches the structured objective.',
                'final_gate' => 'Run relevant analyzers (especially analyze_scenario for scenario data), resolve errors and design_hints, review warnings manually, then validate_operations and preview_operations and inspect the exact dependency-aware diff.',
            ],
            'acceptance_checks' => [
                'no_unintended_duplicates' => 'Search and similar-record checks found no unintended duplicate by name, role, effect or behavior.',
                'references_and_reachability' => 'All referenced records exist; required resources are reachable before use; unlock and acquisition paths connect to the intended progression.',
                'purpose_and_consumers' => 'New items, mobs, NPCs, recipes and world entities have a stated gameplay purpose and are connected to the appropriate source, consumer, encounter or progression path.',
                'quest_consistency' => 'Quest giver/board/prerequisite, ordered steps, actionable dialogue, task targets, required-item availability, quantities, reward handoff and completion text agree.',
                'scenario_control_flow' => 'Correct host/event block, all links and trigger targets valid, waits/loops have exits, tags resolve in-run, and success/failure endings are intentional.',
                'world_positions' => 'Every new or changed position is checked against the correct world geometry and nearby entities.',
                'text_contract' => 'Text uses runtime-supported tokens/placeholders and matches actual structured content; limits come from current runtime/owner rules, not assumptions.',
                'runtime_and_preview' => 'Analyzer errors are zero, every design_hint/warning is resolved or explicitly justified, validation succeeds, and preview diff contains only intended changes.',
            ],
            'required_result' => [
                'purpose_and_scope' => 'What player-facing purpose the content serves and which progression/world/host it targets.',
                'dependencies' => 'Created/changed records, inbound/outbound references, source/consumer and prerequisite links.',
                'quality_review' => 'Duplicate, reachability, quest/scenario/map and text checks relevant to the task, with findings and evidence.',
                'verification' => 'Actual analyzers, validation and preview performed; unresolved warnings and assumptions are explicit.',
            ],
            'non_goals' => [
                'Do not copy archive records, numeric values or owner-specific naming/length rules into live content without verification.',
                'Do not scan unrelated resources or run every domain check for a change that does not affect that domain.',
                'Do not treat successful API validate/preview as proof of progression, quest playability, scenario correctness, map placement or narrative quality.',
                'Do not propose or submit changes beyond the requested scope.',
            ],
        ],
        'scenario_design_framework' => [
            'version' => '1.0',
            'available' => $scenarioEnabled,
            'principle' => 'Design a distinct player experience from verified runtime mechanics. Variety comes from player verbs, decisions, spatial objectives, encounter rhythm and consequences—not from increasing component count.',
            'entrypoints' => [
                'guide' => 'get_scenario_guide(section=experience_design|patterns|examples|components|pitfalls)',
                'design_prompt' => 'design_mrp_scenario',
                'analysis' => 'analyze_scenario',
            ],
            'resources' => array_values(array_intersect($resourceKeys, ['scenarios', 'dungeons', 'items', 'quest_bots', 'worlds', 'quests', 'bots_info', 'bots_mobs', 'maps'])),
            'required_brief' => ['player_promise', 'host_and_audience', 'primary_player_verb', 'core_loop', 'signature_mechanic', 'agency_and_consequence', 'pacing', 'failure_and_recovery'],
            'design_policy' => [
                'Choose one primary archetype and at most one or two supporting mechanics; scale complexity to the requested scenario.',
                'Compare two or three closest examples by player verb and encounter structure. Reuse verified techniques, not whole step sequences.',
                'Prefer an underused player verb or encounter shape when it fits the goal; do not force variety when the user explicitly requests a known format.',
                'Choices, random branches and rank endings must create meaningful, bounded and completable outcomes.',
                'Boss phases must change player counterplay, not only enemy count, power or text; telegraph area attacks and provide a response window.',
                'Use actors, world objectives, map geometry and triggers only when they materially support the experience.',
            ],
            'diversity_axes' => ['primary_player_verb', 'pacing', 'agency', 'encounter_shape', 'character_roles', 'world_use', 'resolution', 'replayability'],
            'safety_gate' => [
                'Use only component types, fields, trigger events, expression functions and host behavior in the live scenario guide/schema.',
                'Resolve host and independent on_* run scopes before drafting; never create cross-block links or share tags/variables across runs.',
                'Plan all step IDs, link targets, branch exits, timeout behavior, variable writes/reads and tag creation before writing components.',
                'Require an explicit path for success, failure/timeout and completion; every loop must take time and have a terminating route.',
                'Run analyze_scenario after drafting and after structural revisions. Fix every error; resolve or justify every design_hint before final validation.',
                'Run validate_operations and preview_operations on the final batch; inspect warnings and the exact diff.',
                'Report zero analyzer errors only when the final analyzer result actually contains zero errors.',
            ],
            'non_goals' => [
                'Do not invent unsupported components or fields.',
                'Do not maximize novelty or component count at the cost of coherence, stability or task scope.',
                'Do not claim an analyzer proves that a scenario is enjoyable; distinguish runtime verification from design judgment.',
            ],
        ],
        'tuning_framework' => [
            'available' => isset($resourceSet['balance'], $resourceSet['economy']),
            'guide' => 'editor-studio/docs/AI_BALANCE_GUIDE.md',
            'tools' => ['tuning_read', 'tuning_report', 'tuning_content', 'tuning_solve'],
            'workflow' => 'tuning_report (check stale) → hypothesis → tuning_solve mode=simulate with candidate changes → tuning_content for every affected item/mob/quest/craft → tuning_read action=propose as ONE change request → human approval → repeat tuning_report after approval. tuning_read action=help returns the live per-coordinate limit.',
            'ai_keys' => ['ctx.ttk', 'ctx.ttd', 'ctx.adds', 'ctx.gear_e', 'ctx.party_q', 'ctx.reward_mult', 'rewards.gold_k', 'rewards.reward_exponent', 'mobs.profiles'],
            'rules' => [
                'Values are storage units: x100 coefficients use 50 for 0.5; percents are integers. Whole numbers sent as 60.0 or "60" are accepted.',
                'Per-coordinate change is limited by verify.max_change percent of the current value (at least ±1 storage unit for integer settings).',
                'Maps (ctx.*) are sent as complete new values, never partial patches.',
                'Targets, curves, tolerance, limits and structure are closed to AI; never try to move the goalposts.',
                'Point-tune with a context/level filter in tuning_solve; violations in unrelated slices do not block a focused solve, and the response explains empty candidate lists.',
                'tuning_report accepts context/level filters for a bounded point-diagnosis slice; tuning_solve simulate returns before/after worst cells so hypotheses iterate against concrete slices, not one aggregate.',
                'Never claim an improvement without running tuning_solve mode=simulate or tuning_report on the proposed values.',
                'Full operational protocol (discovery chain, step-by-step flow, lever table, worked example): editor-studio/docs/AI_BALANCE_GUIDE.md — follow it for every tuning task.',
            ],
        ],
        'balance_framework' => [
            'version' => '1.1',
            'experience_balance' => [
                'goal' => 'Optimize the complete player journey, not isolated records. A balanced MRPG run should maintain understandable goals, fair challenge, meaningful rewards, smooth progression and useful choices from onboarding through endgame.',
                'progression_map' => [
                    'stages' => ['onboarding', 'early_game', 'mid_game', 'late_game', 'endgame'],
                    'rule' => 'Derive actual stage boundaries from verified live progression data and owner-approved targets. Do not invent universal level ranges. Include transition points and the first hours after each unlock.',
                    'cohorts' => 'Evaluate representative solo and party cohorts, available roles/builds, new/returning players where data permits, and both efficient and ordinary acquisition routes.',
                    'continuity' => 'Check adjacent stages for sudden increases in grind, power, cost, required knowledge, travel, failure penalty or reward value. Detect dead zones where progress stalls and skips where a stage becomes irrelevant.',
                ],
                'player_journey_checks' => [
                    'onboarding' => 'Verify that new players can discover their next objective, acquire required starter tools, understand core loops and reach the first meaningful reward without hidden prerequisites.',
                    'goal_clarity' => 'Each progression gate must communicate what is needed, where it comes from and a viable next action. Identify circular prerequisites and inaccessible content.',
                    'pacing' => 'Measure effective play time between meaningful milestones using verified rates and travel/competition assumptions. Flag unexplained grind spikes, idle waits and long stretches without a meaningful reward or decision.',
                    'challenge_curve' => 'Compare expected player power and survivability with encounter pressure at each stage. Difficulty should increase with player capability and introduce mechanics before punishing their absence.',
                    'reward_timing' => 'Rewards should arrive near the point where they are useful. Detect obsolete rewards, premature power spikes, excessive repeated rewards and gaps with no meaningful upgrades.',
                    'choice_and_agency' => 'Check that viable builds, roles, routes and professions offer meaningful trade-offs. Identify dominant options and choices that are only cosmetic or strictly inferior.',
                    'recovery_and_friction' => 'Assess death/retry costs, resource losses, repair/consumable burden, travel, queue/competition bottlenecks and recovery paths. Avoid punishing players so strongly that a single failure blocks further progress.',
                    'session_quality' => 'When measurements exist, analyze milestone completion per session, return points, repetitive loops and time spent waiting versus making decisions. Otherwise mark player-experience evidence as unavailable.',
                    'party_fairness' => 'Compare solo and party efficiency, scaling, reward distribution and role usefulness. Detect group size exploits and content that becomes inaccessible without a fixed party.',
                    'accessibility_of_routes' => 'Ensure each mandatory progression requirement has at least one reachable, practical source and reasonable alternatives where scarcity or competition can block it.',
                ],
                'difficulty_profile' => [
                    'dimensions' => ['damage_pressure', 'survivability', 'mechanic_complexity', 'execution_precision', 'resource_pressure', 'time_pressure', 'coordination', 'recovery_cost'],
                    'rule' => 'Do not collapse difficulty into a single power number. Explain which dimension creates challenge, whether it is signposted and what counterplay the player has.',
                    'encounters' => 'Evaluate trash groups, elite encounters, bosses, waves and scenario objectives separately. Include telegraph/readability, response windows, target access, arena constraints, crowd control and failure recovery according to verified runtime behavior.',
                    'spikes' => 'Compare each encounter with the preceding and following content in its progression band. Flag abrupt difficulty spikes and trivial encounters that erase the intended challenge.',
                ],
                'economy_and_effort' => [
                    'common_unit' => 'Use effective player minutes/hours at a named level/build/party size for acquisition and progression effort. Use currency only when the conversion is verified in the same live snapshot.',
                    'opportunity_cost' => 'Compare the best route and relevant alternatives, including travel, competition, failure probability, consumables, tool durability, craft fees and time opportunity cost when known.',
                    'inflation_and_sinks' => 'Trace currency creation and removal, repeatable vendor loops, price floors, conversion chains and whether new sources create excess supply.',
                    'resource_pressure' => 'Check whether gathering, fishing, drops, crafting and quest requirements compete for the same bottleneck resources and whether demand can exceed realistic supply.',
                    'exploits' => 'Search for repeatable loops, party splitting, alternate character transfers, reset abuse, low-risk/high-reward farms, duplicate reward paths and unintended stacking, only where supported by actual runtime rules.',
                ],
                'quality_objectives' => [
                    'fairness' => 'Comparable players facing comparable content should receive comparable opportunity and challenge; explain legitimate role/build differences.',
                    'viable_choices' => 'No build, role, profession or route should dominate all meaningful alternatives without an intentional and approved reason.',
                    'progression_continuity' => 'Every stage should have reachable next goals and rewards useful enough to motivate continued play.',
                    'content_variety' => 'Avoid turning the optimal progression path into one repetitive farm when several intended activities should remain viable.',
                    'long_term_health' => 'Endgame progression should preserve meaningful goals and economy participation without invalidating earlier systems.',
                ],
                'decision_policy' => [
                    'separate_facts' => 'Keep verified runtime facts, live records, measured player observations, modeled estimates, assumptions and unknowns visibly separate.',
                    'recommend_smallest_change' => 'Prefer the smallest coherent set of changes that fixes the identified experience issue; do not rebalance unrelated systems.',
                    'no_false_precision' => 'Do not call a value ideal or optimal unless the objective, data, constraints, uncertainty and comparison method are stated.',
                    'alternatives' => 'For material decisions compare at least a conservative option and a more ambitious option, describing expected benefits and risks.',
                    'confidence_gate' => 'Lower confidence when a key formula, sample, cohort or runtime mechanic is unavailable. Do not recommend irreversible or broad changes based on low-confidence estimates.',
                    'owner_control' => 'Never overwrite explicit owner-approved targets, exceptions or frozen balance decisions without a direct request.',
                ],
            ],
            'version_notes' => '1.1 extends numeric/economy balance into whole-journey experience quality, stage continuity, difficulty shape, route viability, player agency and recovery. Existing evidence-first requirements remain authoritative.',

            'available' => $balanceEnabled,
            'trigger' => 'Apply this framework to any create/edit that changes prices, power or stats, drop chances, quantities, rewards, respawn, unlock requirements or player time-to-obtain. Skip a full balance pass only for purely narrative/presentation edits with no gameplay or economy effect.',
            'principle' => 'Balance effective player outcomes and time/cost across the full reachable dependency graph, not isolated field values.',
            'authority' => [
                'constraints' => 'Explicit owner-approved constraints and frozen decisions are hard boundaries until the owner changes them; a pending proposal or archived note is not approval.',
                'mechanics' => 'Use the current executable server source and matching configuration/model for formulas, caps, rounding, stacking, tick timing and special cases. Record commit/version and file/function/line when available.',
                'live_state' => 'Use current Editor Studio schemas and records as the content source of truth. Treat dumps, cached reports and workspace snapshots as stale unless freshness is verified.',
                'measurements' => 'Keep observed player/production data distinct from calculated model output and from assumptions.',
            ],
            'mandatory_checks' => [
                'scope' => 'Define the exact target set, progression band, player role/build, party size, target outcome, exclusions and approved constraints.',
                'baseline' => 'Read current targets plus enough comparable records to establish a cohort; compare the same tier, level, role, source and acquisition stage. State sample size and outliers.',
                'mechanics' => 'Verify every mechanic that materially changes the result: formulas, source level versus player level, chance semantics, quantity, independent/shared rolls, caps, minimums, rounding, multipliers, stacking, respawn and per-player distribution.',
                'dependencies' => 'Trace only relevant paths, but trace them end-to-end: direct drops, nodes, fishing, boxes, scenarios, quests, crafts, vendors, conversions, sinks, unlocks and repeatable loops.',
                'normalization' => 'Use a stated common unit such as effective acquisition hours at a named level or a currency conversion that the current game actually supports. Never compare unlike currencies or raw prices without conversion.',
                'combat' => 'When combat is affected, compare representative class/build cohorts around the target level and relevant party sizes; account for gear, skills, sustain, effective HP, damage, kill time, incoming threat, mob behavior, crowd/AoE, spawn density and respawn.',
                'propagation' => 'Recalculate every downstream subsystem affected by a change. Detect cycles, oscillation and duplicated field ownership; do not stop after the first local adjustment.',
                'sensitivity' => 'Vary uncertain inputs over defensible ranges and report which conclusions remain stable and which depend on assumptions.',
            ],
            'domains' => [
                'sources' => array_values(array_intersect($resourceKeys, ['bots_mobs', 'nodes_collecting', 'items', 'scenarios', 'quests'])),
                'crafting' => array_values(array_intersect($resourceKeys, ['crafts', 'items'])),
                'trade' => array_values(array_intersect($resourceKeys, ['warehouses', 'items'])),
                'progression_and_rewards' => array_values(array_intersect($resourceKeys, ['quests', 'quest_bots', 'quest_boards', 'quest_board_links', 'dungeons', 'aethers', 'scenarios'])),
                'combat' => array_values(array_intersect($resourceKeys, ['bots_info', 'bots_mobs', 'items', 'dungeons', 'scenarios', 'worlds'])),
            ],
            'analysis_pipeline' => [
                'snapshot' => 'Capture one immutable live-data snapshot, ACL-visible resources, schema version, server-source revision and approved config revision; attach a timestamp/hash and reuse it across the analysis.',
                'source_yield' => 'Model every relevant source independently using actual output, chance semantics, quantity, cycle time, travel, spawn/respawn, competition and player/source level.',
                'value_and_prices' => 'Normalize obtainable outputs and costs into effective player time or verified currency value; derive comparable reference values from the same snapshot.',
                'crafts' => 'Resolve recipe inputs recursively to reachable sources; account for craft level, fees, batches, output quantity, alternate routes, loops and missing sources.',
                'trade_and_sinks' => 'Model vendor buy/sell paths, conversions, fees, currency sinks and repeatable buy-craft-sell loops; detect arbitrage and undercutting.',
                'progression_and_rewards' => 'Check unlock order, item source levels, quest requirements/rewards, per-player distribution and whether rewards remain meaningful at the level where inputs are obtainable.',
                'combat' => 'Use verified player builds and runtime mob behavior to calculate time-to-kill, threat, sustain, party/crowd effects, spawn capacity and reward value per participant.',
                'global_checks' => 'Run the relevant regression_invariants against one shared proposed state after all affected modules have produced their changes.',
                'converge_and_verify' => 'Recompute dependent modules in dependency order until no fields change; detect cycles/oscillation and run a separate deterministic final pass against the converged state.',
            ],
            'regression_invariants' => [
                'source_coverage' => 'Every required/craft/quest/shop item must have a reachable source or an explicit owner-approved exception; sources with zero consumers and orphan items are reported.',
                'recipe_integrity' => 'Ingredients must be obtainable at or below the craft level; reject self-recipes, cycles, missing sources, non-positive quantities and negative fees. Preserve intentionally retained recipes.',
                'tier_progression' => 'Compare craft time, fee, stat value and source level across adjacent tiers/classes using current owner-approved curves and tolerances; never invent thresholds.',
                'trade_arbitrage' => 'Check NPC buy/sell spreads, buy-parts -> craft -> sell paths, craft-vs-sell, conversion loops, auction floors and configured price relationships.',
                'reward_coverage' => 'At the level where required items are obtainable, verify quest and scenario reward value/quantity, repeatability and per-player distribution against current approved targets.',
                'stat_calibration' => 'Check attribute-to-value calibration, gear/module ordering, stat caps and whether stronger same-tier configurations are priced and acquired consistently.',
                'combat_targets' => 'Check intended solo/party cohorts, target kill-time/threat bands, mob-power progression, survival, boss/scenario scaling, spawn/respawn and loot value per participant.',
                'data_integrity' => 'Check duplicate recipes/names where relevant, broken references, unreachable or unused items, duplicate ownership of a field and malformed balance inputs.',
                'fixed_point' => 'After applying the complete proposed plan to an isolated snapshot, a full recomputation must emit zero additional changes; a separate final pass must reproduce the same normalized state.',
            ],
            'convergence' => 'If a trusted executable balance model exists, run the complete affected module chain against one shared proposed state until a full pass produces no further field changes; verify a repeatable fixed point and detect cycles. If no executable model is available, perform an explicit dependency sweep and mark mathematical convergence as not verified. API validate/preview checks schema and server rules, not economic balance.',
            'model_tooling' => 'Use one shared deterministic read-only entrypoint with modular source-yield, price/value, craft, trade, reward and combat analyzers instead of per-task scripts. Parse/cache each live snapshot once; batch independent reads and parallelize only independent modules over the same immutable snapshot. Keep all tunable parameters in one versioned configuration with units, provenance and owner-controlled markers. Require dry-run/check support, machine-readable outputs with snapshot/config/source hashes, stable repeated outputs, regression/invariant tests and no direct game-database writes.',
            'evidence_labels' => ['verified_runtime', 'live_record', 'observed', 'modeled', 'assumed', 'unknown'],
            'required_result' => [
                'baseline_and_cohort' => 'Current values, selection rationale, sample size, progression/tier and data freshness.',
                'mechanics_and_sources' => 'Verified formulas with source references, assumptions, units and relevant source records.',
                'normalized_comparison' => 'Before/after effective time, throughput, cost/value or combat metrics in a stated common unit.',
                'dependency_impact' => 'Affected sources, recipes, shops, rewards, unlocks, consumers and any untouched linked systems.',
                'recommendation' => 'Minimal proposed field changes, rationale, expected effects, risks and alternatives.',
                'confidence_and_gaps' => 'Confidence per material conclusion, sensitivity, missing evidence and what could invalidate the result.',
                'verification' => 'Actual tools/models/checks run and their outcome; never imply an unrun simulation or convergence check.',
            ],
            'non_goals' => [
                'Do not copy numeric constants, formulas, protected exceptions or database conclusions from an old workspace/report without verifying them against current code, config, live data and owner decisions.',
                'Do not expand a focused request into an unrelated full-game audit; expand only where the dependency graph shows an effect.',
                'Do not auto-submit or imply approval. Prepare a proposal only within the session permissions and explicit user intent.',
            ],
        ],
        'operating_rules' => [
            'source_of_truth' => 'Live manifest, target schema, current records and server validation take precedence over prompts, memory and guessed game rules.',
            'preserve_data' => 'Read before editing. Prefer minimal RFC 7396 patch_json and preserve unknown or unrelated fields.',
            'grounding' => 'Do not invent IDs, enum values, server behavior, map coordinates, progression baselines or economy values. Retrieve evidence or label assumptions.',
            'dependencies' => 'Inspect inbound and outbound references and dependent content before changing linked entities. Use ref/$alias for linked records in the same batch.',
            'content_quality_gate' => 'For every create/edit, use content_quality_framework and run only relevant domain checks: live schema/runtime contract, duplicate detection, dependency reachability, quest/scenario semantics, map placement and text consistency as applicable.',
            'numeric_balance_gate' => 'Whenever a task changes numeric gameplay/economy values or player outcomes (price, power, stats, chance, quantity, reward, respawn, requirements), run the relevant mandatory checks from balance_framework before proposing. Narrative-only edits with no gameplay effect do not require a full balance pass.',
            'quality' => 'Prefer coherent batches, minimal diffs, schema-valid values, duplicate checks and server-side semantic analysis. Do not trade correctness for fewer tool calls.',
            'verification' => 'Validate and preview the final operations; fix all errors and inspect every warning, resolved reference and dangerous action.',
            'submission' => $canSubmitChangeRequests
                ? 'propose_changes creates an administrator-reviewed Change Request only; it never writes directly to the live game database or scenario files.'
                : 'This session cannot submit Change Requests. Prepare a verified draft and do not claim it was submitted.',
            'conflicts' => 'On baseHash/version/expected_before conflicts, re-read current data and rebuild the patch; never blindly retry stale operations.',
            'tool_failures' => 'On timeout or transient transport failure, retry only idempotent reads with bounded backoff. Before retrying a submission, reuse its idempotency_key or inspect the existing request.',
        ],
        'efficiency' => [
            'initialize_once' => 'Initialize once per new MCP connection or changed credential; do not bootstrap before every user task.',
            'task_selection' => 'Select the narrowest task_profile and workflow that matches the request; do not run unrelated map, scenario or economy analysis.',
            'balance_depth' => 'Always perform the balance framework mandatory checks for affected domains; expand the graph only along real dependencies, and do not skip evidence checks to save tool calls.',
            'balance_reads' => 'Use filtered resource lists and batch known IDs; load full JSON only where formula/dependency fields require it, and reuse unchanged baseline/context reads.',
            'content_reads' => 'Search first, then load one target context and only linked records required for active quality gates; batch known IDs and do not repeat unchanged reads.',
            'schema_loading' => 'Keep include_schemas=false; fetch only get_schema for the target resources. Fetch a scenario-guide section only for scenario work.',
            'context_loading' => 'Search first, then use get_context for one entity or get_record(ids=[...]) for up to 50 known IDs. Avoid repeating reads whose source data has not changed.',
            'response_size' => 'Use field projection, filters, pagination and bounded max_bytes; request full records only when nested data is needed.',
            'write_cycle' => 'Use apply_patch for patch verification, then validate_operations and preview_operations on the final batch. Submit only after explicit user intent.',
        ],
        'next_step' => 'Choose the narrowest matching task profile, inspect live target data and produce an evidence-backed draft. Submission is available only when the session scopes and writable resources allow it.',
    ];
}

// ── Чтение, проекция и пагинация с контролем размера ──────────────────────────

/** Проверка и нормализация списка запрашиваемых колонок ресурса БД. */
function ai_resolve_select_fields(array $R, mixed $fields): array
{
    $pk = editor_identifier($R['pk'], 'pk');
    $allowedCols = array_values(array_unique(array_merge([$pk], $R['columns'])));
    if ($fields === null || $fields === '' || $fields === []) {
        return $allowedCols;
    }
    $allowedSet = array_flip($allowedCols);
    $requested = is_array($fields)
        ? $fields
        : array_values(array_filter(array_map('trim', explode(',', (string)$fields)), static fn(string $s): bool => $s !== ''));
    if ($requested === []) {
        return $allowedCols;
    }
    $valid = [$pk => true];
    foreach ($requested as $col) {
        if (!is_string($col) || !isset($allowedSet[$col])) {
            throw new CrInputError("Неизвестная колонка «{$col}» для ресурса «{$R['key']}».", 400, [
                'code' => 'unknown_field',
                'field' => (string)$col,
                'allowed' => $allowedCols,
            ]);
        }
        $valid[$col] = true;
    }
    return array_keys($valid);
}

/** Проекция одной записи БД по запрошенным полям (?fields=...). */
function ai_project_record_fields(array $row, array $R, mixed $fields): array
{
    if ($fields === null || $fields === '' || $fields === []) {
        return $row;
    }
    $cols = ai_resolve_select_fields($R, $fields);
    $out = [];
    foreach ($cols as $col) {
        if (array_key_exists($col, $row)) {
            $out[$col] = $row[$col];
        }
    }
    return $out;
}

/**
 * Единая пагинация и отсечение списка по бюджету max_bytes.
 * Гарантирует хотя бы 1 элемент при непустом срезе, чтобы offset всегда продвигался.
 */
function ai_paginate_slice(array $rows, int $total, int $limit, int $offset, int $maxBytes = AI_DEFAULT_RESPONSE_MAX_BYTES): array
{
    $budget = clamp_int($maxBytes, 4096, AI_MAX_RESPONSE_MAX_BYTES, AI_DEFAULT_RESPONSE_MAX_BYTES);
    $kept = [];
    $used = 2; // []
    $truncated = false;

    foreach ($rows as $row) {
        $encoded = json_encode($row, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
        $len = is_string($encoded) ? strlen($encoded) : 0;
        $nextUsed = $used + ($kept === [] ? 0 : 1) + $len;
        if ($kept !== [] && $nextUsed > $budget) {
            $truncated = true;
            break;
        }
        $kept[] = $row;
        $used = $nextUsed;
    }

    $count = count($kept);
    $hasMore = ($offset + $count) < $total;

    return [
        'rows' => $kept,
        'total' => $total,
        'limit' => $limit,
        'offset' => $offset,
        'has_more' => $hasMore,
        'next_offset' => $hasMore ? ($offset + $count) : null,
        'truncated' => $truncated,
        'max_bytes' => $budget,
        'bytes' => $used,
    ];
}

/** Безопасная выборка списка из БД с фильтрами и проекцией колонок. */
function ai_query_db_list(mysqli $db, array $R, array $opts): array
{
    $table = editor_identifier($R['table'], 'table');
    $pk = editor_identifier($R['pk'], 'pk');
    $allowedCols = array_values(array_unique(array_merge([$pk], $R['columns'])));
    $allowedSet = array_flip($allowedCols);

    $selectCols = ai_resolve_select_fields($R, $opts['fields'] ?? null);

    $where = [];
    $types = '';
    $params = [];

    $search = trim((string)($opts['search'] ?? ''));
    if ($search !== '' && !empty($R['search'])) {
        $like = '%' . $search . '%';
        $parts = [];
        foreach ($R['search'] as $col) {
            $colId = editor_identifier($col, 'column');
            $parts[] = "CAST(`$colId` AS CHAR) LIKE ?";
            $types .= 's';
            $params[] = $like;
        }
        $where[] = '(' . implode(' OR ', $parts) . ')';
    }

    $filters = $opts['filter'] ?? [];
    $allowedFilterOps = ['eq', 'ne', 'gt', 'gte', 'lt', 'lte', 'contains', 'prefix', 'like', 'in', 'is_null', 'not_null'];
    if (is_array($filters)) {
        foreach ($filters as $col => $val) {
            if (!is_string($col) || !isset($allowedSet[$col])) {
                $suggest = ai_schema_suggest_closest((string)$col, $allowedCols, 3);
                $errExtra = [
                    'code' => 'unknown_filter_field',
                    'field' => (string)$col,
                    'allowed' => $allowedCols,
                ];
                if ($suggest !== []) {
                    $errExtra['did_you_mean'] = $suggest;
                    $errExtra['hint'] = 'Возможно, вы имели в виду: ' . implode(', ', $suggest) . '.';
                }
                throw new CrInputError("Неизвестное поле фильтрации «{$col}» для ресурса «{$R['key']}».", 400, $errExtra);
            }
            $colId = editor_identifier($col, 'filter column');
            if ($val === null) {
                $where[] = "`$colId` IS NULL";
            } elseif (is_array($val) && ($val === [] || array_is_list($val))) {
                $vals = array_values($val);
                if ($vals === []) {
                    $where[] = '1 = 0';
                } else {
                    $placeholders = implode(', ', array_fill(0, count($vals), '?'));
                    $where[] = "`$colId` IN ($placeholders)";
                    foreach ($vals as $item) {
                        $types .= is_int($item) ? 'i' : 's';
                        $params[] = $item;
                    }
                }
            } elseif (is_array($val)) {
                // Объект операторов сравнения: {"gte": 5, "lte": 15, "contains": "Iron", "not_null": true}
                foreach ($val as $op => $opVal) {
                    $opKey = strtolower(trim((string)$op));
                    if (!in_array($opKey, $allowedFilterOps, true)) {
                        throw new CrInputError("Неизвестный оператор фильтрации «{$op}» для поля «{$col}».", 400, [
                            'code' => 'invalid_filter_operator',
                            'field' => $col,
                            'allowed' => $allowedFilterOps,
                            'did_you_mean' => ai_schema_suggest_closest($opKey, $allowedFilterOps, 3),
                        ]);
                    }
                    if ($opKey === 'is_null') {
                        $where[] = $opVal ? "`$colId` IS NULL" : "`$colId` IS NOT NULL";
                    } elseif ($opKey === 'not_null') {
                        $where[] = $opVal ? "`$colId` IS NOT NULL" : "`$colId` IS NULL";
                    } elseif ($opKey === 'in') {
                        if (!is_array($opVal) || $opVal === []) {
                            $where[] = '1 = 0';
                        } else {
                            $vals = array_values($opVal);
                            $placeholders = implode(', ', array_fill(0, count($vals), '?'));
                            $where[] = "`$colId` IN ($placeholders)";
                            foreach ($vals as $item) {
                                $types .= is_int($item) ? 'i' : 's';
                                $params[] = $item;
                            }
                        }
                    } elseif ($opKey === 'contains' || $opKey === 'prefix' || $opKey === 'like') {
                        $rawPat = (string)$opVal;
                        if ($opKey === 'prefix') {
                            $pat = $rawPat . '%';
                        } elseif ($opKey === 'like' && (str_contains($rawPat, '%') || str_contains($rawPat, '_'))) {
                            $pat = $rawPat;
                        } else {
                            $pat = '%' . $rawPat . '%';
                        }
                        $where[] = "CAST(`$colId` AS CHAR) LIKE ?";
                        $types .= 's';
                        $params[] = $pat;
                    } else {
                        $sqlOp = match ($opKey) {
                            'eq' => '=',
                            'ne' => '<>',
                            'gt' => '>',
                            'gte' => '>=',
                            'lt' => '<',
                            'lte' => '<=',
                        };
                        if ($opVal === null && ($opKey === 'eq' || $opKey === 'ne')) {
                            $where[] = $opKey === 'eq' ? "`$colId` IS NULL" : "`$colId` IS NOT NULL";
                        } else {
                            $where[] = "`$colId` {$sqlOp} ?";
                            if (is_bool($opVal)) {
                                $types .= 'i';
                                $params[] = $opVal ? 1 : 0;
                            } elseif (is_int($opVal)) {
                                $types .= 'i';
                                $params[] = $opVal;
                            } elseif (is_float($opVal)) {
                                $types .= 'd';
                                $params[] = $opVal;
                            } else {
                                $types .= 's';
                                $params[] = (string)$opVal;
                            }
                        }
                    }
                }
            } elseif (is_bool($val)) {
                $where[] = "`$colId` = ?";
                $types .= 'i';
                $params[] = $val ? 1 : 0;
            } elseif (is_int($val)) {
                $where[] = "`$colId` = ?";
                $types .= 'i';
                $params[] = $val;
            } else {
                $where[] = "`$colId` = ?";
                $types .= 's';
                $params[] = (string)$val;
            }
        }
    }

    $whereSql = $where ? ' WHERE ' . implode(' AND ', $where) : '';
    $colSql = implode(', ', array_map(static fn(string $c): string => '`' . editor_identifier($c, 'select') . '`', $selectCols));
    $order = $R['order'] ?? "`$pk` ASC";

    $sortRaw = $opts['sort'] ?? null;
    if (is_string($sortRaw) && trim($sortRaw) !== '') {
        $sortClauses = [];
        foreach (explode(',', $sortRaw) as $part) {
            $part = trim($part);
            if ($part === '') {
                continue;
            }
            $dir = 'ASC';
            $colName = $part;
            if (str_starts_with($part, '-')) {
                $dir = 'DESC';
                $colName = substr($part, 1);
            } elseif (str_starts_with($part, '+')) {
                $colName = substr($part, 1);
            } elseif (str_contains($part, ':')) {
                [$colName, $dirRaw] = explode(':', $part, 2);
                $dirLower = strtolower(trim($dirRaw));
                if (!in_array($dirLower, ['asc', 'desc'], true)) {
                    throw new CrInputError("Некорректное направление сортировки «{$dirRaw}» (используйте asc или desc).", 400, [
                        'code' => 'invalid_sort',
                        'field' => 'sort',
                        'allowed' => ['asc', 'desc'],
                    ]);
                }
                $dir = strtoupper($dirLower);
            }
            $colName = trim($colName);
            if (!isset($allowedSet[$colName])) {
                $suggest = ai_schema_suggest_closest($colName, $allowedCols, 3);
                $errExtra = [
                    'code' => 'unknown_sort_field',
                    'field' => 'sort',
                    'allowed' => $allowedCols,
                ];
                if ($suggest !== []) {
                    $errExtra['did_you_mean'] = $suggest;
                }
                throw new CrInputError("Неизвестное поле сортировки «{$colName}» для ресурса «{$R['key']}».", 400, $errExtra);
            }
            $sortClauses[] = '`' . editor_identifier($colName, 'sort column') . '` ' . $dir;
            if (count($sortClauses) >= 4) {
                break;
            }
        }
        if ($sortClauses !== []) {
            $order = implode(', ', $sortClauses);
        }
    }

    $limit = clamp_int($opts['limit'] ?? 50, 1, 500, 50);
    $offset = clamp_int($opts['offset'] ?? 0, 0, 10000000, 0);
    $skipCount = !empty($opts['skip_count']);
    $fetchLimit = $skipCount ? ($limit + 1) : $limit;

    $total = null;
    if (!$skipCount) {
        $countSql = "SELECT COUNT(*) FROM `$table`$whereSql";
        $stmtCount = $db->prepare($countSql);
        if ($stmtCount === false) {
            throw new RuntimeException($db->error ?: 'Ошибка подготовки запроса подсчёта');
        }
        if ($types !== '') {
            $stmtCount->bind_param($types, ...$params);
        }
        $stmtCount->execute();
        $resCount = $stmtCount->get_result();
        $total = (int)($resCount ? ($resCount->fetch_row()[0] ?? 0) : 0);
        $stmtCount->close();
    }

    $sql = "SELECT $colSql FROM `$table`$whereSql ORDER BY $order LIMIT ? OFFSET ?";
    $stmt = $db->prepare($sql);
    if ($stmt === false) {
        throw new RuntimeException($db->error ?: 'Ошибка подготовки выборки');
    }
    $allTypes = $types . 'ii';
    $allParams = array_merge($params, [$fetchLimit, $offset]);
    $stmt->bind_param($allTypes, ...$allParams);
    $stmt->execute();
    $res = $stmt->get_result();
    $rows = [];
    $jsonCols = $R['json'] ?? [];
    $decode = (bool)($opts['decode'] ?? true);
    while ($row = $res->fetch_assoc()) {
        $rows[] = $decode ? decode_json_cols($row, $jsonCols) : $row;
    }
    $stmt->close();

    if ($total === null) {
        if (count($rows) > $limit) {
            array_pop($rows);
            $countSql = "SELECT COUNT(*) FROM `$table`$whereSql";
            $stmtCount = $db->prepare($countSql);
            if ($stmtCount !== false) {
                if ($types !== '') {
                    $stmtCount->bind_param($types, ...$params);
                }
                $stmtCount->execute();
                $resCount = $stmtCount->get_result();
                $total = (int)($resCount ? ($resCount->fetch_row()[0] ?? 0) : ($offset + count($rows) + 1));
                $stmtCount->close();
            } else {
                $total = $offset + count($rows) + 1;
            }
        } else {
            $total = $offset + count($rows);
        }
    }

    return ai_paginate_slice($rows, $total, $limit, $offset, (int)($opts['max_bytes'] ?? AI_DEFAULT_RESPONSE_MAX_BYTES));
}

/** Чтение справочника (attributes / skills / lookup sources). */
function ai_query_lookup(mysqli $db, string $source, array $opts): array
{
    $sources = [
        'quests' => ['table' => 'tw_quests_list', 'id' => 'ID', 'label' => 'Name'],
        'quest_boards' => ['table' => 'tw_quest_boards', 'id' => 'ID', 'label' => 'Name'],
        'items' => ['table' => 'tw_items_list', 'id' => 'ID', 'label' => 'Name'],
        'worlds' => ['table' => 'tw_worlds', 'id' => 'ID', 'label' => 'Name'],
        'skills' => ['table' => 'tw_skills_list', 'id' => 'ID', 'label' => 'Name'],
        'bots' => ['table' => 'tw_bots_info', 'id' => 'ID', 'label' => 'Name'],
        'attributes' => ['table' => 'tw_attributes', 'id' => 'ID', 'label' => 'Name'],
    ];
    if (!isset($sources[$source])) {
        throw new CrInputError("Неизвестный справочник «{$source}».", 400, ['code' => 'unknown_source', 'source' => $source]);
    }
    $S = $sources[$source];
    $table = editor_identifier($S['table'], 'table');
    $idCol = editor_identifier($S['id'], 'id');
    $labelCol = editor_identifier($S['label'], 'label');

    $lookups = ai_schema_lookups();
    $cols = isset($lookups[$source]) ? $lookups[$source]['columns'] : [$idCol, $labelCol];
    $colSql = implode(', ', array_map(static fn(string $c): string => '`' . editor_identifier($c, 'col') . '`', $cols));

    $where = [];
    $types = '';
    $params = [];
    $search = trim((string)($opts['search'] ?? ''));
    if ($search !== '') {
        $like = '%' . $search . '%';
        $where[] = "(CAST(`$idCol` AS CHAR) LIKE ? OR `$labelCol` LIKE ?)";
        $types .= 'ss';
        $params[] = $like;
        $params[] = $like;
    }

    $whereSql = $where ? ' WHERE ' . implode(' AND ', $where) : '';
    $limit = clamp_int($opts['limit'] ?? 200, 1, 1000, 200);
    $offset = clamp_int($opts['offset'] ?? 0, 0, 10000000, 0);
    $skipCount = !empty($opts['skip_count']);
    $fetchLimit = $skipCount ? ($limit + 1) : $limit;

    $total = null;
    if (!$skipCount) {
        $stmtCount = $db->prepare("SELECT COUNT(*) FROM `$table`$whereSql");
        if ($types !== '') {
            $stmtCount->bind_param($types, ...$params);
        }
        $stmtCount->execute();
        $total = (int)($stmtCount->get_result()->fetch_row()[0] ?? 0);
        $stmtCount->close();
    }

    $stmt = $db->prepare("SELECT $colSql FROM `$table`$whereSql ORDER BY `$idCol` ASC LIMIT ? OFFSET ?");
    $stmt->bind_param($types . 'ii', ...array_merge($params, [$fetchLimit, $offset]));
    $stmt->execute();
    $rows = [];
    $items = [];
    $res = $stmt->get_result();
    while ($row = $res->fetch_assoc()) {
        $rows[] = $row;
        $items[] = ['value' => (int)$row[$idCol], 'label' => (string)$row[$labelCol]];
    }
    $stmt->close();

    if ($total === null) {
        if (count($rows) > $limit) {
            array_pop($rows);
            array_pop($items);
            $stmtCount = $db->prepare("SELECT COUNT(*) FROM `$table`$whereSql");
            if ($types !== '') {
                $stmtCount->bind_param($types, ...$params);
            }
            $stmtCount->execute();
            $total = (int)($stmtCount->get_result()->fetch_row()[0] ?? ($offset + count($rows) + 1));
            $stmtCount->close();
        } else {
            $total = $offset + count($rows);
        }
    }

    $page = ai_paginate_slice($rows, $total, $limit, $offset, (int)($opts['max_bytes'] ?? AI_DEFAULT_RESPONSE_MAX_BYTES));
    $page['items'] = array_slice($items, 0, count($page['rows']));
    return $page;
}

/**
 * Parse a DDNet v4 binary map file and build an AI-friendly summary
 * (backwards-compatible game/switch stats + rich visual, structural,
 * terrain, zone, and semantic building recognition) without leaking paths.
 *
 * @param array<string, mixed> $extraOptions
 * @return array<string, mixed>
 */
function ai_map_parse_datafile(
    string $bytes,
    bool $includeEntities = false,
    ?int $pointX = null,
    ?int $pointY = null,
    ?mysqli $db = null,
    ?int $worldId = null,
    string $role = EDITOR_ROLE_ADMIN,
    ?array $guestPages = null,
    array $extraOptions = []
): array {
    $opts = array_merge([
        'include_entities' => $includeEntities,
        'x' => $pointX,
        'y' => $pointY,
    ], $extraOptions);

    $full = ai_map_analyze_full($bytes, $db, $worldId, $role, $guestPages, $opts);

    // Keep legacy key aliases intact so existing callers & tests remain 100% compatible.
    $full['game_layer']['unhookable_tiles'] = (int)($full['game_layer']['nohook_tiles'] ?? 0);
    if ($includeEntities) {
        $full['game_entities'] = $full['game_layer']['entities'] ?? [];
        $full['entities_truncated'] = (bool)($full['game_layer']['entities_truncated'] ?? false);
    }

    // Populate legacy switch_layer fields (entries_count, switch_numbers, switch_types).
    $swNumbers = [];
    foreach ($full['zones']['named_zones'] ?? [] as $z) {
        $swNumbers[(int)$z['number']] = true;
    }
    foreach ($full['zones']['action_zones'] ?? [] as $az) {
        $swNumbers[(int)$az['number']] = true;
    }
    foreach ($full['structures']['items'] ?? [] as $st) {
        if (isset($st['house_zone_number'])) {
            $swNumbers[(int)$st['house_zone_number']] = true;
        }
    }
    $swNumKeys = array_keys($swNumbers);
    sort($swNumKeys, SORT_NUMERIC);
    $full['switch_layer']['entries_count'] = (int)($full['switch_layer']['non_empty_tiles'] ?? 0);
    $full['switch_layer']['switch_numbers'] = $swNumKeys;
    $full['switch_layer']['switch_types'] = $full['switch_layer']['type_counts'] ?? [];

    if (isset($full['point_check']) && is_array($full['point_check'])) {
        $pc = &$full['point_check'];
        $pc['game_tile_id'] = $pc['in_bounds'] ? ($pc['game_tile'] ?? null) : null;
        $pc['collision_blocked'] = !empty($pc['solid']) || !empty($pc['death']);
        $pc['switch_tile'] = $pc['switch_at_point'] ?? null;
        unset($pc);
    }

    return $full;
}

/**
 * Shared handler for full/region map analysis (used by REST action=analyze&resource=maps
 * and MCP tool analyze_map).
 *
 * @param array<string, mixed> $options
 * @return array<string, mixed>
 */
function ai_map_analyze_request(
    ?mysqli $db,
    ?int $worldId,
    ?string $rawPath,
    string $role,
    ?array $guestPages,
    array $options = []
): array {
    $loaded = ai_map_load_bytes($db, $worldId, $rawPath);
    if (!$loaded['available'] || !is_string($loaded['bytes'])) {
        return [
            'resource' => 'maps',
            'world' => $loaded['world'],
            'available' => false,
            'reason' => $loaded['reason'] ?? 'Файл карты недоступен',
        ];
    }

    $effectiveWorldId = $worldId ?? (isset($loaded['world']['ID']) ? (int)$loaded['world']['ID'] : null);
    $hasExplicitRegion = isset($options['target']) || isset($options['tx0']) || isset($options['x0'])
        || (isset($options['x'], $options['y']) && (isset($options['radius']) || isset($options['radius_tiles'])));

    $extraOpts = [
        'include_minimap' => !array_key_exists('include_minimap', $options) || !empty($options['include_minimap']),
    ];
    if ($hasExplicitRegion) {
        $extraOpts['viewport_params'] = $options;
        if (isset($options['pad_tiles'])) {
            $extraOpts['pad_tiles'] = (int)$options['pad_tiles'];
        }
    }

    $full = ai_map_parse_datafile(
        $loaded['bytes'],
        !empty($options['include_entities']),
        isset($options['x']) && $options['x'] !== null ? (int)$options['x'] : null,
        isset($options['y']) && $options['y'] !== null ? (int)$options['y'] : null,
        $db,
        $effectiveWorldId,
        $role,
        $guestPages,
        $extraOpts
    );

    // Optional structure kind filter so AI can ask specifically for castles or houses.
    $filterKind = isset($options['structure_kind']) ? trim((string)$options['structure_kind']) : '';
    if ($filterKind !== '') {
        $filtered = array_values(array_filter(
            $full['structures']['items'] ?? [],
            static fn(array $s): bool => ($s['kind'] ?? '') === $filterKind
        ));
        $full['structures']['filtered_kind'] = $filterKind;
        $full['structures']['filtered_total'] = count($filtered);
        $full['structures']['items'] = $filtered;
    }

    // Compact mode trims verbose per-layer arrays when AI wants focused structure/terrain overview.
    if (!empty($options['compact'])) {
        $full['visual_layers']['tile_layers'] = array_slice($full['visual_layers']['tile_layers'] ?? [], 0, 15);
        $full['visual_layers']['quad_layers'] = array_slice($full['visual_layers']['quad_layers'] ?? [], 0, 10);
        $full['structures']['items'] = array_slice($full['structures']['items'] ?? [], 0, 40);
    }

    return [
        'resource' => 'maps',
        'world' => $loaded['world'],
        'available' => true,
        'source' => $loaded['source'],
        'basename' => $loaded['basename'] ?? null,
        'analysis' => $full,
    ];
}

/**
 * Shared handler for rendering a visual/hybrid/schematic map screenshot PNG
 * (used by REST action=map_screenshot and MCP tool get_map_screenshot).
 *
 * @param array<string, mixed> $options
 * @return array<string, mixed>
 */
function ai_map_screenshot_request(
    ?mysqli $db,
    ?int $worldId,
    ?string $rawPath,
    string $role,
    ?array $guestPages,
    array $options = []
): array {
    $loaded = ai_map_load_bytes($db, $worldId, $rawPath);
    if (!$loaded['available'] || !is_string($loaded['bytes'])) {
        throw new CrInputError($loaded['reason'] ?? 'Файл карты не найден на сервере.', 404, ['code' => 'map_not_found']);
    }

    $effectiveWorldId = $worldId ?? (isset($loaded['world']['ID']) ? (int)$loaded['world']['ID'] : null);
    $analysis = ai_map_analyze_full($loaded['bytes'], $db, $effectiveWorldId, $role, $guestPages, [
        'include_entities' => false,
    ]);
    $rendered = ai_map_render_screenshot($loaded['bytes'], $analysis, $options);

    return [
        'resource' => 'maps',
        'world' => $loaded['world'],
        'source' => $loaded['source'],
        'basename' => $loaded['basename'] ?? null,
        'map_dimensions' => [
            'width_tiles' => $analysis['width_tiles'],
            'height_tiles' => $analysis['height_tiles'],
            'width_px' => $analysis['width_px'],
            'height_px' => $analysis['height_px'],
        ],
        'overview_text' => $analysis['overview_text'],
        'screenshot' => $rendered,
    ];
}

/** Locate readable maps directories without exposing paths to callers. */
function ai_map_find_dirs(): array
{
    return ddnet_map_existing_dirs(load_cfg(), 'EDITOR_MAPS_DIR', ['maps', 'data/maps'], 'maps_dir');
}

/**
 * Мир и путь карты из GET-параметров. Три обработчика api/ai.php (analyze,
 * screenshot, get) разбирали их одинаково и повторяли одинаковые ошибки, но с
 * разным набором синонимов параметра мира — он и передаётся сюда.
 *
 * @param list<string> $idParams синонимы ID мира в порядке приоритета
 * @return array{0: ?int, 1: ?string} [ID мира, относительный путь карты]
 */
function ai_map_target_from_query(array $idParams): array
{
    $worldParam = null;
    foreach ($idParams as $name) {
        if (isset($_GET[$name])) {
            $worldParam = $_GET[$name];
            break;
        }
    }
    $pathParam = isset($_GET['path']) ? trim((string)$_GET['path']) : null;
    $worldId = null;
    if ($worldParam !== null && (string)$worldParam !== '') {
        $worldId = crud_record_id((string)$worldParam, 'worlds');
        if ($worldId === null) {
            ai_fail('invalid_id', 'Некорректный ID мира (ожидается целое >= 0).', 400, 'id');
        }
    } elseif ($pathParam === null || $pathParam === '') {
        ai_fail('missing_required_field', 'Укажите ' . implode(' / ', $idParams) . ' или относительный path карты.', 400, 'id');
    }
    return [$worldId, $pathParam];
}

function ai_map_load_bytes(?mysqli $db, ?int $worldId, ?string $rawPath): array
{
    $world = null;
    $path = trim((string)$rawPath);
    if ($worldId !== null) {
        if ($db === null) {
            throw new CrInputError('База данных недоступна для получения пути карты.', 500, ['code' => 'db_unavailable']);
        }
        $R = editor_resources()['worlds'];
        $world = crud_fetch_row($db, $R, $worldId);
        if ($world === null) {
            throw new CrInputError("Мир #{$worldId} не найден в таблице tw_worlds.", 404, ['code' => 'world_not_found']);
        }
        $path = trim((string)($world['Path'] ?? ''));
    }

    if ($path === '') {
        return ['world' => $world, 'available' => false, 'source' => null, 'bytes' => null, 'reason' => 'Путь к карте не указан'];
    }

    $cleanPath = str_replace('\\', '/', $path);
    if ($cleanPath[0] === '/' || str_contains($cleanPath, '..')) {
        throw new CrInputError('Недопустимый относительный путь карты.', 400, ['code' => 'invalid_map_path']);
    }

    $candidates = [$cleanPath];
    if (!str_ends_with(strtolower($cleanPath), '.map')) {
        $candidates[] = $cleanPath . '.map';
    }
    foreach (ai_map_find_dirs() as $dir) {
        foreach ($candidates as $cand) {
            $file = ddnet_map_resolve($dir, $cand);
            if ($file !== null && filesize($file) <= AI_MAP_MAX_BYTES) {
                $bytes = @file_get_contents($file);
                if (is_string($bytes)) {
                    return ['world' => $world, 'available' => true, 'source' => 'local', 'bytes' => $bytes, 'basename' => basename($cand)];
                }
            }
        }
    }

    $cfg = load_cfg();
    $mapApi = trim((string)($cfg['map_api'] ?? ''));
    if ($mapApi !== '') {
        $sep = str_contains($mapApi, '?') ? '&' : '?';
        $query = http_build_query([
            'action' => 'file',
            'world' => $worldId !== null ? (string)$worldId : '',
            'path' => $cleanPath,
        ]);
        $resp = map_api_request($mapApi . $sep . $query, (string)($cfg['map_api_token'] ?? ''), AI_MAP_MAX_BYTES);
        if (!empty($resp['ok']) && is_string($resp['body']) && $resp['body'] !== '') {
            return ['world' => $world, 'available' => true, 'source' => 'map_api', 'bytes' => $resp['body'], 'basename' => basename($cleanPath)];
        }
    }

    return ['world' => $world, 'available' => false, 'source' => null, 'bytes' => null, 'reason' => 'Файл карты не найден на сервере', 'basename' => basename($cleanPath)];
}

// ── Анализ входящих и исходящих связей (references) ──────────────────────────

/**
 * Проверка, существует ли таблица в текущей БД (защита для локальных таблиц).
 */
function ai_table_exists(mysqli $db, string $table): bool
{
    static $cache = [];
    $ck = spl_object_id($db) . '|' . $table;
    if (array_key_exists($ck, $cache)) {
        return $cache[$ck];
    }
    $stmt = $db->prepare('SELECT 1 FROM information_schema.tables WHERE table_schema = DATABASE() AND table_name = ? LIMIT 1');
    if ($stmt === false) {
        return $cache[$ck] = false;
    }
    $stmt->bind_param('s', $table);
    $stmt->execute();
    $exists = ($stmt->get_result()->fetch_row() !== null);
    $stmt->close();
    return $cache[$ck] = $exists;
}

function ai_resolve_target_summary(mysqli $db, string $tableOrResource, int $id, string $role, ?array $guestPages = null): array
{
    $resources = editor_resources();
    $lookups = ai_schema_lookups();
    $tableMap = ai_table_to_resource_map();
    if (isset($resources[$tableOrResource])) {
        $targetRes = $tableOrResource;
        $table = $resources[$tableOrResource]['table'];
    } elseif (isset($lookups[$tableOrResource])) {
        $targetRes = $tableOrResource;
        $table = $lookups[$tableOrResource]['table'];
    } else {
        $table = $tableOrResource;
        $targetRes = $tableMap[$table] ?? null;
    }

    $accessible = $targetRes !== null && ai_can_read_resource($targetRes, $role, $guestPages);
    $lookupSource = match ($table) {
        'tw_items_list' => 'items',
        'tw_worlds' => 'worlds',
        'tw_bots_info' => 'bots',
        'tw_quests_list' => 'quests',
        'tw_quest_boards' => 'quest_boards',
        'tw_skills_list' => 'skills',
        'tw_attributes' => 'attributes',
        default => null,
    };
    $lookupAccessible = $lookupSource !== null && ai_can_read_lookup_source($lookupSource, $role, $guestPages);

    if (!$accessible && !$lookupAccessible) {
        return ['target_table' => $table, 'target_resource' => $targetRes, 'id' => $id, 'accessible' => false];
    }

    $tableId = editor_identifier($table, 'table');
    $R = $targetRes !== null ? ($resources[$targetRes] ?? null) : null;
    $pkCol = $R ? editor_identifier($R['pk'], 'pk') : 'ID';
    $labelCol = $R && !empty($R['label']) ? $R['label'] : (in_array($table, ['tw_attributes', 'tw_skills_list'], true) ? 'Name' : null);
    $cols = $labelCol ? "`$pkCol`, `" . editor_identifier($labelCol, 'label') . '`' : "`$pkCol`";

    $stmt = $db->prepare("SELECT $cols FROM `$tableId` WHERE `$pkCol` = ? LIMIT 1");
    $exists = false;
    $label = null;
    if ($stmt) {
        $stmt->bind_param('i', $id);
        $stmt->execute();
        $row = $stmt->get_result()->fetch_assoc();
        $stmt->close();
        if ($row) {
            $exists = true;
            if ($labelCol !== null && isset($row[$labelCol])) {
                $label = (string)$row[$labelCol];
            }
        }
    }
    return [
        'target_table' => $table,
        'target_resource' => $targetRes,
        'id' => $id,
        'accessible' => true,
        'exists' => $exists,
        'label' => $label,
    ];
}

/**
 * Пакетное разрешение списка целей `[['target' => ..., 'id' => int], ...]` за 1 SQL-запрос на таблицу
 * вместо N одиночных SELECT-ов. Полностью соблюдает гостевой/lookup ACL.
 *
 * @param array<int, array{target:string, id:int}> $pairs
 * @return array<string, array<string, mixed>> Ключ: "$tableOrResource:$id"
 */
function ai_resolve_targets_batch(mysqli $db, array $pairs, string $role, ?array $guestPages = null): array
{
    if ($pairs === []) {
        return [];
    }
    $resources = editor_resources();
    $lookups = ai_schema_lookups();
    $tableMap = ai_table_to_resource_map();

    $out = [];
    // Группируем разрешённые уникальные ID по таблице.
    $byTable = [];
    foreach ($pairs as $pair) {
        $tableOrResource = (string)$pair['target'];
        $id = (int)$pair['id'];
        $outKey = $tableOrResource . ':' . $id;
        if (isset($out[$outKey])) {
            continue;
        }
        if (isset($resources[$tableOrResource])) {
            $targetRes = $tableOrResource;
            $table = $resources[$tableOrResource]['table'];
        } elseif (isset($lookups[$tableOrResource])) {
            $targetRes = $tableOrResource;
            $table = $lookups[$tableOrResource]['table'];
        } else {
            $table = $tableOrResource;
            $targetRes = $tableMap[$table] ?? null;
        }

        $accessible = $targetRes !== null && ai_can_read_resource($targetRes, $role, $guestPages);
        $lookupSource = match ($table) {
            'tw_items_list' => 'items',
            'tw_worlds' => 'worlds',
            'tw_bots_info' => 'bots',
            'tw_quests_list' => 'quests',
            'tw_quest_boards' => 'quest_boards',
            'tw_skills_list' => 'skills',
            'tw_attributes' => 'attributes',
            default => null,
        };
        $lookupAccessible = $lookupSource !== null && ai_can_read_lookup_source($lookupSource, $role, $guestPages);

        if (!$accessible && !$lookupAccessible) {
            $out[$outKey] = ['target_table' => $table, 'target_resource' => $targetRes, 'id' => $id, 'accessible' => false];
            continue;
        }

        if (!isset($byTable[$table])) {
            $R = $targetRes !== null ? ($resources[$targetRes] ?? null) : null;
            $pkCol = $R ? editor_identifier($R['pk'], 'pk') : 'ID';
            $labelCol = $R && !empty($R['label']) ? $R['label'] : (in_array($table, ['tw_attributes', 'tw_skills_list'], true) ? 'Name' : null);
            $byTable[$table] = [
                'table' => $table,
                'target_resource' => $targetRes,
                'pk' => $pkCol,
                'label' => $labelCol,
                'ids' => [],
                'keys' => [],
            ];
        }
        $byTable[$table]['ids'][$id] = true;
        $byTable[$table]['keys'][$outKey] = [$targetRes, $id];
    }

    foreach ($byTable as $group) {
        $table = $group['table'];
        $pkCol = $group['pk'];
        $labelCol = $group['label'];
        $ids = array_keys($group['ids']);
        $found = [];

        if (ai_table_exists($db, $table) && $ids !== []) {
            $tableId = editor_identifier($table, 'table');
            $cols = $labelCol ? "`$pkCol`, `" . editor_identifier($labelCol, 'label') . '`' : "`$pkCol`";
            foreach (array_chunk($ids, 200) as $chunk) {
                $ph = implode(', ', array_fill(0, count($chunk), '?'));
                $stmt = $db->prepare("SELECT $cols FROM `$tableId` WHERE `$pkCol` IN ($ph)");
                if ($stmt) {
                    $stmt->bind_param(str_repeat('i', count($chunk)), ...$chunk);
                    $stmt->execute();
                    $res = $stmt->get_result();
                    while ($row = $res->fetch_assoc()) {
                        $rid = (int)$row[$pkCol];
                        $found[$rid] = ($labelCol !== null && isset($row[$labelCol])) ? (string)$row[$labelCol] : null;
                    }
                    $stmt->close();
                }
            }
        }

        foreach ($group['keys'] as $outKey => [$targetRes, $id]) {
            $exists = array_key_exists($id, $found);
            $out[$outKey] = [
                'target_table' => $table,
                'target_resource' => $targetRes,
                'id' => $id,
                'accessible' => true,
                'exists' => $exists,
                'label' => $exists ? $found[$id] : null,
            ];
        }
    }

    return $out;
}

function ai_references_inspect(
    mysqli $db,
    string $resource,
    int|string $id,
    string $role,
    ?array $guestPages = null,
    ?string $scenariosDir = null,
    ?array $prefetchedRow = null
): array {
    if ($resource === 'scenarios') {
        $read = scenario_read_file((string)$id, $scenariosDir);
        if (!$read['ok']) {
            throw new CrInputError((string)$read['error'], ($read['code'] ?? '') === 'scenario_not_found' ? 404 : 400, ['code' => $read['code'] ?? 'invalid_filename']);
        }
        $batchPairs = [];
        foreach ($read['references'] as $ref) {
            $batchPairs[] = ['target' => (string)$ref['target'], 'id' => (int)$ref['id']];
        }
        $resolvedMap = ai_resolve_targets_batch($db, $batchPairs, $role, $guestPages);
        $outbound = [];
        foreach ($read['references'] as $ref) {
            $key = $ref['target'] . ':' . (int)$ref['id'];
            $resolved = $resolvedMap[$key] ?? ai_resolve_target_summary($db, $ref['target'], (int)$ref['id'], $role, $guestPages);
            $outbound[] = array_merge($resolved, ['source' => 'scenario_json', 'path' => $ref['path']]);
        }

        // Поиск в items.Data (use_scenario.name) с SQL-префильтром по имени файла.
        $inbound = [];
        if (ai_can_read_resource('items', $role, $guestPages) && ai_table_exists($db, 'tw_items_list')) {
            $base = preg_replace('/\.json$/i', '', (string)$read['filename']);
            $likePat = '%' . $base . '%';
            $stmt = $db->prepare("SELECT `ID`, `Name`, `Data` FROM `tw_items_list` WHERE `Data` IS NOT NULL AND `Data` <> '' AND `Data` LIKE ?");
            if ($stmt) {
                $stmt->bind_param('s', $likePat);
                $stmt->execute();
                $res = $stmt->get_result();
                while ($row = $res->fetch_assoc()) {
                    $decoded = json_decode((string)$row['Data'], true);
                    $scName = is_array($decoded) ? (string)($decoded['use_scenario']['name'] ?? '') : '';
                    if ($scName !== '' && ($scName === $read['filename'] || $scName === $base)) {
                        $inbound[] = [
                            'source_resource' => 'items',
                            'source_table' => 'tw_items_list',
                            'record_id' => (int)$row['ID'],
                            'record_label' => (string)$row['Name'],
                            'field' => 'Data',
                            'path' => 'use_scenario.name',
                        ];
                    }
                }
                $stmt->close();
            }
        }
        return [
            'resource' => 'scenarios',
            'id' => $read['filename'],
            'outbound' => $outbound,
            'inbound' => $inbound,
        ];
    }

    $resources = editor_resources();
    $lookups = ai_schema_lookups();
    $R = $resources[$resource] ?? null;
    $targetTable = $R ? $R['table'] : ($lookups[$resource]['table'] ?? null);
    if ($targetTable === null) {
        throw new CrInputError("Неизвестный ресурс «{$resource}».", 400, ['code' => 'unknown_resource']);
    }

    $recId = (int)$id;
    if ($prefetchedRow !== null) {
        $row = $prefetchedRow;
        $decoded = $R !== null ? decode_json_cols($row, $R['json'] ?? []) : $row;
    } elseif ($R !== null) {
        $row = crud_fetch_row($db, $R, $recId);
        if ($row === null) {
            throw new CrInputError("Запись {$R['title']} #{$recId} не найдена.", 404, ['code' => 'record_not_found']);
        }
        $decoded = decode_json_cols($row, $R['json'] ?? []);
    } else {
        $tableSql = editor_identifier($targetTable, 'table');
        $stmt = $db->prepare("SELECT * FROM `$tableSql` WHERE `ID` = ? LIMIT 1");
        $stmt->bind_param('i', $recId);
        $stmt->execute();
        $row = $stmt->get_result()->fetch_assoc();
        $stmt->close();
        if (!$row) {
            throw new CrInputError("Запись {$resource} #{$recId} не найдена.", 404, ['code' => 'record_not_found']);
        }
        $decoded = $row;
    }

    $outbound = [];
    $seenOut = [];
    if ($R !== null) {
        $schemaByCol = [];
        foreach (editor_reference_schema()[$resource] ?? [] as $rule) {
            $schemaByCol[$rule['column']] ??= $rule['codec'];
        }
        $pendingOut = [];
        $batchPairs = [];
        foreach (editor_data_references($resource, $row) as $ref) {
            $refTarget = (string)$ref['target'];
            $k = $ref['column'] . '|' . $refTarget . '|' . $ref['id'];
            if (isset($seenOut[$k])) {
                continue;
            }
            $seenOut[$k] = true;
            $pendingOut[] = $ref;
            $batchPairs[] = ['target' => $refTarget, 'id' => (int)$ref['id']];
        }
        $resolvedMap = ai_resolve_targets_batch($db, $batchPairs, $role, $guestPages);
        foreach ($pendingOut as $ref) {
            $refTarget = (string)$ref['target'];
            $key = $refTarget . ':' . (int)$ref['id'];
            $resolved = $resolvedMap[$key] ?? ai_resolve_target_summary($db, $refTarget, (int)$ref['id'], $role, $guestPages);
            $outbound[] = array_merge($resolved, [
                'column' => $ref['column'],
                'codec' => $schemaByCol[$ref['column']] ?? 'id',
            ]);
        }
    }

    // 1. Входящие прямые SQL-ссылки: группируем по исходной таблице (1 SQL вместо 5–8 для bots_info/bots_mobs).
    $inbound = [];
    $tableMap = ai_table_to_resource_map();
    $revByTable = [];
    foreach (editor_reverse_refs($targetTable) as $rev) {
        $srcTable = $rev['table'];
        $srcRes = $tableMap[$srcTable] ?? null;
        if ($srcRes === null || !ai_can_read_resource($srcRes, $role, $guestPages)) {
            continue;
        }
        $revByTable[$srcTable]['resource'] = $srcRes;
        $revByTable[$srcTable]['cols'][] = $rev;
    }

    foreach ($revByTable as $srcTable => $grp) {
        if (!ai_table_exists($db, $srcTable)) {
            continue;
        }
        $srcRes = $grp['resource'];
        $srcR = $resources[$srcRes];
        $srcPk = editor_identifier($srcR['pk'], 'pk');
        $srcLabelCol = !empty($srcR['label']) ? editor_identifier($srcR['label'], 'label') : null;
        $tblSql = editor_identifier($srcTable, 'table');

        $revCols = $grp['cols'];
        $selCols = [$srcPk];
        if ($srcLabelCol !== null && !in_array($srcLabelCol, $selCols, true)) {
            $selCols[] = $srcLabelCol;
        }
        $whereParts = [];
        $types = '';
        $params = [];
        foreach ($revCols as $rev) {
            $cSql = editor_identifier($rev['column'], 'col');
            if (!in_array($rev['column'], $selCols, true)) {
                $selCols[] = $rev['column'];
            }
            $whereParts[] = "`$cSql` = ?";
            $types .= 'i';
            $params[] = $recId;
        }
        $selSql = implode(', ', array_map(static fn(string $c): string => '`' . editor_identifier($c, 'c') . '`', $selCols));
        $limit = min(200, 50 * count($revCols));
        $stmt = $db->prepare("SELECT $selSql FROM `$tblSql` WHERE " . implode(' OR ', $whereParts) . " ORDER BY `$srcPk` ASC LIMIT $limit");
        if ($stmt) {
            $stmt->bind_param($types, ...$params);
            $stmt->execute();
            $res = $stmt->get_result();
            $perColCount = [];
            while ($hit = $res->fetch_assoc()) {
                foreach ($revCols as $rev) {
                    $colName = $rev['column'];
                    if (isset($hit[$colName]) && (int)$hit[$colName] === $recId) {
                        $perColCount[$colName] = ($perColCount[$colName] ?? 0) + 1;
                        if ($perColCount[$colName] > 50) {
                            continue;
                        }
                        $inbound[] = [
                            'source_resource' => $srcRes,
                            'source_table' => $srcTable,
                            'record_id' => (int)$hit[$srcPk],
                            'record_label' => $srcLabelCol ? (string)($hit[$srcLabelCol] ?? '') : null,
                            'field' => $colName,
                            'codec' => 'id',
                            'fk_action' => $rev['action'],
                        ];
                    }
                }
            }
            $stmt->close();
        }
    }

    // 2. Входящие DSL / JSON / токен ссылки по схеме reference-schema.json.
    $refSchema = editor_reference_schema();
    foreach ($refSchema as $srcRes => $rules) {
        if (!ai_can_read_resource($srcRes, $role, $guestPages)) {
            continue;
        }
        $srcR = $resources[$srcRes] ?? null;
        if ($srcR === null || !ai_table_exists($db, $srcR['table'])) {
            continue;
        }
        $nonIdCols = [];
        $codecByCol = [];
        foreach ($rules as $rule) {
            $ruleTarget = (string)($rule['target'] ?? '');
            $ruleCodec = (string)($rule['codec'] ?? '');
            if ($ruleCodec !== 'id' && ($ruleTarget === $resource || $ruleTarget === $targetTable || $ruleCodec === 'json')) {
                $nonIdCols[$rule['column']] = true;
                $codecByCol[$rule['column']] = $ruleCodec;
            }
        }
        if (!$nonIdCols) {
            continue;
        }
        $srcPk = editor_identifier($srcR['pk'], 'pk');
        $srcLabelCol = !empty($srcR['label']) ? editor_identifier($srcR['label'], 'label') : null;
        $cols = array_values(array_unique(array_merge([$srcPk], $srcLabelCol ? [$srcLabelCol] : [], array_keys($nonIdCols))));
        $colSql = implode(', ', array_map(static fn(string $c): string => '`' . editor_identifier($c, 'c') . '`', $cols));
        $tblSql = editor_identifier($srcR['table'], 'table');

        $likeParts = [];
        $types = '';
        $params = [];
        foreach (array_keys($nonIdCols) as $col) {
            $cSql = editor_identifier($col, 'c');
            $likeParts[] = "CAST(`$cSql` AS CHAR) LIKE ?";
            $types .= 's';
            $params[] = '%' . $recId . '%';
        }
        $stmt = $db->prepare("SELECT $colSql FROM `$tblSql` WHERE " . implode(' OR ', $likeParts) . ' LIMIT 200');
        if (!$stmt) {
            continue;
        }
        $stmt->bind_param($types, ...$params);
        $stmt->execute();
        $res = $stmt->get_result();
        while ($hit = $res->fetch_assoc()) {
            foreach (editor_data_references($srcRes, $hit) as $ref) {
                $rt = (string)$ref['target'];
                if (($rt === $resource || $rt === $targetTable) && (int)$ref['id'] === $recId) {
                    $inbound[] = [
                        'source_resource' => $srcRes,
                        'source_table' => $srcR['table'],
                        'record_id' => (int)$hit[$srcPk],
                        'record_label' => $srcLabelCol ? (string)($hit[$srcLabelCol] ?? '') : null,
                        'field' => $ref['column'],
                        'codec' => $codecByCol[$ref['column']] ?? 'embedded',
                    ];
                }
            }
        }
        $stmt->close();
    }

    // 3. Входящие ссылки из файлов сценариев (если scenarios доступны).
    if (ai_can_read_resource('scenarios', $role, $guestPages)) {
        foreach (scenario_list_files('', $scenariosDir) as $fileMeta) {
            $read = scenario_read_file($fileMeta['filename'], $scenariosDir);
            if (!$read['ok']) {
                continue;
            }
            foreach ($read['references'] as $ref) {
                if ($ref['target'] === $targetTable && (int)$ref['id'] === $recId) {
                    $inbound[] = [
                        'source_resource' => 'scenarios',
                        'source_table' => 'scenarios',
                        'filename' => $read['filename'],
                        'field' => 'content',
                        'codec' => 'scenario_json',
                        'path' => $ref['path'],
                    ];
                }
            }
        }
    }

    return [
        'resource' => $resource,
        'table' => $targetTable,
        'id' => $recId,
        'label' => $R && !empty($R['label']) ? ($decoded[$R['label']] ?? null) : ($decoded['Name'] ?? null),
        'outbound' => $outbound,
        'inbound' => $inbound,
    ];
}

// ── Валидация и предпросмотр операций (validate / preview) ───────────────────

/** RFC 7396 JSON Merge Patch: безопасно объединяет патч с существующим объектом. */
function ai_json_merge_patch(mixed $target, mixed $patch): mixed
{
    if (!is_array($patch) || ($patch !== [] && array_is_list($patch))) {
        return $patch;
    }
    $out = (is_array($target) && ($target === [] || !array_is_list($target))) ? $target : [];
    foreach ($patch as $key => $val) {
        if ($val === null) {
            unset($out[$key]);
        } else {
            $out[$key] = ai_json_merge_patch($out[$key] ?? null, $val);
        }
    }
    return $out;
}

function ai_require_scope(string $scope): void
{
    if (!ai_actor_has_scope($scope)) {
        throw new CrInputError(
            "AI-токен не имеет права «{$scope}» (выданы права: " . implode(', ', ai_actor_scopes()) . ').',
            403,
            [
                'code' => 'scope_forbidden',
                'required_scope' => $scope,
                'granted_scopes' => ai_actor_scopes(),
            ]
        );
    }
}

/** Проверяет, что у текущего актора (токена/сессии) есть все нужные права на операции. */
function ai_assert_operation_scopes(array $requiredScopes): void
{
    foreach ($requiredScopes as $scope) {
        ai_require_scope((string)$scope);
    }
}

/**
 * Извлечение массива операций из JSON-тела запроса и авто-назначение tempId
 * для операций create/copy БД, где tempId не указан явно.
 * Принимает синонимы поля типа: `type` и `action`.
 *
 * @return array<int, array<string, mixed>>
 */
function ai_extract_operations_payload(array $body): array
{
    if (array_key_exists('operations', $body)) {
        $ops = $body['operations'];
    } elseif (array_key_exists('operation', $body) && is_array($body['operation'])) {
        $ops = [$body['operation']];
    } else {
        throw new CrInputError('Тело запроса должно содержать массив "operations".', 400, [
            'code' => 'missing_operations',
            'field' => 'operations',
        ]);
    }
    if (!is_array($ops) || !array_is_list($ops) || $ops === []) {
        throw new CrInputError('Поле "operations" должно быть непустым массивом операций.', 400, [
            'code' => 'empty_operations',
            'field' => 'operations',
        ]);
    }

    $usedTemps = [];
    foreach ($ops as $op) {
        if (is_array($op) && isset($op['tempId']) && is_numeric($op['tempId'])) {
            $usedTemps[(int)$op['tempId']] = true;
        }
    }
    $nextTemp = GUEST_TEMP_ID_BASE + 1;
    $out = [];
    foreach ($ops as $op) {
        if (is_array($op)) {
            if (!isset($op['type']) && isset($op['action'])) {
                $op['type'] = $op['action'];
                unset($op['action']);
            }
            $opType = (string)($op['type'] ?? '');
            if (in_array($opType, ['create', 'copy'], true) && ($op['resource'] ?? '') !== 'scenarios' && (!isset($op['tempId']) || $op['tempId'] === null || $op['tempId'] === '')) {
                while (isset($usedTemps[$nextTemp]) && $nextTemp <= GUEST_TEMP_ID_MAX) {
                    $nextTemp++;
                }
                $usedTemps[$nextTemp] = true;
                $op['tempId'] = $nextTemp;
                $nextTemp++;
            }
        }
        $out[] = $op;
    }
    return $out;
}

/** Определение опасных изменений, требующих явного подтверждения confirm_dangerous. */
function ai_detect_dangerous_operations(?mysqli $db, array $normalizedOps, ?string $scenariosDir = null): array
{
    $reasons = [];
    $resources = editor_resources();
    $highImpact = ['worlds' => true, 'dungeons' => true, 'vouchers' => true];

    if (count($normalizedOps) > 10) {
        $reasons[] = [
            'code' => 'bulk_operations',
            'severity' => 'high',
            'message' => 'Пакет содержит более 10 операций (' . count($normalizedOps) . ') — требуется подтверждение.',
        ];
    }

    foreach ($normalizedOps as $idx => $op) {
        $type = (string)($op['type'] ?? '');
        $resKey = (string)($op['resource'] ?? '');

        if ($type === 'delete') {
            $reasons[] = [
                'code' => 'delete_operation',
                'operationIndex' => $idx,
                'resource' => $resKey,
                'id' => $op['id'] ?? ($op['filename'] ?? null),
                'severity' => 'high',
                'message' => $resKey === 'scenarios'
                    ? 'Удаление файла сценария «' . (string)($op['filename'] ?? '') . '» необратимо после одобрения.'
                    : "Удаление записи {$resKey} #" . (string)($op['id'] ?? '') . ' может нарушить игровые ссылки.',
            ];
            continue;
        }

        if ($type === 'update' && isset($highImpact[$resKey])) {
            $reasons[] = [
                'code' => 'high_impact_resource',
                'operationIndex' => $idx,
                'resource' => $resKey,
                'id' => $op['id'] ?? null,
                'severity' => 'medium',
                'message' => "Изменение критического ресурса «{$resKey}» требует подтверждения администратора и агента.",
            ];
        }

        if ($type === 'update' && $resKey === 'scenarios') {
            $fn = (string)($op['filename'] ?? '');
            $cur = scenario_read_file($fn, $scenariosDir);
            $nextContent = $op['data']['content'] ?? null;
            if (!empty($cur['ok']) && is_array($cur['content']) && is_array($nextContent)) {
                $removedKeys = [];
                foreach (array_keys($cur['content']) as $k) {
                    if (!array_key_exists($k, $nextContent) && !empty($cur['content'][$k])) {
                        $removedKeys[] = (string)$k;
                    }
                }
                if ($removedKeys !== []) {
                    $reasons[] = [
                        'code' => 'scenario_section_removed',
                        'operationIndex' => $idx,
                        'resource' => 'scenarios',
                        'filename' => $fn,
                        'keys' => $removedKeys,
                        'severity' => 'high',
                        'message' => "Обновление сценария «{$fn}» удаляет непустые разделы: " . implode(', ', $removedKeys),
                    ];
                }
            }
        }

        if ($type === 'update' && $resKey !== 'scenarios' && $db !== null && isset($resources[$resKey], $op['id'])) {
            $R = $resources[$resKey];
            $jsonCols = $R['json'] ?? [];
            $data = $op['data'] ?? [];
            $existing = null;
            foreach ($jsonCols as $jc) {
                if (!array_key_exists($jc, $data)) {
                    continue;
                }
                $existing ??= crud_fetch_row($db, $R, (int)$op['id']);
                if (!$existing) {
                    break;
                }
                $oldVal = decode_json_cols($existing, [$jc])[$jc] ?? null;
                $newVal = $data[$jc];
                if (is_string($newVal) && trim($newVal) !== '') {
                    $dec = json_decode($newVal, true);
                    if (is_array($dec)) {
                        $newVal = $dec;
                    }
                }
                $oldNonEmpty = is_array($oldVal) && $oldVal !== [];
                $newEmpty = ($newVal === null || $newVal === '' || $newVal === []);
                if ($oldNonEmpty && $newEmpty) {
                    $reasons[] = [
                        'code' => 'clearing_json_field',
                        'operationIndex' => $idx,
                        'resource' => $resKey,
                        'id' => (int)$op['id'],
                        'field' => $jc,
                        'severity' => 'high',
                        'message' => "Операция очищает непустое JSON-поле «{$jc}» у {$resKey} #{$op['id']}.",
                    ];
                }
            }
        }
    }

    return [
        'requires_confirmation' => ($reasons !== []),
        'dangerous_actions' => $reasons,
    ];
}

/**
 * Разрешает символические ссылки (`"ref": "my_sword"` -> `"$my_sword"`) внутри
 * пакета операций до валидации: подставляет детерминированные tempId (2000000001..),
 * работая в FK-полях, JSON-полях (Data, TasksData, ScenarioData, scenarios) и MRPG DSL
 * (`RequiredItems: "[$ore/3]"`, `Trades`, `Properties`, `EquippedModules`).
 *
 * @return array{ops: array<int, mixed>, resolved_refs: array<string, int>, errors: array<int, array<string, mixed>>}
 */
function ai_resolve_symbolic_refs(array $rawOps): array
{
    $refMap = [];
    $errors = [];
    $usedTemps = [];

    foreach ($rawOps as $op) {
        if (is_array($op) && isset($op['tempId']) && is_numeric($op['tempId'])) {
            $usedTemps[(int)$op['tempId']] = true;
        }
    }
    $nextTemp = GUEST_TEMP_ID_BASE + 1;

    // 1. Собираем объявления "ref" на create/copy операциях БД.
    $ops = $rawOps;
    foreach ($ops as $idx => $op) {
        if (!is_array($op) || !array_key_exists('ref', $op) || $op['ref'] === null || $op['ref'] === '') {
            continue;
        }
        $resKey = (string)($op['resource'] ?? '');
        $origType = (string)($op['type'] ?? ($op['action'] ?? ''));
        if (!is_string($op['ref']) || preg_match('/^[A-Za-z_][A-Za-z0-9_-]{0,47}$/', trim($op['ref'])) !== 1) {
            $errors[] = [
                'code' => 'invalid_symbolic_ref',
                'operationIndex' => $idx,
                'resource' => $resKey,
                'field' => 'ref',
                'message' => 'Некорректное имя символической ссылки ref (ожидается латиница/цифры/_/-, 1..48 симв., начинается с буквы или _).',
            ];
            continue;
        }
        $alias = trim($op['ref']);
        if (!in_array($origType, ['create', 'copy'], true) || $resKey === 'scenarios') {
            $errors[] = [
                'code' => 'invalid_symbolic_ref',
                'operationIndex' => $idx,
                'resource' => $resKey,
                'field' => 'ref',
                'message' => "Символическая ссылка ref=«{$alias}» поддерживается только для create/copy операций БД.",
            ];
            continue;
        }
        if (isset($refMap[$alias])) {
            $errors[] = [
                'code' => 'duplicate_symbolic_ref',
                'operationIndex' => $idx,
                'resource' => $resKey,
                'field' => 'ref',
                'message' => "Дублирующееся имя символической ссылки ref=«{$alias}» в одном пакете.",
            ];
            continue;
        }
        if (!isset($op['tempId']) || !is_numeric($op['tempId'])) {
            while (isset($usedTemps[$nextTemp]) && $nextTemp <= GUEST_TEMP_ID_MAX) {
                $nextTemp++;
            }
            $usedTemps[$nextTemp] = true;
            $ops[$idx]['tempId'] = $nextTemp;
            $nextTemp++;
        }
        $refMap[$alias] = (int)$ops[$idx]['tempId'];
    }

    $proseKeys = ['Name' => true, 'Description' => true, 'Comment' => true, 'text' => true, 'message' => true, 'GroupName' => true];
    $availableRefs = array_keys($refMap);

    $walk = static function (mixed $val, string $fieldPath, string $leafKey, int $opIdx, string $resKey) use (&$walk, $refMap, $availableRefs, $proseKeys, &$errors): mixed {
        if (is_array($val)) {
            $out = [];
            foreach ($val as $k => $v) {
                $kStr = (string)$k;
                $nextPath = $fieldPath === '' ? $kStr : "{$fieldPath}.{$kStr}";
                $out[$k] = $walk($v, $nextPath, $kStr, $opIdx, $resKey);
            }
            return $out;
        }
        if (!is_string($val) || !str_contains($val, '$')) {
            return $val;
        }
        $trimmed = trim($val);
        // Точное совпадение "$alias" -> числовой tempId
        if (preg_match('/^\$([A-Za-z_][A-Za-z0-9_-]{0,47})$/', $trimmed, $m) === 1) {
            $alias = $m[1];
            if (isset($refMap[$alias])) {
                return $refMap[$alias];
            }
            if (!isset($proseKeys[$leafKey])) {
                $sug = ai_schema_suggest_closest($alias, $availableRefs, 3);
                $err = [
                    'code' => 'unresolved_symbolic_ref',
                    'operationIndex' => $opIdx,
                    'resource' => $resKey,
                    'field' => $fieldPath,
                    'message' => "Неизвестная символическая ссылка «\${$alias}» в поле «{$fieldPath}».",
                    'available_refs' => $availableRefs,
                ];
                if ($sug !== []) {
                    $err['did_you_mean'] = array_map(static fn(string $s): string => '$' . $s, $sug);
                }
                $errors[] = $err;
            }
            return $val;
        }

        // Подстановка внутри DSL / не-прозаических строк (например "[$ore/3]", "*Shop\n[$sword/1(50)]", "$mod1,$mod2").
        if (isset($proseKeys[$leafKey])) {
            return $val;
        }
        // JSON, хранимый строкой (ScenarioData, Scenario, TasksData, Data): значение целиком "$alias"
        // становится числом без кавычек, как в JSON-массиве выше. Иначе ID остаётся строкой и после
        // применения ("bot_id": "1120") сервер отбрасывает моба / триггер.
        $head = ltrim($val);
        if ($head !== '' && ($head[0] === '{' || $head[0] === '[')) {
            $json = preg_replace_callback('/(?<=[:\[,])(\s*)"\$([A-Za-z_][A-Za-z0-9_-]{0,47})"(?=\s*[,\]}])/',
                static fn(array $m): string => isset($refMap[$m[2]]) ? $m[1] . $refMap[$m[2]] : $m[0], $val);
            if (is_string($json) && $json !== $val) {
                json_decode($json);
                if (json_last_error() === JSON_ERROR_NONE) $val = $json;
            }
        }
        return preg_replace_callback('/\$([A-Za-z_][A-Za-z0-9_-]{0,47})/', static function (array $m) use ($refMap, $availableRefs, $fieldPath, $opIdx, $resKey, &$errors, $val): string {
            $alias = $m[1];
            if (isset($refMap[$alias])) {
                return (string)$refMap[$alias];
            }
            // Внутри DSL-скобок [$unknown/...] или если в пакете вообще объявлены ref — сообщаем об ошибке.
            if ($availableRefs !== [] || str_contains($val, '[$' . $alias)) {
                $sug = ai_schema_suggest_closest($alias, $availableRefs, 3);
                $err = [
                    'code' => 'unresolved_symbolic_ref',
                    'operationIndex' => $opIdx,
                    'resource' => $resKey,
                    'field' => $fieldPath,
                    'message' => "Неизвестная символическая ссылка «\${$alias}» в поле «{$fieldPath}».",
                    'available_refs' => $availableRefs,
                ];
                if ($sug !== []) {
                    $err['did_you_mean'] = array_map(static fn(string $s): string => '$' . $s, $sug);
                }
                $errors[] = $err;
            }
            return $m[0];
        }, $val) ?? $val;
    };

    // 2. Подставляем ссылки в data / patch_json / content всех операций.
    foreach ($ops as $idx => $op) {
        if (!is_array($op)) {
            continue;
        }
        $resKey = (string)($op['resource'] ?? '');
        foreach (['data', 'patch_json', 'content'] as $section) {
            if (isset($op[$section])) {
                $ops[$idx][$section] = $walk($op[$section], $section, $section, $idx, $resKey);
            }
        }
    }

    return [
        'ops' => $ops,
        'resolved_refs' => $refMap,
        'errors' => $errors,
    ];
}

/**
 * Комплексная проверка пакета операций (БД + сценарии) без изменения БД/диска.
 * Возвращает структурированные ошибки с полями code, operationIndex, resource, field, message.
 */
function ai_validate_operations(
    ?mysqli $db,
    array $rawOps,
    string $role,
    ?array $guestPages = null,
    ?string $scenariosDir = null,
    int $maxOps = 200
): array {
    $errors = [];
    $warnings = [];
    $resources = editor_resources();
    $addErr = static function (string $code, ?int $idx, string $resource, ?string $field, string $message, array $extra = []) use (&$errors): void {
        $errors[] = array_merge([
            'code' => $code,
            'operationIndex' => $idx,
            'resource' => $resource,
            'field' => $field,
            'message' => $message,
        ], $extra);
    };

    if (count($rawOps) > $maxOps) {
        $addErr('too_many_operations', null, '', 'operations', "Слишком много операций ({$maxOps} максимум).");
        return ['valid' => false, 'errors' => $errors, 'warnings' => $warnings, 'normalized_operations' => [], 'resolved_refs' => []];
    }

    $symResolved = ai_resolve_symbolic_refs($rawOps);
    $rawOps = $symResolved['ops'];
    $resolvedRefs = $symResolved['resolved_refs'];
    foreach ($symResolved['errors'] as $symErr) {
        $errors[] = $symErr;
    }

    $tempKnown = [];
    $deletedMap = [];
    $rowTypeSeen = [];
    $scenarioFilesSeen = [];
    $requiredScopes = [];

    // 1-й проход: структурная проверка операций, copy/patch_json резолв, прав доступа и сбор tempId / deletedMap.
    $preValidated = [];
    foreach ($rawOps as $idx => $raw) {
        if (!is_array($raw)) {
            $addErr('invalid_operation', $idx, '', null, 'Каждая операция должна быть JSON-объектом.');
            continue;
        }
        $origType = (string)($raw['type'] ?? ($raw['action'] ?? ''));
        $resKey = (string)($raw['resource'] ?? '');

        if (!in_array($origType, ['create', 'update', 'copy', 'delete'], true)) {
            $addErr('invalid_operation_type', $idx, $resKey, 'type', "Неизвестный тип операции «{$origType}»; допустимо: create, update, copy, delete.", ['allowed' => ['create', 'update', 'copy', 'delete']]);
            continue;
        }
        $scopeForOp = $origType === 'copy' ? 'create' : $origType;
        $requiredScopes[$scopeForOp] = true;
        $type = $origType === 'copy' ? 'create' : $origType;

        if ($resKey === '') {
            $addErr('missing_required_field', $idx, '', 'resource', 'Не указан ресурс операции.');
            continue;
        }

        if ($resKey === 'scenarios') {
            if (!ai_can_write_resource('scenarios', $role, $guestPages)) {
                $addErr('resource_forbidden', $idx, 'scenarios', 'resource', 'Доступ на изменение файлов сценариев не выдан вашей учётной записи.');
                continue;
            }
            $fnRaw = $raw['filename'] ?? ($raw['target_filename'] ?? ($raw['id'] ?? null));
            if ($origType === 'copy') {
                $srcRaw = $raw['source_filename'] ?? ($raw['source_id'] ?? ($raw['from'] ?? null));
                if ($srcRaw === null || $srcRaw === '') {
                    $addErr('missing_required_field', $idx, 'scenarios', 'source_filename', 'Операция copy для сценария требует source_filename.');
                    continue;
                }
                $srcRead = scenario_read_file($srcRaw, $scenariosDir);
                if (!$srcRead['ok']) {
                    $addErr((string)($srcRead['code'] ?? 'scenario_not_found'), $idx, 'scenarios', 'source_filename', (string)$srcRead['error']);
                    continue;
                }
                if ($fnRaw === null || $fnRaw === '') {
                    $addErr('missing_required_field', $idx, 'scenarios', 'filename', 'Укажите новое имя filename для копии сценария.');
                    continue;
                }
            }

            $fnCheck = scenario_resolve_path($fnRaw, $scenariosDir, false);
            if (!$fnCheck['ok']) {
                $addErr((string)($fnCheck['code'] ?? 'invalid_filename'), $idx, 'scenarios', 'filename', (string)$fnCheck['error']);
                continue;
            }
            $filename = (string)$fnCheck['filename'];
            $scKey = 'scenarios:' . strtolower($filename);
            if (isset($scenarioFilesSeen[$scKey])) {
                $addErr('duplicate_scenario_target', $idx, 'scenarios', 'filename', "Повторяющаяся операция над файлом сценария «{$filename}» в одном пакете.");
                continue;
            }
            $scenarioFilesSeen[$scKey] = $type;

            if ($type === 'create' && $fnCheck['exists']) {
                $addErr('scenario_exists', $idx, 'scenarios', 'filename', "Файл сценария «{$filename}» уже существует; используйте type=update.");
            } elseif ($type !== 'create' && !$fnCheck['exists']) {
                $addErr('scenario_not_found', $idx, 'scenarios', 'filename', "Файл сценария «{$filename}» не найден.");
            }

            if ($type !== 'create' && $fnCheck['exists'] && !empty($raw['baseHash'])) {
                $curRaw = @file_get_contents((string)$fnCheck['path']);
                $curHash = is_string($curRaw) ? hash('sha256', $curRaw) : '';
                if ($curHash !== (string)$raw['baseHash']) {
                    $addErr('base_hash_mismatch', $idx, 'scenarios', 'baseHash', "Файл сценария «{$filename}» изменился с момента чтения (baseHash не совпадает).", [
                        'current_sha256' => $curHash,
                        'hint' => 'Перечитайте файл через get_record (resource=scenarios) и используйте актуальный sha256 в качестве baseHash.',
                    ]);
                }
            }

            $rawContent = $raw['content'] ?? ($raw['data']['content'] ?? ($raw['data'] ?? null));
            if ($origType === 'copy' && isset($srcRead) && !empty($srcRead['ok'])) {
                $baseContent = $srcRead['content'];
                if (isset($raw['patch_json'])) {
                    if (!is_array($raw['patch_json']) || ($raw['patch_json'] !== [] && array_is_list($raw['patch_json']))) {
                        $addErr('invalid_patch_json', $idx, 'scenarios', 'patch_json', 'Поле patch_json должно быть JSON-объектом.');
                        continue;
                    }
                    $rawContent = ai_json_merge_patch($baseContent, $raw['patch_json']);
                } elseif ($rawContent === null) {
                    $rawContent = $baseContent;
                }
            } elseif ($type === 'update' && isset($raw['patch_json'])) {
                if (!is_array($raw['patch_json']) || ($raw['patch_json'] !== [] && array_is_list($raw['patch_json']))) {
                    $addErr('invalid_patch_json', $idx, 'scenarios', 'patch_json', 'Поле patch_json должно быть JSON-объектом.');
                    continue;
                }
                if ($fnCheck['exists']) {
                    $curRead = scenario_read_file($filename, $scenariosDir);
                    if (!$curRead['ok']) {
                        $addErr((string)($curRead['code'] ?? 'scenario_not_found'), $idx, 'scenarios', 'filename', (string)$curRead['error']);
                        continue;
                    }
                    $rawContent = ai_json_merge_patch($curRead['content'], $raw['patch_json']);
                }
            }

            $preValidated[$idx] = [
                'type' => $type,
                'resource' => 'scenarios',
                'filename' => $filename,
                'baseHash' => isset($raw['baseHash']) && is_string($raw['baseHash']) ? $raw['baseHash'] : null,
                'content' => $rawContent,
            ];
            continue;
        }

        $R = $resources[$resKey] ?? null;
        if ($R === null) {
            $knownRes = array_values(array_filter(array_keys($resources), static fn(string $k): bool => ai_can_write_resource($k, $role, $guestPages)));
            if (ai_can_write_resource('scenarios', $role, $guestPages)) {
                $knownRes[] = 'scenarios';
            }
            $sug = ai_schema_suggest_closest($resKey, $knownRes, 3);
            $extra = ['allowed' => $knownRes];
            if ($sug !== []) {
                $extra['did_you_mean'] = $sug;
                $extra['hint'] = 'Возможно, имелся в виду ресурс: ' . implode(', ', $sug) . '.';
            }
            $addErr('unknown_resource', $idx, $resKey, 'resource', "Неизвестный ресурс «{$resKey}».", $extra);
            continue;
        }
        $R['key'] = $resKey;
        if (!ai_can_write_resource($resKey, $role, $guestPages)) {
            $addErr('resource_forbidden', $idx, $resKey, 'resource', "Ресурс «{$resKey}» недоступен для изменения вашей учётной записи.");
            continue;
        }

        if ($type === 'create') {
            $tempIdRaw = $raw['tempId'] ?? null;
            if (!is_numeric($tempIdRaw) || (float)$tempIdRaw !== floor((float)$tempIdRaw)) {
                $addErr('invalid_temp_id', $idx, $resKey, 'tempId', 'Некорректный временный ID (tempId).');
                continue;
            }
            $tempId = (int)$tempIdRaw;
            if (!is_guest_temp_id($tempId)) {
                $addErr('invalid_temp_id', $idx, $resKey, 'tempId', 'Временный ID должен быть в диапазоне ' . GUEST_TEMP_ID_BASE . '..' . GUEST_TEMP_ID_MAX . '.');
                continue;
            }
            if (isset($tempKnown[$tempId])) {
                $addErr('duplicate_temp_id', $idx, $resKey, 'tempId', "Повторяющийся временный ID #{$tempId}.");
                continue;
            }
            $rawData = is_array($raw['data'] ?? null) ? $raw['data'] : [];

            if ($origType === 'copy') {
                $srcRawId = $raw['source_id'] ?? ($raw['from'] ?? ($raw['id'] ?? null));
                $allowZero = ($resKey === 'worlds');
                if ((!is_int($srcRawId) && !(is_string($srcRawId) && preg_match('/^-?\d+$/', trim($srcRawId)) === 1))
                    || (int)$srcRawId < ($allowZero ? 0 : 1) || is_guest_temp_id($srcRawId)) {
                    $addErr('invalid_id', $idx, $resKey, 'source_id', 'Операция copy требует корректный source_id существующей записи.');
                    continue;
                }
                if ($db === null) {
                    $addErr('db_required', $idx, $resKey, 'source_id', 'Для операции copy требуется подключение к базе данных.');
                    continue;
                }
                $srcRow = crud_fetch_row($db, $R, (int)$srcRawId);
                if ($srcRow === null) {
                    $addErr('record_not_found', $idx, $resKey, 'source_id', "Исходная запись {$R['title']} #{$srcRawId} не найдена для копирования.");
                    continue;
                }
                $decodedSrc = decode_json_cols($srcRow, $R['json'] ?? []);
                $cloned = [];
                foreach ($R['columns'] as $colName) {
                    if (array_key_exists($colName, $decodedSrc) && $decodedSrc[$colName] !== null) {
                        $cloned[$colName] = $decodedSrc[$colName];
                    }
                }
                $rawData = array_merge($cloned, $rawData);
            }

            if (isset($raw['patch_json'])) {
                if (!is_array($raw['patch_json']) || ($raw['patch_json'] !== [] && array_is_list($raw['patch_json']))) {
                    $addErr('invalid_patch_json', $idx, $resKey, 'patch_json', 'Поле patch_json должно быть объектом вида {"ColumnName": {...patch...}}.');
                    continue;
                }
                $jsonColSet = array_flip($R['json'] ?? []);
                foreach ($raw['patch_json'] as $pCol => $pVal) {
                    if (!isset($jsonColSet[(string)$pCol])) {
                        $addErr('invalid_patch_column', $idx, $resKey, (string)$pCol, "Поле «{$pCol}» не является JSON-колонкой ресурса «{$resKey}».", ['allowed' => $R['json'] ?? []]);
                        continue 2;
                    }
                    $curVal = $rawData[$pCol] ?? null;
                    if (is_string($curVal) && trim($curVal) !== '') {
                        $curVal = json_decode($curVal, true);
                    }
                    $rawData[$pCol] = ai_json_merge_patch(is_array($curVal) ? $curVal : [], $pVal);
                }
            }

            if ($rawData === [] || (array_is_list($rawData) && $rawData !== [])) {
                $addErr('empty_data', $idx, $resKey, 'data', 'Операция create требует непустой объект data.');
                continue;
            }
            $tempKnown[$tempId] = $resKey;
            $preValidated[$idx] = ['type' => 'create', 'resource' => $resKey, 'R' => $R, 'tempId' => $tempId, 'rawData' => $rawData];
            continue;
        }

        // update / delete
        $rawId = $raw['id'] ?? null;
        $allowZero = ($resKey === 'worlds');
        if ((!is_int($rawId) && !(is_string($rawId) && preg_match('/^-?\d+$/', trim($rawId)) === 1))
            || (int)$rawId < ($allowZero ? 0 : 1) || is_guest_temp_id($rawId)) {
            $addErr('invalid_id', $idx, $resKey, 'id', $allowZero
                ? "Поле id для «{$resKey}» должно быть целым числом >= 0."
                : "Поле id для «{$resKey}» должно быть положительным целым числом.");
            continue;
        }
        $id = (int)$rawId;
        $rk = "{$resKey}:{$id}";
        if (isset($rowTypeSeen[$rk]) && ($rowTypeSeen[$rk] === 'delete' || $type === 'delete')) {
            $addErr('conflicting_operations', $idx, $resKey, 'id', "Запись {$resKey} #{$id} не может одновременно изменяться и удаляться в одном пакете.");
            continue;
        }
        $rowTypeSeen[$rk] = $type;

        $expectedBefore = $raw['expected_before'] ?? null;
        if ($expectedBefore !== null && (!is_array($expectedBefore) || ($expectedBefore !== [] && array_is_list($expectedBefore)))) {
            $addErr('invalid_expected_before', $idx, $resKey, 'expected_before', 'Поле expected_before должно быть объектом ожидаемых текущих значений.');
            continue;
        }

        if ($type === 'delete') {
            $deletedMap[$rk] = true;
            $preValidated[$idx] = ['type' => 'delete', 'resource' => $resKey, 'R' => $R, 'id' => $id, 'rawData' => [], 'expected_before' => $expectedBefore];
            continue;
        }

        $rawData = is_array($raw['data'] ?? null) ? $raw['data'] : [];
        if (isset($raw['patch_json'])) {
            if (!is_array($raw['patch_json']) || ($raw['patch_json'] !== [] && array_is_list($raw['patch_json']))) {
                $addErr('invalid_patch_json', $idx, $resKey, 'patch_json', 'Поле patch_json должно быть объектом вида {"ColumnName": {...patch...}}.');
                continue;
            }
            $jsonColSet = array_flip($R['json'] ?? []);
            foreach (array_keys($raw['patch_json']) as $pCol) {
                if (!isset($jsonColSet[(string)$pCol])) {
                    $addErr('invalid_patch_column', $idx, $resKey, (string)$pCol, "Поле «{$pCol}» не является JSON-колонкой ресурса «{$resKey}».", ['allowed' => $R['json'] ?? []]);
                    continue 2;
                }
            }
            $existingRow = $db !== null ? crud_fetch_row($db, $R, $id) : null;
            if ($db !== null && $existingRow === null) {
                $addErr('record_not_found', $idx, $resKey, 'id', "Запись {$R['title']} #{$id} не найдена в базе данных.");
                continue;
            }
            $decodedExisting = $existingRow ? decode_json_cols($existingRow, $R['json'] ?? []) : [];
            foreach ($raw['patch_json'] as $pCol => $pVal) {
                $baseVal = $rawData[$pCol] ?? ($decodedExisting[$pCol] ?? []);
                if (is_string($baseVal) && trim($baseVal) !== '') {
                    $decBase = json_decode($baseVal, true);
                    $baseVal = is_array($decBase) ? $decBase : [];
                }
                $rawData[$pCol] = ai_json_merge_patch(is_array($baseVal) ? $baseVal : [], $pVal);
            }
        }

        if ($rawData === [] || (array_is_list($rawData) && $rawData !== [])) {
            $addErr('empty_data', $idx, $resKey, 'data', 'Операция update требует непустой объект data или patch_json.');
            continue;
        }
        $preValidated[$idx] = [
            'type' => 'update',
            'resource' => $resKey,
            'R' => $R,
            'id' => $id,
            'rawData' => $rawData,
            'expected_before' => $expectedBefore,
            'existingRow' => isset($existingRow) ? $existingRow : null,
        ];
        unset($existingRow);
    }

    // 2-й проход: проверка неизвестных полей, типов, enum/set, DSL, JSON, существования записей и ссылок.
    $normalizedOps = [];
    $tableToRes = ai_table_to_resource_map();
    $refExistCache = [];
    $pendingDbRefs = [];
    $similarCreateCounts = [];
    $similarCreateQueries = [];
    if ($db !== null) {
        foreach ($preValidated as $pv) {
            if ($pv['type'] === 'create' && ($pv['resource'] ?? '') !== 'scenarios' && !empty($pv['R']['label'])) {
                $rk = (string)$pv['resource'];
                $lv = $pv['rawData'][$pv['R']['label']] ?? null;
                if (is_string($lv) && mb_strlen(trim($lv), 'UTF-8') >= 3) {
                    $similarCreateCounts[$rk] = ($similarCreateCounts[$rk] ?? 0) + 1;
                    $similarCreateQueries[$rk][] = $lv;
                }
            }
        }
    }
    $similarBatchCache = [];
    $batchBoardQuestIds = [];

    foreach ($preValidated as $idx => $item) {
        $existing = null;
        if ($item['resource'] === 'scenarios') {
            if ($item['type'] !== 'delete') {
                $scCheck = scenario_validate_content($item['content'], $db, $tempKnown, $deletedMap);
                foreach ($scCheck['errors'] as $e) {
                    $addErr((string)$e['code'], $idx, 'scenarios', (string)$e['field'], (string)$e['message'], isset($e['allowed']) ? ['allowed' => $e['allowed']] : []);
                }
                foreach ($scCheck['warnings'] as $w) {
                    $warnings[] = array_merge($w, ['operationIndex' => $idx, 'resource' => 'scenarios']);
                }
                $placementCheck = ai_placement_validate_scenario_operation($db, $item['content'], $idx, $role, $guestPages);
                $errors = array_merge($errors, $placementCheck['errors']);
                $warnings = array_merge($warnings, $placementCheck['warnings']);
                $normContent = scenario_normalize_content($item['content']);
                if ($normContent['ok']) {
                    $normalizedOps[] = [
                        'type' => $item['type'],
                        'resource' => 'scenarios',
                        'filename' => $item['filename'],
                        'baseHash' => $item['baseHash'],
                        'data' => ['content' => $normContent['content']],
                    ];
                }
            } else {
                $normalizedOps[] = [
                    'type' => 'delete',
                    'resource' => 'scenarios',
                    'filename' => $item['filename'],
                    'baseHash' => $item['baseHash'],
                    'data' => [],
                ];
            }
            continue;
        }

        $R = $item['R'];
        $resKey = $item['resource'];
        $rawData = $item['rawData'];
        $unknownCols = array_values(array_diff(array_keys($rawData), $R['columns'], [$R['pk']]));
        if ($unknownCols) {
            foreach ($unknownCols as $uCol) {
                $sug = ai_schema_suggest_closest((string)$uCol, $R['columns'], 3);
                $extra = ['allowed' => $R['columns']];
                if ($sug !== []) {
                    $extra['did_you_mean'] = $sug;
                    $extra['hint'] = 'Возможно, вы имели в виду: ' . implode(', ', $sug) . '.';
                }
                $addErr('unknown_field', $idx, $resKey, (string)$uCol, "Поле «{$uCol}» не существует в ресурсе «{$resKey}».", $extra);
            }
            continue;
        }

        // Проверка существования целевой записи и expected_before для update/delete.
        if ($db !== null && $item['type'] !== 'create') {
            $existing = $item['existingRow'] ?? crud_fetch_row($db, $R, (int)$item['id']);
            if ($existing === null) {
                $addErr('record_not_found', $idx, $resKey, 'id', "Запись {$R['title']} #{$item['id']} не найдена в базе данных.");
                continue;
            }
            if (!empty($item['expected_before']) && is_array($item['expected_before'])) {
                $decodedCur = decode_json_cols($existing, $R['json'] ?? []);
                foreach ($item['expected_before'] as $eCol => $eVal) {
                    $curVal = $decodedCur[$eCol] ?? null;
                    if (is_array($eVal) || is_array($curVal)) {
                        $same = json_encode($curVal) === json_encode($eVal);
                    } else {
                        $same = (string)$curVal === (string)$eVal;
                    }
                    if (!$same) {
                        $addErr('version_conflict', $idx, $resKey, (string)$eCol, "Запись {$R['title']} #{$item['id']} изменилась в БД: поле «{$eCol}» больше не совпадает с expected_before.");
                        continue 2;
                    }
                }
            }
        }

        $dbData = [];
        if ($item['type'] !== 'delete') {
            try {
                $dbData = cr_normalize_data($R, $rawData);
            } catch (Throwable $e) {
                $addErr('invalid_data', $idx, $resKey, 'data', editor_safe_message($e));
                continue;
            }

            $fieldCheck = ai_schema_validate_db_record(
                $resKey,
                $item['type'],
                $rawData,
                $dbData,
                $idx,
                $db,
                $tempKnown,
                $deletedMap,
                $item['id'] ?? null
            );
            foreach ($fieldCheck['errors'] as $e) {
                $errors[] = $e;
            }
            foreach ($fieldCheck['warnings'] as $w) {
                $warnings[] = $w;
            }
            $existingForPlacement = $item['existingRow'] ?? $existing;
            $placementCheck = ai_placement_validate_db_operation(
                $db,
                $resKey,
                $item['type'],
                $rawData,
                is_array($existingForPlacement) ? $existingForPlacement : null,
                $idx,
                $role,
                $guestPages
            );
            $errors = array_merge($errors, $placementCheck['errors']);
            $warnings = array_merge($warnings, $placementCheck['warnings']);

            if ($resKey === 'quest_board_links' && array_key_exists('QuestID', $dbData) && is_numeric($dbData['QuestID'])) {
                $qIdVal = (int)$dbData['QuestID'];
                if ($qIdVal > 0) {
                    if (isset($batchBoardQuestIds[$qIdVal])) {
                        $addErr(
                            'duplicate_unique_key',
                            $idx,
                            $resKey,
                            'QuestID',
                            "Квест #{$qIdVal} уже назначается на доску в операции #{$batchBoardQuestIds[$qIdVal]} этого пакета."
                        );
                    } else {
                        $batchBoardQuestIds[$qIdVal] = $idx;
                    }
                }
            }

            // Предупреждение о похожих существующих записях при создании (анти-дубли).
            // Проверка read-only: не блокирует заявку, а подсказывает AI перепроверить.
            // При нескольких create в одном ресурсе загружаем таблицу 1 раз и переиспользуем биграммы.
            if ($db !== null && $item['type'] === 'create' && !empty($R['label'])) {
                $labelVal = $rawData[$R['label']] ?? null;
                if (is_string($labelVal) && mb_strlen(trim($labelVal), 'UTF-8') >= 3) {
                    try {
                        if (($similarCreateCounts[$resKey] ?? 0) >= 2) {
                            if (!array_key_exists($resKey, $similarBatchCache)) {
                                $similarBatchCache[$resKey] = ai_find_similar_prepare_index(
                                    $db,
                                    $resKey,
                                    $similarCreateQueries[$resKey] ?? [],
                                    $role,
                                    $guestPages
                                );
                            }
                            $similar = ai_find_similar_from_index($similarBatchCache[$resKey], $labelVal, 3, 0.62);
                        } else {
                            $similar = ai_find_similar_records($db, $resKey, $labelVal, 3, $role, $guestPages, 0.62);
                        }
                        if (is_array($similar) && $similar['candidates'] !== []) {
                            $list = [];
                            foreach ($similar['candidates'] as $cand) {
                                $list[] = $resKey . '#' . $cand['id'] . ' «' . $cand['label'] . '» (' . $cand['score_percent'] . '%)';
                            }
                            $warnings[] = [
                                'code' => 'similar_records_found',
                                'operationIndex' => $idx,
                                'resource' => $resKey,
                                'field' => (string)$R['label'],
                                'message' => 'Похожи на уже существующие записи: ' . implode('; ', $list) . '. Проверьте дубликаты (action=similar).',
                                'similar' => $similar['candidates'],
                            ];
                        }
                    } catch (Throwable) {
                        // Поиск похожих — необязательная подсказка: сбой запроса не должен ломать валидацию.
                    }
                }
            }

            // Проверка всех ссылок (прямых и вложенных JSON/DSL); DB-существование проверяется пакетом ниже.
            $lookups = ai_schema_lookups();
            foreach (editor_data_references($resKey, $dbData) as $ref) {
                $rawTarget = (string)$ref['target'];
                if (isset($resources[$rawTarget])) {
                    $targetRes = $rawTarget;
                    $targetTable = $resources[$rawTarget]['table'];
                } elseif (isset($lookups[$rawTarget])) {
                    $targetRes = $rawTarget;
                    $targetTable = $lookups[$rawTarget]['table'];
                } else {
                    $targetTable = $rawTarget;
                    $targetRes = $tableToRes[$targetTable] ?? '';
                }
                $refId = (int)$ref['id'];

                if ($targetRes !== '' && isset($deletedMap["{$targetRes}:{$refId}"])) {
                    $addErr('deleted_reference_target', $idx, $resKey, $ref['column'], "Поле «{$ref['column']}» ссылается на {$targetTable} #{$refId}, удаляемую в этом же запросе.");
                    continue;
                }
                if (is_guest_temp_id($refId)) {
                    if (!isset($tempKnown[$refId])) {
                        $addErr('missing_temp_reference', $idx, $resKey, $ref['column'], "Временный ID #{$refId} в поле «{$ref['column']}» отсутствует среди создаваемых записей этого запроса.");
                    } elseif ($targetRes !== '' && $tempKnown[$refId] !== $targetRes) {
                        $addErr('invalid_reference_target', $idx, $resKey, $ref['column'], "Поле «{$ref['column']}»: временный ID #{$refId} относится к «{$tempKnown[$refId]}», а требуется «{$targetRes}».");
                    }
                    continue;
                }
                if ($db !== null && ($targetTable === 'tw_worlds' ? $refId >= 0 : $refId > 0)) {
                    $pendingDbRefs[] = [
                        'idx' => $idx,
                        'res' => $resKey,
                        'col' => (string)$ref['column'],
                        'table' => $targetTable,
                        'id' => $refId,
                    ];
                }
            }
        }

        $normalizedOps[] = [
            'type' => $item['type'],
            'resource' => $resKey,
            'id' => $item['id'] ?? null,
            'tempId' => $item['tempId'] ?? null,
            'data' => $rawData,
        ];
    }

    // Пакетная проверка существования всех внешних ссылок: 1 SELECT ... WHERE ID IN (...) на таблицу вместо N.
    if ($db !== null && $pendingDbRefs !== []) {
        $idsByTable = [];
        foreach ($pendingDbRefs as $pr) {
            $t = $pr['table'];
            $idVal = $pr['id'];
            $cKey = "{$t}:{$idVal}";
            if (!array_key_exists($cKey, $refExistCache)) {
                $idsByTable[$t][$idVal] = true;
            }
        }
        foreach ($idsByTable as $targetTable => $idSet) {
            $ids = array_keys($idSet);
            if (!ai_table_exists($db, $targetTable)) {
                foreach ($ids as $idVal) {
                    $refExistCache["{$targetTable}:{$idVal}"] = true;
                }
                continue;
            }
            $tblSql = editor_identifier($targetTable, 'table');
            $foundIds = [];
            foreach (array_chunk($ids, 200) as $chunk) {
                $ph = implode(', ', array_fill(0, count($chunk), '?'));
                $stmt = $db->prepare("SELECT `ID` FROM `$tblSql` WHERE `ID` IN ($ph)");
                if ($stmt) {
                    $stmt->bind_param(str_repeat('i', count($chunk)), ...$chunk);
                    $stmt->execute();
                    $res = $stmt->get_result();
                    while ($r = $res->fetch_row()) {
                        $foundIds[(int)$r[0]] = true;
                    }
                    $stmt->close();
                } else {
                    foreach ($chunk as $idVal) {
                        $foundIds[$idVal] = true;
                    }
                }
            }
            foreach ($ids as $idVal) {
                $refExistCache["{$targetTable}:{$idVal}"] = isset($foundIds[$idVal]);
            }
        }
        foreach ($pendingDbRefs as $pr) {
            $cKey = "{$pr['table']}:{$pr['id']}";
            if (empty($refExistCache[$cKey])) {
                $addErr('missing_reference', $pr['idx'], $pr['res'], $pr['col'], "Поле «{$pr['col']}» ссылается на несуществующую запись {$pr['table']} #{$pr['id']}.");
            }
        }
    }

    // Проверяем нормализацию и порядок зависимостей (вкл. циклы FK) через change-requests-lib.
    if ($errors === [] && $normalizedOps !== []) {
        try {
            cr_normalize_ops($normalizedOps, $maxOps);
        } catch (Throwable $e) {
            $addErr('dependency_or_order_error', null, '', null, editor_safe_message($e));
        }
    }

    $danger = $normalizedOps !== []
        ? ai_detect_dangerous_operations($db, $normalizedOps, $scenariosDir)
        : ['requires_confirmation' => false, 'dangerous_actions' => []];

    // Stable AI error envelope: keep the legacy keys and add explicit aliases
    // for clients that use op_index/path/message_ru/suggested_fix.
    foreach ($errors as &$issue) {
        $issue['op_index'] ??= $issue['operationIndex'] ?? null;
        $issue['message_ru'] ??= (string)($issue['message'] ?? '');
        $issue['hint'] ??= 'Исправьте поле и повторите validate; автоматическое исправление не выполняется.';
        if (!array_key_exists('suggested_fix', $issue)) {
            $issue['suggested_fix'] = isset($issue['did_you_mean']) ? $issue['did_you_mean'] : null;
        }
        if (!isset($issue['path'])) {
            $field = (string)($issue['field'] ?? '');
            $issue['path'] = $field !== '' ? (str_contains($field, '.') ? $field : 'data.' . $field) : 'operations';
        }
    }
    unset($issue);
    foreach ($warnings as &$issue) {
        $issue['op_index'] ??= $issue['operationIndex'] ?? null;
        $issue['message_ru'] ??= (string)($issue['message'] ?? '');
        $issue['hint'] ??= 'Это предупреждение не блокирует validate.';
        if (!array_key_exists('suggested_fix', $issue)) {
            $issue['suggested_fix'] = isset($issue['did_you_mean']) ? $issue['did_you_mean'] : null;
        }
        if (!isset($issue['path'])) {
            $field = (string)($issue['field'] ?? '');
            $issue['path'] = $field !== '' ? (str_contains($field, '.') ? $field : 'data.' . $field) : 'operations';
        }
    }
    unset($issue);

    return [
        'valid' => ($errors === []),
        'errors' => $errors,
        'warnings' => $warnings,
        'normalized_operations' => $normalizedOps,
        'resolved_refs' => $resolvedRefs,
        'required_scopes' => array_keys($requiredScopes),
        'requires_confirmation' => $danger['requires_confirmation'],
        'dangerous_actions' => $danger['dangerous_actions'],
    ];
}

/** Добавление компактного path-level JSON diff в результат анализа cr_analyze. */
function ai_enrich_analysis_diffs(array $analysis): array
{
    if (!isset($analysis['operations']) || !is_array($analysis['operations'])) {
        return $analysis;
    }
    foreach ($analysis['operations'] as &$op) {
        if (!isset($op['changes']) || !is_array($op['changes'])) {
            continue;
        }
        foreach ($op['changes'] as &$change) {
            if (empty($change['json'])) {
                continue;
            }
            $beforeVal = is_string($change['before'] ?? null) ? json_decode($change['before'], true) : ($change['before'] ?? null);
            $afterVal = is_string($change['after'] ?? null) ? json_decode($change['after'], true) : ($change['after'] ?? null);
            if ($beforeVal !== null || $afterVal !== null) {
                $change['json_diff'] = scenario_json_diff($beforeVal, $afterVal);
            }
        }
        unset($change);
    }
    unset($op);
    return $analysis;
}

// ════════════════════════════════════════════════════════════════════════════
//  Search & Verify (v2): анализ сценариев, похожие записи и серверная проверка
//  patch_json перед отправкой заявки (verify-before-propose).
//
//  Канонический безопасный цикл AI-агента:
//    1) GET  action=analyze&resource=scenarios[&id=file.json]  — структура сценария,
//       зависимости (боты/предметы/миры) и места переиспользования компонентов;
//    2) GET  action=similar&resource=<res>&name=<…>            — поиск похожих
//       существующих записей до создания новой (анти-дубли);
//    3) GET  action=get …                                      — исходная запись + baseHash;
//    4) POST action=apply_patch {patch_json}                   — серверное слияние,
//       расшифровка diff и повторная проверка результата БЕЗ записи в БД/файлы;
//    5) POST action=propose                                     — только чистого пакета.
//
//  Все функции в этом разделе read-only: они ничего не пишут в игровую БД и
//  на диск, не расходуют cooldown и не требуют confirm_dangerous.
// ════════════════════════════════════════════════════════════════════════════

/** Нормализация текста для сравнения похожести: lowercase, «ё»→«е», пунктуация → пробел. */
function ai_normalize_search_text(string $s): string
{
    $s = mb_strtolower($s, 'UTF-8');
    $s = str_replace('ё', 'е', $s);
    $s = preg_replace('/[^\p{L}\p{N}]+/u', ' ', $s) ?? '';
    $s = preg_replace('/\s+/u', ' ', $s) ?? '';
    return trim($s);
}

/** Бигграммы строки с обрамляющими пробелами (для Dice-коэффициента). */
function ai_text_bigrams(string $s): array
{
    $padded = ' ' . $s . ' ';
    $plen = mb_strlen($padded, 'UTF-8');
    $out = [];
    for ($i = 0; $i + 2 <= $plen; $i++) {
        $out[] = mb_substr($padded, $i, 2, 'UTF-8');
    }
    return $out;
}

/** Быстрый расчёт Dice + substring similarity по предвычисленным нормализованным строкам и биграммам. */
function ai_similarity_score_precomputed(
    string $na,
    int $lenA,
    array $g1,
    int $sumG1,
    string $nb,
    int $lenB,
    array $g2,
    int $sumG2
): float {
    if ($na === '' || $nb === '') {
        return 0.0;
    }
    if ($na === $nb) {
        return 1.0;
    }
    if (str_contains($na, $nb) || str_contains($nb, $na)) {
        $shorter = (float)min($lenA, $lenB);
        $longer = (float)max($lenA, $lenB);
        return round(0.7 + 0.3 * ($shorter / $longer), 4);
    }
    $inter = 0;
    foreach ($g1 as $gram => $n) {
        if (isset($g2[$gram])) {
            $inter += min($n, $g2[$gram]);
        }
    }
    $total = $sumG1 + $sumG2;
    return $total > 0 ? round((2 * $inter) / $total, 4) : 0.0;
}

/**
 * Предзагрузка и индексирование кандидатов для пакетной проверки дублей (1 SQL на ресурс вместо N).
 *
 * @param string[] $queries
 * @return array<int, array{id:int, label:string, norm:string, len:int, grams:array<string, int>, sum:int}>|null
 */
function ai_find_similar_prepare_index(
    mysqli $db,
    string $resource,
    array $queries,
    string $role = EDITOR_ROLE_GUEST,
    ?array $guestPages = null
): ?array {
    $resources = editor_resources();
    $lookups = ai_schema_lookups();
    $table = null;
    $pk = 'ID';
    $label = null;
    if (isset($resources[$resource])) {
        if (!ai_can_read_resource($resource, $role, $guestPages)) {
            return null;
        }
        $table = (string)$resources[$resource]['table'];
        $pk = (string)$resources[$resource]['pk'];
        $label = $resources[$resource]['label'] ?? null;
    } elseif (isset($lookups[$resource])) {
        if (!ai_can_read_resource($resource, $role, $guestPages)) {
            return null;
        }
        $table = (string)$lookups[$resource]['table'];
        $pk = (string)($lookups[$resource]['pk'] ?? 'ID');
        $label = $lookups[$resource]['label'] ?? null;
    } else {
        return null;
    }
    if ($label === null) {
        return [];
    }

    $tableId = editor_identifier($table, 'table');
    $pkId = editor_identifier($pk, 'pk');
    $labelId = editor_identifier((string)$label, 'label');

    // Объединяем поисковые токены всех создаваемых записей; при <=20 токенах фильтруем в SQL.
    $allTokens = [];
    $allHaveTokens = true;
    foreach ($queries as $q) {
        $nq = ai_normalize_search_text($q);
        $toks = preg_split('/\s+/u', $nq) ?: [];
        $toks = array_values(array_unique(array_filter($toks, static fn(string $t): bool => mb_strlen($t, 'UTF-8') >= 3)));
        if ($toks === []) {
            $allHaveTokens = false;
            break;
        }
        usort($toks, static fn(string $a, string $b): int => mb_strlen($b, 'UTF-8') <=> mb_strlen($a, 'UTF-8'));
        foreach (array_slice($toks, 0, 4) as $tok) {
            $allTokens[$tok] = true;
        }
    }

    $where = '';
    $types = '';
    $params = [];
    if ($allHaveTokens && $allTokens !== [] && count($allTokens) <= 20) {
        $parts = [];
        foreach (array_keys($allTokens) as $token) {
            $parts[] = "LOWER(CAST(`{$labelId}` AS CHAR)) LIKE ?";
            $types .= 's';
            $params[] = '%' . $token . '%';
        }
        $where = ' WHERE (' . implode(' OR ', $parts) . ')';
    }

    $sql = "SELECT `{$pkId}`, `{$labelId}` FROM `{$tableId}`{$where} ORDER BY `{$pkId}` ASC LIMIT 1500";
    $stmt = $db->prepare($sql);
    if ($stmt === false) {
        return [];
    }
    if ($types !== '') {
        $stmt->bind_param($types, ...$params);
    }
    $stmt->execute();
    $res = $stmt->get_result();
    $index = [];
    if ($res) {
        while ($row = $res->fetch_assoc()) {
            $labelValue = (string)($row[$label] ?? '');
            if (trim($labelValue) === '') {
                continue;
            }
            $id = (int)($row[$pk] ?? 0);
            if (is_guest_temp_id($id)) {
                continue;
            }
            $norm = ai_normalize_search_text($labelValue);
            if ($norm === '') {
                continue;
            }
            $grams = array_count_values(ai_text_bigrams($norm));
            $index[] = [
                'id' => $id,
                'label' => $labelValue,
                'norm' => $norm,
                'len' => mb_strlen($norm, 'UTF-8'),
                'grams' => $grams,
                'sum' => array_sum($grams),
            ];
        }
    }
    $stmt->close();
    return $index;
}

/**
 * Поиск похожих записей по предвычисленному индексу `ai_find_similar_prepare_index()`.
 *
 * @param array<int, array{id:int, label:string, norm:string, len:int, grams:array<string, int>, sum:int}>|null $index
 */
function ai_find_similar_from_index(?array $index, string $query, int $limit = 5, float $threshold = 0.35): ?array
{
    if ($index === null) {
        return null;
    }
    $limit = clamp_int($limit, 1, 25, 5);
    $normQuery = ai_normalize_search_text($query);
    $lenQ = mb_strlen($normQuery, 'UTF-8');
    if ($lenQ < 2) {
        return ['candidates' => [], 'scanned' => 0, 'threshold' => $threshold];
    }
    $g1 = array_count_values(ai_text_bigrams($normQuery));
    $sumG1 = array_sum($g1);

    $candidates = [];
    foreach ($index as $entry) {
        $score = ai_similarity_score_precomputed(
            $normQuery,
            $lenQ,
            $g1,
            $sumG1,
            $entry['norm'],
            $entry['len'],
            $entry['grams'],
            $entry['sum']
        );
        if ($score < $threshold) {
            continue;
        }
        $candidates[] = [
            'id' => $entry['id'],
            'label' => $entry['label'],
            'score' => $score,
            'score_percent' => (int)round($score * 100),
        ];
    }
    usort($candidates, static fn(array $a, array $b): int => $b['score'] <=> $a['score'] ?: $a['id'] <=> $b['id']);
    return ['candidates' => array_slice($candidates, 0, $limit), 'scanned' => count($index), 'threshold' => $threshold];
}

/**
 * Поиск похожих существующих записей по названию (анти-дубли).
 * Используется endpoint action=similar и автоматическим предупреждением
 * similar_records_found при создании записей.
 *
 * Токены предфильтра содержат только буквы и цифры после нормализации,
 * поэтому LIKE без ESCAPE здесь безопасен (диких символов %/_ в них нет).
 *
 * @return array{candidates: array<int, array{id:int, label:string, score:float, score_percent:int}>, scanned: int, threshold: float}|null
 *         null — ресурс неизвестен или запрещён читающему актору.
 */
function ai_find_similar_records(mysqli $db, string $resource, string $query, int $limit = 5, string $role = EDITOR_ROLE_GUEST, ?array $guestPages = null, float $threshold = 0.35): ?array
{
    $resources = editor_resources();
    $lookups = ai_schema_lookups();
    $table = null;
    $pk = 'ID';
    $label = null;
    if (isset($resources[$resource])) {
        if (!ai_can_read_resource($resource, $role, $guestPages)) {
            return null;
        }
        $table = (string)$resources[$resource]['table'];
        $pk = (string)$resources[$resource]['pk'];
        $label = $resources[$resource]['label'] ?? null;
    } elseif (isset($lookups[$resource])) {
        if (!ai_can_read_resource($resource, $role, $guestPages)) {
            return null;
        }
        $table = (string)$lookups[$resource]['table'];
        $pk = (string)($lookups[$resource]['pk'] ?? 'ID');
        $label = $lookups[$resource]['label'] ?? null;
    } else {
        return null;
    }

    $limit = clamp_int($limit, 1, 25, 5);
    if ($label === null) {
        return ['candidates' => [], 'scanned' => 0, 'threshold' => $threshold];
    }
    $normQuery = ai_normalize_search_text($query);
    $lenQ = mb_strlen($normQuery, 'UTF-8');
    if ($lenQ < 2) {
        return ['candidates' => [], 'scanned' => 0, 'threshold' => $threshold];
    }

    $tableId = editor_identifier($table, 'table');
    $pkId = editor_identifier($pk, 'pk');
    $labelId = editor_identifier((string)$label, 'label');

    $tokens = preg_split('/\s+/u', $normQuery) ?: [];
    $tokens = array_values(array_unique(array_filter($tokens, static fn(string $t): bool => mb_strlen($t, 'UTF-8') >= 3)));
    usort($tokens, static fn(string $a, string $b): int => mb_strlen($b, 'UTF-8') <=> mb_strlen($a, 'UTF-8'));
    $tokens = array_slice($tokens, 0, 6);

    $where = '';
    $types = '';
    $params = [];
    if ($tokens !== []) {
        $parts = [];
        foreach ($tokens as $token) {
            $parts[] = "LOWER(CAST(`{$labelId}` AS CHAR)) LIKE ?";
            $types .= 's';
            $params[] = '%' . $token . '%';
        }
        $where = ' WHERE (' . implode(' OR ', $parts) . ')';
    }

    $sql = "SELECT `{$pkId}`, `{$labelId}` FROM `{$tableId}`{$where} ORDER BY `{$pkId}` ASC LIMIT 300";
    $stmt = $db->prepare($sql);
    if ($stmt === false) {
        return ['candidates' => [], 'scanned' => 0, 'threshold' => $threshold];
    }
    if ($types !== '') {
        $stmt->bind_param($types, ...$params);
    }
    $stmt->execute();
    $res = $stmt->get_result();
    $rows = [];
    if ($res) {
        while ($row = $res->fetch_assoc()) {
            $rows[] = $row;
        }
    }
    $stmt->close();

    // Предвычисляем биграммы запроса один раз вместо пересчёта на каждой строке.
    $g1 = array_count_values(ai_text_bigrams($normQuery));
    $sumG1 = array_sum($g1);

    $candidates = [];
    foreach ($rows as $row) {
        $labelValue = (string)($row[$label] ?? '');
        if (trim($labelValue) === '') {
            continue;
        }
        $id = (int)($row[$pk] ?? 0);
        if (is_guest_temp_id($id)) {
            continue;
        }
        $nb = ai_normalize_search_text($labelValue);
        if ($nb === '') {
            continue;
        }
        $lenB = mb_strlen($nb, 'UTF-8');
        if ($normQuery === $nb) {
            $score = 1.0;
        } elseif (str_contains($normQuery, $nb) || str_contains($nb, $normQuery)) {
            $shorter = (float)min($lenQ, $lenB);
            $longer = (float)max($lenQ, $lenB);
            $score = round(0.7 + 0.3 * ($shorter / $longer), 4);
        } else {
            $g2 = array_count_values(ai_text_bigrams($nb));
            $score = ai_similarity_score_precomputed($normQuery, $lenQ, $g1, $sumG1, $nb, $lenB, $g2, array_sum($g2));
        }
        if ($score < $threshold) {
            continue;
        }
        $candidates[] = ['id' => $id, 'label' => $labelValue, 'score' => $score, 'score_percent' => (int)round($score * 100)];
    }
    usort($candidates, static fn(array $a, array $b): int => $b['score'] <=> $a['score'] ?: $a['id'] <=> $b['id']);
    return ['candidates' => array_slice($candidates, 0, $limit), 'scanned' => count($rows), 'threshold' => $threshold];
}

/** Инвентаризация типов компонентов шагов сценария (частоты и шаги появления). */
function ai_scenario_component_inventory(array $content): array
{
    $known = array_flip(scenario_known_component_types());
    $legacy = scenario_component_aliases();
    $inventory = [];
    $total = 0;
    $steps = $content['steps'] ?? [];
    if (is_array($steps)) {
        foreach ($steps as $idx => $step) {
            if (!is_array($step)) {
                continue;
            }
            $sid = isset($step['id']) && is_scalar($step['id']) && trim((string)$step['id']) !== ''
                ? (string)$step['id']
                : ('step_' . $idx);
            $comps = $step['components'] ?? [];
            if (!is_array($comps)) {
                continue;
            }
            foreach ($comps as $comp) {
                if (!is_array($comp)) {
                    continue;
                }
                $type = isset($comp['type']) && is_string($comp['type']) ? trim($comp['type']) : '';
                if ($type === '') {
                    continue;
                }
                $total++;
                if (!isset($inventory[$type])) {
                    $inventory[$type] = [
                        'type' => $type,
                        'count' => 0,
                        'steps' => [],
                        'status' => isset($known[$type]) ? 'known' : (isset($legacy[$type]) ? 'legacy' : 'unknown'),
                        // устаревшее имя: компонент, который его заменил
                        'replacement' => $legacy[$type] ?? null,
                    ];
                }
                $inventory[$type]['count']++;
                if (!in_array($sid, $inventory[$type]['steps'], true)) {
                    $inventory[$type]['steps'][] = $sid;
                }
            }
        }
    }
    $items = array_values($inventory);
    usort($items, static fn(array $a, array $b): int => $b['count'] <=> $a['count'] ?: strcmp($a['type'], $b['type']));
    $unknown = array_values(array_map(
        static fn(array $item): string => $item['type'],
        array_filter($items, static fn(array $item): bool => $item['status'] === 'unknown')
    ));
    return ['items' => $items, 'total' => $total, 'unknown_types' => $unknown];
}

/** Поиск входящих ссылок на сценарий в tw_items_list.Data (use_scenario.name) с SQL-префильтром. */
function ai_scenario_find_inbound_items(mysqli $db, string $filename, string $role, ?array $guestPages = null): array
{
    $inbound = [];
    if (!ai_can_read_resource('items', $role, $guestPages) || !ai_table_exists($db, 'tw_items_list')) {
        return $inbound;
    }
    $base = preg_replace('/\.json$/i', '', $filename);
    $likePat = '%' . $base . '%';
    $stmt = $db->prepare("SELECT `ID`, `Name`, `Data` FROM `tw_items_list` WHERE `Data` IS NOT NULL AND `Data` <> '' AND `Data` LIKE ?");
    if ($stmt) {
        $stmt->bind_param('s', $likePat);
        $stmt->execute();
        $res = $stmt->get_result();
        while ($row = $res->fetch_assoc()) {
            $decoded = json_decode((string)$row['Data'], true);
            $scName = is_array($decoded) ? (string)($decoded['use_scenario']['name'] ?? '') : '';
            if ($scName !== '' && ($scName === $filename || $scName === $base)) {
                $inbound[] = [
                    'source_resource' => 'items',
                    'source_table' => 'tw_items_list',
                    'record_id' => (int)$row['ID'],
                    'record_label' => (string)$row['Name'],
                    'field' => 'Data',
                    'path' => 'use_scenario.name',
                ];
            }
        }
        $stmt->close();
    }
    return $inbound;
}

/** Анализ одного файла сценария: компоненты, зависимости (боты/предметы/миры), входящие связи и переиспользование. */
function ai_analyze_scenario(mysqli $db, string $filename, string $role, ?array $guestPages = null, ?string $scenariosDir = null): array
{
    $read = scenario_read_file($filename, $scenariosDir);
    if (!$read['ok']) {
        throw new CrInputError(
            (string)($read['error'] ?? 'Файл сценария не найден.'),
            ($read['code'] ?? '') === 'scenario_not_found' ? 404 : 400,
            ['code' => (string)($read['code'] ?? 'scenario_not_found')]
        );
    }
    $content = $read['content'];
    $inventory = ai_scenario_component_inventory($content);

    $rawRefs = $read['references'] ?? scenario_extract_references($content);
    $batchPairs = [];
    foreach ($rawRefs as $ref) {
        $batchPairs[] = ['target' => (string)$ref['target'], 'id' => (int)$ref['id']];
    }
    $resolvedMap = ai_resolve_targets_batch($db, $batchPairs, $role, $guestPages);

    $resolved = [];
    $missing = [];
    $byTable = [];
    foreach ($rawRefs as $ref) {
        $target = (string)$ref['target'];
        $id = (int)$ref['id'];
        $t = $resolvedMap[$target . ':' . $id] ?? ai_resolve_target_summary($db, $target, $id, $role, $guestPages);
        $entry = [
            'path' => (string)$ref['path'],
            'target' => $target,
            'resource' => $t['target_resource'] ?? null,
            'id' => $id,
            'accessible' => (bool)($t['accessible'] ?? false),
            'exists' => $t['exists'] ?? null,
            'label' => $t['label'] ?? null,
        ];
        $resolved[] = $entry;
        if ($entry['accessible'] && $entry['exists'] === false) {
            $missing[] = $entry;
        }
        $byTable[$target][] = $id;
    }
    $dependencies = [];
    foreach ($byTable as $table => $ids) {
        $missingCount = 0;
        foreach ($resolved as $entry) {
            if ($entry['target'] === $table && $entry['accessible'] && $entry['exists'] === false) {
                $missingCount++;
            }
        }
        $dependencies[] = [
            'table' => $table,
            'resource' => ai_table_to_resource_map()[$table] ?? null,
            'references' => count($ids),
            'unique_ids' => count(array_unique($ids)),
            'missing' => $missingCount,
        ];
    }
    usort($dependencies, static fn(array $a, array $b): int => strcmp($a['table'], $b['table']));

    $inbound = [];
    try {
        $inbound = ai_scenario_find_inbound_items($db, (string)$read['filename'], $role, $guestPages);
    } catch (Throwable) {
        $inbound = [];
    }

    $usedTypes = array_column($inventory['items'], 'type');
    $reuse = [];
    if ($usedTypes !== []) {
        foreach (scenario_list_files('', $scenariosDir) as $meta) {
            if (($meta['filename'] ?? '') === $read['filename']) {
                continue;
            }
            $metaSummary = is_array($meta['summary'] ?? null) ? $meta['summary'] : [];
            $otherTypes = $metaSummary['component_types'] ?? [];
            $shared = array_values(array_intersect($usedTypes, is_array($otherTypes) ? $otherTypes : []));
            if ($shared === []) {
                continue;
            }
            $reuse[] = [
                'filename' => (string)$meta['filename'],
                'shared_components' => $shared,
                'shared_count' => count($shared),
                'steps_count' => $metaSummary['steps_count'] ?? null,
            ];
        }
        usort($reuse, static fn(array $a, array $b): int => $b['shared_count'] <=> $a['shared_count'] ?: strcmp($a['filename'], $b['filename']));
        $reuse = array_slice($reuse, 0, 10);
    }

    return [
        'filename' => $read['filename'],
        'bytes' => $read['bytes'],
        'sha256' => $read['sha256'],
        'baseHash' => $read['sha256'],
        'updated_at' => $read['updated_at'],
        'summary' => $read['summary'],
        'components' => $inventory['items'],
        'component_total' => $inventory['total'],
        'unknown_component_types' => $inventory['unknown_types'],
        'references' => $resolved,
        'missing_references' => $missing,
        'dependencies' => $dependencies,
        'dependency_ok' => $missing === [],
        'inbound' => $inbound,
        'reuse' => $reuse,
        // mistakes that pass the validator but play badly (see ai_scenario_guide_pitfalls)
        'design_hints' => ai_scenario_design_hints($content),
        'guide' => 'GET action=scenario_guide (sections: ' . implode(', ', ai_scenario_guide_sections()) . ')',
    ];
}

/** Hosts of scenarios stored in the game DB: resource => [JSON column, on_* blocks the server runs]. */
function ai_embedded_scenario_hosts(): array
{
    return [
        'dungeons' => ['column' => 'Scenario', 'blocks' => []],
        'items' => ['column' => 'ScenarioData', 'blocks' => ['on_got', 'on_lost', 'on_equip', 'on_unequip', 'on_use']],
        'quest_bots' => ['column' => 'ScenarioData', 'blocks' => ['on_recieve_objectives', 'on_complete_objectives', 'on_end']],
    ];
}

/**
 * Analysis of a scenario that lives in a DB column (dungeons.Scenario, items.ScenarioData,
 * quest_bots.ScenarioData): how the server will run it, validation, references and design hints.
 */
function ai_analyze_embedded_scenario(mysqli $db, string $resource, string $rawId, string $role, ?array $guestPages = null): array
{
    $hosts = ai_embedded_scenario_hosts();
    if (!isset($hosts[$resource])) {
        throw new CrInputError('Сценарии в БД хранятся в dungeons, items и quest_bots.', 400, ['code' => 'unsupported_resource', 'field' => 'source', 'allowed' => array_keys($hosts)]);
    }
    if (!ai_can_read_resource($resource, $role, $guestPages)) {
        throw new CrInputError("Доступ к ресурсу «{$resource}» запрещён вашей учётной записи.", 403, ['code' => 'resource_forbidden', 'field' => 'source']);
    }
    $id = crud_record_id($rawId, $resource);
    if ($id === null) {
        throw new CrInputError('Некорректный ID записи.', 400, ['code' => 'invalid_id', 'field' => 'id']);
    }
    $R = editor_resources()[$resource] + ['key' => $resource];
    $row = crud_fetch_row($db, $R, $id);
    if ($row === null) {
        throw new CrInputError("Запись {$resource} #{$id} не найдена.", 404, ['code' => 'record_not_found', 'field' => 'id']);
    }
    $host = $hosts[$resource];
    $raw = $row[$host['column']] ?? null;
    $content = is_string($raw) && trim($raw) !== '' ? json_decode($raw, true) : (is_array($raw) ? $raw : null);
    $out = [
        'source' => $resource,
        'id' => $id,
        'column' => $host['column'],
        'empty' => $content === null || $content === [],
    ];
    if (is_string($raw) && trim($raw) !== '' && !is_array($content)) {
        $out['parse_error'] = json_last_error_msg();
        return $out;
    }
    if (!is_array($content) || $content === []) {
        return $out;
    }

    $runner = 'universal';
    if ($resource === 'dungeons') {
        $runner = 'dungeon (base steps)';
    } elseif ($resource === 'items') {
        $data = is_string($row['Data'] ?? null) ? json_decode((string)$row['Data'], true) : null;
        $use = is_array($data) ? ($data['use_scenario'] ?? null) : null;
        if (is_array($use)) {
            $runner = 'world on_use (items.Data.use_scenario), universal for the other blocks';
            $out['use_scenario'] = $use;
        }
    }
    $out['runs_as'] = $runner;

    $runs = ai_scenario_runs($content);
    $out['runs'] = [];
    foreach ($runs as $scope => $run) {
        $types = [];
        foreach ($run['steps'] as $step) {
            foreach ((array)($step['components'] ?? []) as $c) {
                if (is_array($c) && is_string($c['type'] ?? null)) {
                    $types[$c['type']] = ($types[$c['type']] ?? 0) + 1;
                }
            }
        }
        arsort($types);
        $out['runs'][$scope === '' ? 'steps' : $scope] = [
            'steps' => array_map(static fn(array $s): string => (string)($s['id'] ?? ''), $run['steps']),
            'triggers' => count($run['triggers']),
            'components' => $types,
            'executed_by_server' => $resource === 'dungeons' ? $scope === '' : in_array($scope, $host['blocks'], true),
        ];
    }

    $check = scenario_validate_content($content, $db);
    $out['errors'] = $check['errors'];
    $out['warnings'] = $check['warnings'];
    $hints = ai_scenario_design_hints($content);
    foreach ($out['runs'] as $scope => $info) {
        if (!$info['executed_by_server']) {
            $hints[] = [
                'code' => 'base_steps_on_items',
                'severity' => 'warning',
                'path' => $scope === 'steps' ? "{$resource}.{$host['column']}.steps" : "{$resource}.{$host['column']}.{$scope}",
                'message' => $resource === 'dungeons'
                    ? "Dungeons run only the base steps; block «{$scope}» is never started."
                    : "The server starts only " . implode(', ', $host['blocks']) . " for {$resource}; «{$scope}» is never started.",
            ];
        }
    }
    $out['design_hints'] = $hints;

    $refs = scenario_extract_references($content);
    $pairs = array_map(static fn(array $r): array => ['target' => (string)$r['target'], 'id' => (int)$r['id']], $refs);
    $resolved = $pairs !== [] ? ai_resolve_targets_batch($db, $pairs, $role, $guestPages) : [];
    $missing = [];
    foreach ($refs as $ref) {
        $t = $resolved[$ref['target'] . ':' . (int)$ref['id']] ?? null;
        if (is_array($t) && ($t['accessible'] ?? false) && ($t['exists'] ?? null) === false) {
            $missing[] = ['path' => (string)$ref['path'], 'target' => (string)$ref['target'], 'id' => (int)$ref['id']];
        }
    }
    $out['references_total'] = count($refs);
    $out['missing_references'] = $missing;
    $out['guide'] = 'GET action=scenario_guide&section=db_examples';
    return $out;
}

/**
 * Сводный анализ всего каталога сценариев (до 200 файлов за вызов):
 * гистограмма компонентов, невалидные JSON-файлы и отчёт по отсутствующим
 * зависимостям (боты/предметы/миры/квесты) с пакетной проверкой существования в БД.
 */
function ai_analyze_scenario_corpus(mysqli $db, string $role, ?array $guestPages = null, ?string $scenariosDir = null, string $search = ''): array
{
    $files = scenario_list_files($search, $scenariosDir);
    $totalFiles = count($files);
    $MAX_SCANNED = 200;
    $scanned = 0;
    $truncated = false;
    $invalid = [];
    $componentUsage = [];
    $refTotal = 0;
    $missingRefs = [];
    $missingTotal = 0;
    $tableStats = [];

    $collectedRefs = []; // [['filename' => ..., 'path' => ..., 'target' => ..., 'id' => int], ...]
    $batchPairs = [];

    foreach ($files as $meta) {
        if ($scanned >= $MAX_SCANNED) {
            $truncated = true;
            break;
        }
        $scanned++;
        if (!($meta['valid_json'] ?? false)) {
            $invalid[] = ['filename' => (string)$meta['filename'], 'parse_error' => (string)($meta['parse_error'] ?? 'invalid JSON')];
            continue;
        }
        $summary = is_array($meta['summary'] ?? null) ? $meta['summary'] : [];
        foreach (($summary['component_types'] ?? []) as $type) {
            $componentUsage[$type] = ($componentUsage[$type] ?? 0) + 1;
        }
        $read = scenario_read_file((string)$meta['filename'], $scenariosDir);
        if (!$read['ok']) {
            continue;
        }
        foreach (($read['references'] ?? scenario_extract_references($read['content'])) as $ref) {
            $refTotal++;
            $target = (string)$ref['target'];
            $id = (int)$ref['id'];
            if (!isset($tableStats[$target])) {
                $tableStats[$target] = ['references' => 0, 'unique' => [], 'missing' => 0];
            }
            $tableStats[$target]['references']++;
            $tableStats[$target]['unique'][$id] = true;
            $collectedRefs[] = [
                'filename' => (string)$read['filename'],
                'path' => (string)$ref['path'],
                'target' => $target,
                'id' => $id,
            ];
            $batchPairs[] = ['target' => $target, 'id' => $id];
        }
    }

    // Проверяем все ссылки по всем файлам за 1 SQL-запрос на таблицу!
    $resolvedMap = ai_resolve_targets_batch($db, $batchPairs, $role, $guestPages);
    foreach ($collectedRefs as $cr) {
        $chk = $resolvedMap[$cr['target'] . ':' . $cr['id']] ?? null;
        if ($chk !== null && !empty($chk['accessible']) && ($chk['exists'] ?? null) === false) {
            $missingTotal++;
            $tableStats[$cr['target']]['missing']++;
            if (count($missingRefs) < 100) {
                $missingRefs[] = $cr;
            }
        }
    }

    $knownTypes = scenario_known_component_types();
    $legacyTypes = scenario_component_aliases();
    $components = [];
    foreach ($componentUsage as $type => $scenariosCount) {
        $components[] = [
            'type' => $type,
            'scenarios' => $scenariosCount,
            'status' => in_array($type, $knownTypes, true) ? 'known' : (isset($legacyTypes[$type]) ? 'legacy' : 'unknown'),
            'replacement' => $legacyTypes[$type] ?? null,
        ];
    }
    usort($components, static fn(array $a, array $b): int => $b['scenarios'] <=> $a['scenarios'] ?: strcmp($a['type'], $b['type']));

    $dependencies = [];
    foreach ($tableStats as $table => $stats) {
        $dependencies[] = [
            'table' => $table,
            'resource' => ai_table_to_resource_map()[$table] ?? null,
            'references' => (int)$stats['references'],
            'unique_ids' => count($stats['unique']),
            'missing' => (int)$stats['missing'],
        ];
    }
    usort($dependencies, static fn(array $a, array $b): int => strcmp($a['table'], $b['table']));

    return [
        'scanned' => $scanned,
        'total_files' => $totalFiles,
        'truncated' => $truncated,
        'invalid' => $invalid,
        'components' => $components,
        'reference_total' => $refTotal,
        'missing_references' => $missingRefs,
        'missing_total' => $missingTotal,
        'dependencies' => $dependencies,
        'dependency_ok' => $missingTotal === 0,
    ];
}

/**
 * Серверная проверка patch_json перед отправкой заявки (шаг «verify»).
 * Полностью read-only: прогоняет ту же валидацию, что и action=propose,
 * затем возвращает исходную запись/файл, объединённый результат и diff.
 *
 * @param array{resource?:mixed, id?:mixed, filename?:mixed, file?:mixed, patch_json?:mixed, data?:mixed, baseHash?:mixed, expected_before?:mixed} $input
 * @return array{status:int, payload:array<string, mixed>}
 */
function ai_apply_patch_verify(mysqli $db, array $input, string $role): array
{
    $resource = trim((string)($input['resource'] ?? ''));
    if ($resource === '') {
        throw new CrInputError('Укажите параметр resource.', 400, ['code' => 'missing_required_field', 'field' => 'resource']);
    }
    $known = isset(editor_resources()[$resource]) || $resource === 'scenarios';
    if (!$known) {
        throw new CrInputError("Неизвестный ресурс «{$resource}».", 404, ['code' => 'unknown_resource', 'field' => 'resource']);
    }
    if (!ai_can_read_resource($resource, $role)) {
        throw new CrInputError("Доступ к ресурсу «{$resource}» запрещён вашей учётной записи.", 403, ['code' => 'resource_forbidden', 'field' => 'resource']);
    }

    $patch = $input['patch_json'] ?? null;
    if (!is_array($patch) || ($patch !== [] && array_is_list($patch))) {
        throw new CrInputError('Поле patch_json должно быть JSON-объектом.', 400, ['code' => 'invalid_patch_json', 'field' => 'patch_json']);
    }

    $op = ['type' => 'update', 'resource' => $resource, 'patch_json' => $patch];
    if (isset($input['data'])) {
        if (!is_array($input['data'])) {
            throw new CrInputError('Поле data должно быть JSON-объектом.', 400, ['code' => 'invalid_data', 'field' => 'data']);
        }
        $op['data'] = $input['data'];
    }
    if (array_key_exists('expected_before', $input)) {
        $op['expected_before'] = $input['expected_before'];
    }
    if (array_key_exists('baseHash', $input)) {
        $op['baseHash'] = $input['baseHash'];
    }

    if ($resource === 'scenarios') {
        $fn = $input['filename'] ?? ($input['id'] ?? ($input['file'] ?? null));
        if (!is_string($fn) || trim($fn) === '') {
            throw new CrInputError('Укажите filename (или id) сценария для проверки патча.', 400, ['code' => 'missing_required_field', 'field' => 'filename']);
        }
        $op['filename'] = $fn;
    } else {
        $idRaw = $input['id'] ?? null;
        if ($idRaw === null || $idRaw === '') {
            throw new CrInputError('Укажите id записи для проверки патча.', 400, ['code' => 'missing_required_field', 'field' => 'id']);
        }
        $op['id'] = $idRaw;
    }

    $val = ai_validate_operations($db, [$op], $role, null, null, 1);
    if (!$val['valid']) {
        $first = $val['errors'][0];
        return [
            'status' => ai_http_status_for_validation_errors($val['errors']),
            'payload' => [
                'ok' => false,
                'valid' => false,
                'code' => (string)($first['code'] ?? 'validation_failed'),
                'error' => (string)($first['message'] ?? 'Проверка патча завершилась с ошибками.'),
                'field' => $first['field'] ?? null,
                'errors' => $val['errors'],
                'warnings' => $val['warnings'],
            ],
        ];
    }

    $norm = $val['normalized_operations'][0] ?? null;
    $warnings = $val['warnings'];

    if ($resource === 'scenarios') {
        $curRead = scenario_read_file((string)$norm['filename']);
        $before = !empty($curRead['ok']) ? $curRead['content'] : null;
        $after = $norm['data']['content'] ?? null;
        $diff = scenario_json_diff($before, $after);
        return [
            'status' => 200,
            'payload' => [
                'ok' => true,
                'valid' => true,
                'resource' => 'scenarios',
                'id' => (string)$norm['filename'],
                'filename' => (string)$norm['filename'],
                'before' => $before,
                'after' => $after,
                'diff' => $diff,
                'changed_fields' => count($diff),
                'noop' => $diff === [],
                'sha256_before' => !empty($curRead['ok']) ? (string)$curRead['sha256'] : null,
                'summary_after' => is_array($after) ? scenario_extract_summary($after) : null,
                'normalized_operation' => $norm,
                'warnings' => $warnings,
                'note' => 'Read-only серверная проверка patch_json. Ничего не изменено; для отправки используйте action=propose.',
            ],
        ];
    }

    $R = editor_resources()[$resource] + ['key' => $resource];
    $recId = (int)($norm['id'] ?? 0);
    $cur = crud_fetch_row($db, $R, $recId);
    $before = $cur !== null ? decode_json_cols($cur, $R['json'] ?? []) : null;
    $jsonCols = array_flip($R['json'] ?? []);
    $after = is_array($before) ? $before : [];
    foreach (($norm['data'] ?? []) as $col => $value) {
        if (isset($jsonCols[(string)$col]) && is_string($value)) {
            $decoded = json_decode($value, true);
            $after[$col] = $decoded;
        } else {
            $after[$col] = $value;
        }
    }

    $diff = [];
    foreach (($norm['data'] ?? []) as $col => $value) {
        $isJson = isset($jsonCols[(string)$col]);
        $beforeRaw = $cur !== null ? ($cur[$col] ?? null) : null;
        $beforeVal = $isJson && is_array($before) ? ($before[$col] ?? null) : $beforeRaw;
        $afterVal = $after[$col] ?? null;
        if (editor_values_equal($beforeRaw, $afterVal, $isJson)) {
            continue;
        }
        $diff[] = [
            'column' => (string)$col,
            'json' => $isJson,
            'before' => cr_display_value($beforeVal ?? $beforeRaw, $isJson),
            'after' => cr_display_value($afterVal, $isJson),
        ];
    }

    return [
        'status' => 200,
        'payload' => [
            'ok' => true,
            'valid' => true,
            'resource' => $resource,
            'id' => $recId,
            'record' => $after,
            'before' => $before,
            'diff' => $diff,
            'changed_fields' => count($diff),
            'noop' => $diff === [],
            'normalized_operation' => $norm,
            'warnings' => $warnings,
            'note' => 'Read-only серверная проверка patch_json. Ничего не изменено; для отправки используйте action=propose.',
        ],
    ];
}

/** HTTP-статус для ответа с ошибками валидации: 403/409 по first-match, иначе 400. */
function ai_http_status_for_validation_errors(array $errors): int
{
    foreach ($errors as $e) {
        if (($e['code'] ?? '') === 'resource_forbidden') {
            return 403;
        }
    }
    foreach ($errors as $e) {
        if (in_array((string)($e['code'] ?? ''), ['record_not_found', 'scenario_exists', 'scenario_not_found', 'base_hash_mismatch', 'version_conflict'], true)) {
            return 409;
        }
    }
    return 400;
}

/**
 * Пакетное чтение до 50 записей одного ресурса БД за один SQL-запрос (`ids=1,2,3`).
 * Сохраняет порядок запрошенных ID и возвращает `missing_ids` для отсутствующих.
 */
function ai_query_db_batch_get(mysqli $db, array $R, array $ids, array $opts = []): array
{
    $cleanIds = [];
    $seen = [];
    $allowZero = (($R['key'] ?? '') === 'worlds');
    foreach ($ids as $raw) {
        $id = crud_record_id((string)$raw, (string)($R['key'] ?? ''));
        if ($id === null || (!$allowZero && $id < 1)) {
            throw new CrInputError('Некорректный ID в списке ids.', 400, ['code' => 'invalid_id', 'field' => 'ids']);
        }
        if (!isset($seen[$id])) {
            $seen[$id] = true;
            $cleanIds[] = $id;
        }
        if (count($cleanIds) > 50) {
            throw new CrInputError('За один запрос можно прочитать не более 50 ID.', 400, ['code' => 'too_many_ids', 'field' => 'ids', 'max' => 50]);
        }
    }
    if ($cleanIds === []) {
        return [
            'rows' => [],
            'found_ids' => [],
            'missing_ids' => [],
            'requested' => 0,
            'found' => 0,
            'returned' => 0,
            'truncated' => false,
        ];
    }

    $table = editor_identifier($R['table'], 'table');
    $pk = editor_identifier($R['pk'], 'pk');
    $selectCols = ai_resolve_select_fields($R, $opts['fields'] ?? null);
    if (!in_array($pk, $selectCols, true)) {
        array_unshift($selectCols, $pk);
    }
    $colSql = implode(', ', array_map(static fn(string $c): string => '`' . editor_identifier($c, 'select') . '`', $selectCols));
    $placeholders = implode(', ', array_fill(0, count($cleanIds), '?'));
    $sql = "SELECT $colSql FROM `$table` WHERE `$pk` IN ($placeholders)";
    $stmt = $db->prepare($sql);
    if ($stmt === false) {
        throw new RuntimeException($db->error ?: 'Ошибка подготовки пакетного чтения');
    }
    $types = str_repeat('i', count($cleanIds));
    $stmt->bind_param($types, ...$cleanIds);
    $stmt->execute();
    $res = $stmt->get_result();
    $byId = [];
    $decode = (bool)($opts['decode'] ?? true);
    $jsonCols = $R['json'] ?? [];
    while ($row = $res->fetch_assoc()) {
        $rec = $decode ? decode_json_cols($row, $jsonCols) : $row;
        $rec = ai_project_record_fields($rec, $R, $opts['fields'] ?? null);
        $byId[(int)$row[$pk]] = $rec;
    }
    $stmt->close();

    $ordered = [];
    $foundIds = [];
    $missing = [];
    foreach ($cleanIds as $id) {
        if (isset($byId[$id])) {
            $ordered[] = $byId[$id];
            $foundIds[] = $id;
        } else {
            $missing[] = $id;
        }
    }

    $maxBytes = clamp_int($opts['max_bytes'] ?? null, 4096, AI_MAX_RESPONSE_MAX_BYTES, AI_DEFAULT_RESPONSE_MAX_BYTES);
    $page = ai_paginate_slice($ordered, count($ordered), count($ordered) ?: 1, 0, $maxBytes);

    return [
        'rows' => $page['rows'],
        'found_ids' => $foundIds,
        'missing_ids' => $missing,
        'requested' => count($cleanIds),
        'found' => count($ordered),
        'returned' => count($page['rows']),
        'truncated' => (bool)$page['truncated'],
        'max_bytes' => (int)$page['max_bytes'],
        'bytes' => (int)$page['bytes'],
    ];
}

/**
 * Сквозной поиск по всем разрешённым ресурсам БД, сценариям и справочникам за один вызов.
 * Строго соблюдает гостевой ACL (vouchers и закрытые вкладки никогда не запрашиваются).
 */
function ai_global_search(mysqli $db, string $query, string $role, ?array $guestPages = null, array $opts = []): array
{
    $q = trim($query);
    if ($q === '') {
        throw new CrInputError('Укажите строку поиска q.', 400, ['code' => 'missing_required_field', 'field' => 'q']);
    }
    $qLower = mb_strtolower($q, 'UTF-8');
    $isNumeric = preg_match('/^\d+$/', $q) === 1;
    $limitPerRes = clamp_int($opts['limit_per_resource'] ?? null, 1, 20, 5);
    $maxMatches = clamp_int($opts['max_matches'] ?? null, 5, 100, 40);

    $requestedResources = null;
    if (isset($opts['resources']) && $opts['resources'] !== null && $opts['resources'] !== '') {
        $rawList = is_array($opts['resources']) ? $opts['resources'] : explode(',', (string)$opts['resources']);
        $requestedResources = array_values(array_filter(array_map('trim', array_map('strval', $rawList)), static fn(string $s): bool => $s !== ''));
    }

    $allResources = editor_resources();
    $lookups = ai_schema_lookups();
    $candidates = array_merge(array_keys($allResources), array_keys($lookups), ['scenarios']);
    if ($requestedResources !== null) {
        $allowedKnown = array_flip($candidates);
        foreach ($requestedResources as $rk) {
            if (!isset($allowedKnown[$rk])) {
                throw new CrInputError("Неизвестный ресурс «{$rk}» в параметре resources.", 400, [
                    'code' => 'unknown_resource',
                    'field' => 'resources',
                    'did_you_mean' => ai_schema_suggest_closest($rk, $candidates, 3),
                ]);
            }
        }
        $candidates = $requestedResources;
    }

    $groups = [];
    $flat = [];
    $searchedResources = [];

    foreach ($candidates as $resKey) {
        if (!ai_can_read_resource($resKey, $role, $guestPages)) {
            continue;
        }
        $searchedResources[] = $resKey;

        if ($resKey === 'scenarios') {
            $files = scenario_list_files($q);
            if ($files !== []) {
                $items = [];
                foreach (array_slice($files, 0, $limitPerRes) as $f) {
                    $fn = (string)$f['filename'];
                    $score = strtolower($fn) === $qLower ? 100 : (str_contains(strtolower($fn), $qLower) ? 80 : 60);
                    $entry = [
                        'resource' => 'scenarios',
                        'id' => $fn,
                        'label' => $fn,
                        'preview' => [
                            'valid_json' => (bool)$f['valid_json'],
                            'steps_count' => $f['summary']['steps_count'] ?? 0,
                            'scenario_mode' => $f['summary']['scenario_mode'] ?? null,
                        ],
                        '_score' => $score,
                    ];
                    $items[] = array_diff_key($entry, ['_score' => 1]);
                    $flat[] = $entry;
                }
                $groups['scenarios'] = ['title' => 'Сценарии (файлы)', 'total' => count($files), 'items' => $items];
            }
            continue;
        }

        if (isset($lookups[$resKey])) {
            $L = $lookups[$resKey];
            if (!ai_table_exists($db, (string)$L['table'])) {
                continue;
            }
            $res = ai_query_lookup($db, $resKey, ['search' => $q, 'limit' => $limitPerRes, 'offset' => 0, 'skip_count' => true]);
            if ($res['rows'] !== []) {
                $items = [];
                foreach ($res['rows'] as $row) {
                    $id = $row[$L['pk']] ?? null;
                    $label = (string)($row[$L['label']] ?? ('#' . $id));
                    $score = ($isNumeric && (string)$id === $q) ? 100
                        : (mb_strtolower($label, 'UTF-8') === $qLower ? 95
                        : (str_starts_with(mb_strtolower($label, 'UTF-8'), $qLower) ? 82 : 65));
                    $entry = [
                        'resource' => $resKey,
                        'id' => is_numeric($id) ? (int)$id : $id,
                        'label' => $label,
                        'preview' => $row,
                        '_score' => $score,
                    ];
                    $items[] = array_diff_key($entry, ['_score' => 1]);
                    $flat[] = $entry;
                }
                $groups[$resKey] = ['title' => (string)$L['title'], 'total' => (int)$res['total'], 'items' => $items];
            }
            continue;
        }

        $R = $allResources[$resKey] + ['key' => $resKey];
        if (!ai_table_exists($db, (string)$R['table'])) {
            continue;
        }
        $pk = (string)$R['pk'];
        $labelCol = $R['label'] ?? null;
        $compactCols = [$pk];
        if ($labelCol !== null && !in_array($labelCol, $compactCols, true)) {
            $compactCols[] = (string)$labelCol;
        }
        foreach (['WorldID', 'BotID', 'QuestID', 'ItemID', 'Type', 'Group', 'Level', 'Path', 'SwitchID', 'Step'] as $extraCol) {
            if (in_array($extraCol, $R['columns'], true) && !in_array($extraCol, $compactCols, true)) {
                $compactCols[] = $extraCol;
            }
        }
        $res = ai_query_db_list($db, $R, [
            'search' => $q,
            'fields' => $compactCols,
            'limit' => $limitPerRes,
            'offset' => 0,
            'decode' => false,
            'skip_count' => true,
        ]);
        if ($res['rows'] !== []) {
            $items = [];
            foreach ($res['rows'] as $row) {
                $id = isset($row[$pk]) ? (int)$row[$pk] : null;
                $label = ($labelCol !== null && isset($row[$labelCol]) && trim((string)$row[$labelCol]) !== '')
                    ? (string)$row[$labelCol]
                    : ($R['title'] . ' #' . $id);
                $lblLower = mb_strtolower($label, 'UTF-8');
                $score = ($isNumeric && (string)$id === $q) ? 100
                    : ($lblLower === $qLower ? 96
                    : (str_starts_with($lblLower, $qLower) ? 85
                    : (str_contains($lblLower, $qLower) ? 72 : 55)));
                $entry = [
                    'resource' => $resKey,
                    'id' => $id,
                    'label' => $label,
                    'preview' => $row,
                    '_score' => $score,
                ];
                $items[] = array_diff_key($entry, ['_score' => 1]);
                $flat[] = $entry;
            }
            $groups[$resKey] = ['title' => (string)$R['title'], 'total' => (int)$res['total'], 'items' => $items];
        }
    }

    usort($flat, static function (array $a, array $b): int {
        if ($a['_score'] !== $b['_score']) {
            return $b['_score'] <=> $a['_score'];
        }
        return strcmp((string)$a['resource'] . ':' . $a['id'], (string)$b['resource'] . ':' . $b['id']);
    });
    $topMatches = array_map(
        static fn(array $e): array => array_diff_key($e, ['_score' => 1]),
        array_slice($flat, 0, $maxMatches)
    );

    return [
        'query' => $q,
        'searched_resources' => $searchedResources,
        'matched_resources_count' => count($groups),
        'top_matches' => $topMatches,
        'groups' => $groups,
    ];
}

/** Вспомогательный запрос списка строк с привязкой одного целочисленного параметра. */
function ai_ctx_fetch_rows(mysqli $db, string $sql, string $types = '', array $params = []): array
{
    $stmt = $db->prepare($sql);
    if ($stmt === false) {
        return [];
    }
    if ($types !== '' && $params !== []) {
        $stmt->bind_param($types, ...$params);
    }
    $stmt->execute();
    $res = $stmt->get_result();
    $rows = [];
    while ($row = $res->fetch_assoc()) {
        $rows[] = $row;
    }
    $stmt->close();
    return $rows;
}

/** Карта `BotID => Name` из `tw_bots_info` (только если ресурс разрешён). */
function ai_ctx_bot_names(mysqli $db, array $botIds, string $role, ?array $guestPages = null): array
{
    if (!ai_can_read_resource('bots_info', $role, $guestPages) || !ai_table_exists($db, 'tw_bots_info')) {
        return [];
    }
    $ids = array_values(array_unique(array_filter(array_map('intval', $botIds), static fn(int $v): bool => $v > 0)));
    if ($ids === []) {
        return [];
    }
    $ph = implode(', ', array_fill(0, count($ids), '?'));
    $rows = ai_ctx_fetch_rows($db, "SELECT `ID`, `Name` FROM `tw_bots_info` WHERE `ID` IN ($ph)", str_repeat('i', count($ids)), $ids);
    $map = [];
    foreach ($rows as $r) {
        $map[(int)$r['ID']] = (string)($r['Name'] ?? '');
    }
    return $map;
}

/**
 * Композитный снимок контекста сущности за один запрос:
 *  - worlds    -> мир + NPC, мобы, шаги квестов, склады, телепорты, доски, узлы, крафты, данжи, доступность карты
 *  - quests    -> квест + упорядоченные шаги (quest_bots) + выдающие NPC + доски + цепочка prev/next + references
 *  - items     -> предмет + крафты (результат/ингредиент) + дроп мобов + узлы сбора + экипировка ботов + магазины + references
 *  - bots_info -> бот + все точки спавна NPC/мобов/квестовых шагов + references
 *  - scenarios -> файл + analysis + references
 *  - прочие ресурсы -> запись + references
 */
function ai_build_entity_context(mysqli $db, string $resource, int|string $id, string $role, ?array $guestPages = null): array
{
    if (!ai_can_read_resource($resource, $role, $guestPages)) {
        throw new CrInputError("Доступ к ресурсу «{$resource}» запрещён вашей учётной записи.", 403, ['code' => 'resource_forbidden', 'field' => 'resource']);
    }

    if ($resource === 'scenarios') {
        $fn = (string)$id;
        $read = scenario_read_file($fn);
        if (!$read['ok']) {
            $status = ($read['code'] ?? '') === 'scenario_not_found' ? 404 : 400;
            throw new CrInputError((string)$read['error'], $status, ['code' => (string)($read['code'] ?? 'scenario_not_found'), 'field' => 'id']);
        }
        return [
            'resource' => 'scenarios',
            'id' => $read['filename'],
            'summary' => $read['summary'],
            'sha256' => $read['sha256'],
            'analysis' => ai_analyze_scenario($db, $read['filename'], $role, $guestPages),
            'references' => ai_references_inspect($db, 'scenarios', $read['filename'], $role, $guestPages),
        ];
    }

    $resources = editor_resources();
    if (!isset($resources[$resource])) {
        throw new CrInputError("Неизвестный ресурс «{$resource}».", 404, [
            'code' => 'unknown_resource',
            'field' => 'resource',
            'did_you_mean' => ai_schema_suggest_closest($resource, array_merge(array_keys($resources), ['scenarios']), 3),
        ]);
    }

    $R = $resources[$resource] + ['key' => $resource];
    $recId = crud_record_id((string)$id, $resource);
    if ($recId === null) {
        throw new CrInputError('Некорректный ID записи.', 400, ['code' => 'invalid_id', 'field' => 'id']);
    }
    $row = crud_fetch_row($db, $R, $recId);
    if ($row === null) {
        throw new CrInputError("Запись {$R['title']} #{$recId} не найдена.", 404, ['code' => 'record_not_found', 'field' => 'id']);
    }
    $decoded = decode_json_cols($row, $R['json'] ?? []);

    if ($resource === 'worlds') {
        $ctx = [
            'resource' => 'worlds',
            'id' => $recId,
            'record' => $decoded,
            'counts' => [],
            'entities' => [],
        ];
        if (ai_can_read_resource('maps', $role, $guestPages)) {
            $loaded = ai_map_load_bytes($db, $recId, null);
            $ctx['map'] = [
                'available' => (bool)$loaded['available'],
                'source' => $loaded['source'],
                'path' => (string)($decoded['Path'] ?? ''),
                'bytes' => is_string($loaded['bytes']) ? strlen($loaded['bytes']) : null,
                'hint' => 'Используйте analyze_map и get_map_screenshot с world_id=' . $recId . ' для анализа построек и визуальной проверки.',
            ];
        }

        $botIds = [];
        $npcs = (ai_can_read_resource('bots_npc', $role, $guestPages) && ai_table_exists($db, 'tw_bots_npc'))
            ? ai_ctx_fetch_rows($db, 'SELECT `ID`, `BotID`, `PosX`, `PosY`, `GiveQuestID`, `Function`, `Static`, `Emote` FROM `tw_bots_npc` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 120', 'i', [$recId])
            : null;
        $mobs = (ai_can_read_resource('bots_mobs', $role, $guestPages) && ai_table_exists($db, 'tw_bots_mobs'))
            ? ai_ctx_fetch_rows($db, 'SELECT `ID`, `BotID`, `PositionX`, `PositionY`, `Level`, `Power`, `Number`, `Boss`, `Radius` FROM `tw_bots_mobs` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 120', 'i', [$recId])
            : null;
        $qbots = (ai_can_read_resource('quest_bots', $role, $guestPages) && ai_table_exists($db, 'tw_bots_quest'))
            ? ai_ctx_fetch_rows($db, 'SELECT `ID`, `BotID`, `QuestID`, `Step`, `PosX`, `PosY` FROM `tw_bots_quest` WHERE `WorldID` = ? ORDER BY `QuestID` ASC, `Step` ASC LIMIT 120', 'i', [$recId])
            : null;

        foreach ([$npcs, $mobs, $qbots] as $arr) {
            if (is_array($arr)) {
                foreach ($arr as $r) {
                    if (isset($r['BotID'])) {
                        $botIds[] = (int)$r['BotID'];
                    }
                }
            }
        }
        $botNames = ai_ctx_bot_names($db, $botIds, $role, $guestPages);

        if ($npcs !== null) {
            foreach ($npcs as &$r) {
                $r['BotName'] = $botNames[(int)$r['BotID']] ?? null;
            }
            unset($r);
            $ctx['counts']['bots_npc'] = count($npcs);
            $ctx['entities']['bots_npc'] = $npcs;
        }
        if ($mobs !== null) {
            foreach ($mobs as &$r) {
                $r['BotName'] = $botNames[(int)$r['BotID']] ?? null;
            }
            unset($r);
            $ctx['counts']['bots_mobs'] = count($mobs);
            $ctx['entities']['bots_mobs'] = $mobs;
        }
        if ($qbots !== null) {
            foreach ($qbots as &$r) {
                $r['BotName'] = $botNames[(int)$r['BotID']] ?? null;
            }
            unset($r);
            $ctx['counts']['quest_bots'] = count($qbots);
            $ctx['entities']['quest_bots'] = $qbots;
        }
        if (ai_can_read_resource('warehouses', $role, $guestPages) && ai_table_exists($db, 'tw_warehouses')) {
            $rows = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `Type`, `PosX`, `PosY`, `Currency` FROM `tw_warehouses` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 80', 'i', [$recId]);
            $ctx['counts']['warehouses'] = count($rows);
            $ctx['entities']['warehouses'] = $rows;
        }
        if (ai_can_read_resource('aethers', $role, $guestPages) && ai_table_exists($db, 'tw_aethers')) {
            $rows = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `TeleX`, `TeleY` FROM `tw_aethers` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 80', 'i', [$recId]);
            $ctx['counts']['aethers'] = count($rows);
            $ctx['entities']['aethers'] = $rows;
        }
        if (ai_can_read_resource('quest_boards', $role, $guestPages) && ai_table_exists($db, 'tw_quest_boards')) {
            $rows = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `PosX`, `PosY` FROM `tw_quest_boards` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 80', 'i', [$recId]);
            $ctx['counts']['quest_boards'] = count($rows);
            $ctx['entities']['quest_boards'] = $rows;
        }
        if (ai_can_read_resource('nodes_collecting', $role, $guestPages) && ai_table_exists($db, 'tw_nodes_collecting')) {
            $rows = ai_ctx_fetch_rows($db, 'SELECT `ID`, `SwitchID`, `Name`, `Type`, `Level`, `Health` FROM `tw_nodes_collecting` WHERE `WorldID` = ? ORDER BY `Type` ASC, `SwitchID` ASC LIMIT 120', 'i', [$recId]);
            $ctx['counts']['nodes_collecting'] = count($rows);
            $ctx['entities']['nodes_collecting'] = $rows;
        }
        if (ai_can_read_resource('crafts', $role, $guestPages) && ai_table_exists($db, 'tw_crafts_list')) {
            $rows = ai_ctx_fetch_rows($db, 'SELECT `ID`, `GroupName`, `ItemID`, `ItemValue`, `Price` FROM `tw_crafts_list` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 120', 'i', [$recId]);
            $ctx['counts']['crafts'] = count($rows);
            $ctx['entities']['crafts'] = $rows;
        }
        if (ai_can_read_resource('dungeons', $role, $guestPages) && ai_table_exists($db, 'tw_dungeons')) {
            $rows = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Level`, `DoorX`, `DoorY`, `TimeLimit` FROM `tw_dungeons` WHERE `WorldID` = ? ORDER BY `ID` ASC LIMIT 40', 'i', [$recId]);
            $ctx['counts']['dungeons'] = count($rows);
            $ctx['entities']['dungeons'] = $rows;
        }
        return $ctx;
    }

    if ($resource === 'quests') {
        $steps = [];
        if (ai_can_read_resource('quest_bots', $role, $guestPages) && ai_table_exists($db, 'tw_bots_quest')) {
            $rawSteps = ai_ctx_fetch_rows($db, 'SELECT `ID`, `BotID`, `Step`, `WorldID`, `PosX`, `PosY`, `AutoFinish`, `DialogData`, `ScenarioData`, `TasksData` FROM `tw_bots_quest` WHERE `QuestID` = ? ORDER BY `Step` ASC, `ID` ASC LIMIT 100', 'i', [$recId]);
            $botNames = ai_ctx_bot_names($db, array_column($rawSteps, 'BotID'), $role, $guestPages);
            foreach ($rawSteps as $s) {
                $decStep = decode_json_cols($s, ['DialogData', 'TasksData']);
                $steps[] = [
                    'id' => (int)$s['ID'],
                    'step' => (int)$s['Step'],
                    'bot_id' => (int)$s['BotID'],
                    'bot_name' => $botNames[(int)$s['BotID']] ?? null,
                    'world_id' => $s['WorldID'] !== null ? (int)$s['WorldID'] : null,
                    'x' => (int)$s['PosX'],
                    'y' => (int)$s['PosY'],
                    'auto_finish' => $s['AutoFinish'],
                    'dialog_lines' => is_array($decStep['DialogData'] ?? null) ? count($decStep['DialogData']) : 0,
                    'has_scenario' => trim((string)($s['ScenarioData'] ?? '')) !== '',
                    'tasks' => $decStep['TasksData'] ?? null,
                ];
            }
        }
        $givers = [];
        if (ai_can_read_resource('bots_npc', $role, $guestPages) && ai_table_exists($db, 'tw_bots_npc')) {
            $rawGivers = ai_ctx_fetch_rows($db, 'SELECT `ID`, `BotID`, `WorldID`, `PosX`, `PosY`, `Function` FROM `tw_bots_npc` WHERE `GiveQuestID` = ? ORDER BY `ID` ASC LIMIT 30', 'i', [$recId]);
            $botNames = ai_ctx_bot_names($db, array_column($rawGivers, 'BotID'), $role, $guestPages);
            foreach ($rawGivers as $g) {
                $g['BotName'] = $botNames[(int)$g['BotID']] ?? null;
                $givers[] = $g;
            }
        }
        $prevQuests = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `Flags` FROM `tw_quests_list` WHERE `NextQuestID` = ? ORDER BY `ID` ASC LIMIT 20', 'i', [$recId]);
        $nextQuest = null;
        if (!empty($decoded['NextQuestID']) && (int)$decoded['NextQuestID'] > 0) {
            $nq = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `Flags` FROM `tw_quests_list` WHERE `ID` = ? LIMIT 1', 'i', [(int)$decoded['NextQuestID']]);
            $nextQuest = $nq[0] ?? null;
        }
        $boards = [];
        if (ai_can_read_resource('quest_board_links', $role, $guestPages) && ai_table_exists($db, 'tw_quests_board_list')) {
            $boards = ai_ctx_fetch_rows($db, 'SELECT `ID`, `DailyBoardID` FROM `tw_quests_board_list` WHERE `QuestID` = ? ORDER BY `ID` ASC LIMIT 20', 'i', [$recId]);
        }
        return [
            'resource' => 'quests',
            'id' => $recId,
            'record' => $decoded,
            'steps' => $steps,
            'givers' => $givers,
            'board_links' => $boards,
            'chain' => ['prev_quests' => $prevQuests, 'next_quest' => $nextQuest],
            'references' => ai_references_inspect($db, 'quests', $recId, $role, $guestPages, null, $row),
        ];
    }

    if ($resource === 'items') {
        $craftedBy = [];
        $usedInCrafts = [];
        if (ai_can_read_resource('crafts', $role, $guestPages) && ai_table_exists($db, 'tw_crafts_list')) {
            $craftedBy = ai_ctx_fetch_rows($db, 'SELECT `ID`, `GroupName`, `ItemValue`, `RequiredItems`, `Price`, `WorldID` FROM `tw_crafts_list` WHERE `ItemID` = ? ORDER BY `ID` ASC LIMIT 40', 'i', [$recId]);
            $likePat = '%[' . $recId . '/%';
            $usedInCrafts = ai_ctx_fetch_rows($db, 'SELECT `ID`, `GroupName`, `ItemID`, `ItemValue`, `RequiredItems`, `WorldID` FROM `tw_crafts_list` WHERE `RequiredItems` LIKE ? ORDER BY `ID` ASC LIMIT 40', 's', [$likePat]);
        }
        $droppedBy = [];
        if (ai_can_read_resource('bots_mobs', $role, $guestPages) && ai_table_exists($db, 'tw_bots_mobs')) {
            $rawMobs = ai_ctx_fetch_rows(
                $db,
                'SELECT `ID`, `BotID`, `WorldID`, `Level`, `Boss`, `it_drop_count`, `it_drop_chance` FROM `tw_bots_mobs` WHERE `it_drop_0` = ? OR `it_drop_1` = ? OR `it_drop_2` = ? OR `it_drop_3` = ? OR `it_drop_4` = ? ORDER BY `ID` ASC LIMIT 40',
                'iiiii',
                [$recId, $recId, $recId, $recId, $recId]
            );
            $botNames = ai_ctx_bot_names($db, array_column($rawMobs, 'BotID'), $role, $guestPages);
            foreach ($rawMobs as $m) {
                $m['BotName'] = $botNames[(int)$m['BotID']] ?? null;
                $droppedBy[] = $m;
            }
        }
        $harvestNodes = [];
        if (ai_can_read_resource('nodes_collecting', $role, $guestPages) && ai_table_exists($db, 'tw_nodes_collecting')) {
            $likePat = '%[' . $recId . '/%';
            $harvestNodes = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `Type`, `SwitchID`, `WorldID`, `Properties` FROM `tw_nodes_collecting` WHERE `Properties` LIKE ? ORDER BY `ID` ASC LIMIT 40', 's', [$likePat]);
        }
        $soldIn = [];
        if (ai_can_read_resource('warehouses', $role, $guestPages) && ai_table_exists($db, 'tw_warehouses')) {
            $likePat = '%[' . $recId . '/%';
            $soldIn = ai_ctx_fetch_rows($db, 'SELECT `ID`, `Name`, `Type`, `WorldID`, `Currency` FROM `tw_warehouses` WHERE `Currency` = ? OR `Trades` LIKE ? ORDER BY `ID` ASC LIMIT 40', 'is', [$recId, $likePat]);
        }
        return [
            'resource' => 'items',
            'id' => $recId,
            'record' => $decoded,
            'crafted_by' => $craftedBy,
            'used_in_crafts' => $usedInCrafts,
            'dropped_by_mobs' => $droppedBy,
            'harvested_from_nodes' => $harvestNodes,
            'warehouses' => $soldIn,
            'references' => ai_references_inspect($db, 'items', $recId, $role, $guestPages, null, $row),
        ];
    }

    if ($resource === 'bots_info') {
        $npcSpawns = (ai_can_read_resource('bots_npc', $role, $guestPages) && ai_table_exists($db, 'tw_bots_npc'))
            ? ai_ctx_fetch_rows($db, 'SELECT `ID`, `WorldID`, `PosX`, `PosY`, `GiveQuestID`, `Function`, `Static`, `Emote` FROM `tw_bots_npc` WHERE `BotID` = ? ORDER BY `ID` ASC LIMIT 40', 'i', [$recId])
            : [];
        $mobSpawns = (ai_can_read_resource('bots_mobs', $role, $guestPages) && ai_table_exists($db, 'tw_bots_mobs'))
            ? ai_ctx_fetch_rows($db, 'SELECT `ID`, `WorldID`, `PositionX`, `PositionY`, `Level`, `Power`, `Number`, `Boss` FROM `tw_bots_mobs` WHERE `BotID` = ? ORDER BY `ID` ASC LIMIT 40', 'i', [$recId])
            : [];
        $questSteps = (ai_can_read_resource('quest_bots', $role, $guestPages) && ai_table_exists($db, 'tw_bots_quest'))
            ? ai_ctx_fetch_rows($db, 'SELECT `ID`, `QuestID`, `Step`, `WorldID`, `PosX`, `PosY` FROM `tw_bots_quest` WHERE `BotID` = ? ORDER BY `QuestID` ASC, `Step` ASC LIMIT 40', 'i', [$recId])
            : [];
        return [
            'resource' => 'bots_info',
            'id' => $recId,
            'record' => $decoded,
            'npc_spawns' => $npcSpawns,
            'mob_spawns' => $mobSpawns,
            'quest_steps' => $questSteps,
            'references' => ai_references_inspect($db, 'bots_info', $recId, $role, $guestPages, null, $row),
        ];
    }

    return [
        'resource' => $resource,
        'id' => $recId,
        'record' => $decoded,
        'references' => ai_references_inspect($db, $resource, $recId, $role, $guestPages, null, $row),
    ];
}

/**
 * Публичный машиночитаемый документ /llms.txt (без секретов, путей и данных БД).
 */
function ai_build_llms_txt(string $baseUrl): string
{
    $base = rtrim($baseUrl, '/');
    return implode("\n", [
        '# Teeworlds-MRPG-0.6 Editor Studio — AI & MCP Guide',
        '',
        '> Model-agnostic REST & MCP JSON-RPC 2.0 platform for inspecting MRPG 0.6 worlds, maps, items, quests, NPCs, mobs, shops, and JSON scenarios, and submitting safe human-reviewed Change Requests.',
        '',
        '## Discovery Endpoints (Public)',
        "- Onboarding (HTML / JSON): {$base}/ai/ and {$base}/ai/?format=json",
        "- Plugin Descriptor: {$base}/api/ai.php?action=discovery (alias: {$base}/.well-known/ai-plugin.json)",
        "- OpenAPI 3.1.0 Spec: {$base}/api/ai.php?action=openapi (alias: {$base}/openapi.json)",
        "- MCP HTTP Endpoint (JSON-RPC 2.0): {$base}/api/mcp.php (alias: {$base}/mcp)",
        "- REST API Entrypoint: {$base}/api/ai.php",
        '',
        '## Authentication & Safety Boundary',
        '- Header: `Authorization: Bearer esai_<token>` (or `X-AI-Token: esai_<token>`)',
        '- Scopes: `read`, `create`, `update`, `delete` (enforced server-side per tool/operation).',
        '- Direct database/disk mutations are impossible: every write creates a Change Request in SQLite reviewed by a Studio administrator.',
        '- Deletions, clearing JSON fields, >10 operations, or modifying `worlds`/`dungeons` require explicit `confirm_dangerous: true` after reviewing `dangerous_actions`.',
        '',
        '## Recommended AI Workflow',
        '0. **Initialize once**: GET /api/ai.php?action=bootstrap or MCP bootstrap_editor / mrpg://bootstrap. It returns authenticated role, scopes, exact readable/writable resources, task profiles and the evidence-first balance framework. Do not fetch every schema at startup.',
        '1. **Capabilities & Schema**: `GET /api/ai.php?action=manifest` (MCP: `get_manifest`, `get_schema`, resource `mrpg://cookbook`).',
        '2. **Fast Orientation**: `GET /api/ai.php?action=search&q=<term>` (MCP: `search_editor`) and `GET /api/ai.php?action=context&resource=worlds|quests|items|bots_info&id=<id>` (MCP: `get_context`).',
        '2b. **Evidence-First Balance**: read `bootstrap.balance_framework` and use MCP prompt `balance_mrpg_content`. Run its shared pipeline on one immutable snapshot/config/source revision; verify current server mechanics and live records; compare matching cohorts; trace acquisition + consumption; normalize effective player time/value; model relevant combat; run source/recipe/tier/arbitrage/reward/stat/combat/data invariants; propagate changes to a fixed point and repeat a deterministic final pass when an executable model exists. Label evidence, sensitivity and unknowns; never claim an unrun convergence or simulation.',
        '2c. **Numeric Change Gate**: for any create/edit that changes price, power/stats, chance, quantity, reward, respawn or progression requirements, apply the relevant balance framework checks even when the task was not explicitly described as balance.',
        '3. **Maps & Visual Verification**: `GET /api/ai.php?action=analyze&resource=maps&world=<id>` (MCP: `analyze_map`) + `GET /api/ai.php?action=map_screenshot&world=<id>&target=overview|guild_house:1|house:1` (MCP: `get_map_screenshot` returning native PNG).',
        '4. **Anti-Duplicates & Scenarios**: `GET /api/ai.php?action=similar&resource=<res>&name=<Name>` (MCP: `find_similar`) and `GET /api/ai.php?action=analyze&resource=scenarios` (MCP: `analyze_scenario`).',
        '4b. **Scenario Authoring**: read `GET /api/ai.php?action=scenario_guide[&section=...]` (MCP: `get_scenario_guide`, resource `mrpg://scenario-guide`, prompt `design_mrpg_scenario`) — hosts and on_* blocks, step logic, expressions, triggers, every component, patterns, pitfalls, example files and annotated DB scenarios. `analyze_scenario` returns `design_hints`; `action=analyze&resource=scenarios&source=dungeons|items|quest_bots&id=<id>` reviews a scenario stored in the DB.',
        '5. **Batch Reads & Filtering**: `GET /api/ai.php?action=get&resource=<res>&ids=1,2,3` (MCP: `get_record` with `ids`), plus `list` operator filters (`{"Level":{"gte":5}}`) and `sort=-ID`.',
        '6. **Atomic Multi-Object Authoring (`ref` / `$alias`)**: Add `"ref": "my_item"` on any DB `create`/`copy` op and reference it as `"$my_item"` in FK fields, DSL (`"[$my_item/3]"`), or JSON in the same batch.',
        '7. **Safe JSON Edits**: Prefer `patch_json` (RFC 7396); verify read-only via `POST /api/ai.php?action=apply_patch` (MCP: `apply_patch`), then `validate` -> `preview` -> `propose`.',
        '8. **Review Loop**: Check admin feedback, reply, or withdraw pending requests via `GET /api/ai.php?action=request&id=<id>`, `POST action=request_reply`, `POST action=request_withdraw` (MCP: `manage_change_request`).',
        '',
    ]);
}

// ── Общие операции над Change Requests для AI REST и MCP ─────────────────────

/**
 * Обновляет ожидающий Change Request под SQLite-блокировкой и добавляет запись в журнал/переписку.
 *
 * @return array<string, mixed>
 */
function ai_cr_revise(
    string $requestId,
    int $expectedVersion,
    array $kept,
    array $analysis,
    ?string $nextMessage,
    string $actorId,
    string $actorName,
    string $channelLabel = 'AI API'
): array {
    return store_tx(function () use (
        $requestId,
        $expectedVersion,
        $kept,
        $analysis,
        $nextMessage,
        $actorId,
        $actorName,
        $channelLabel
    ): array {
        $req = cr_load_visible($requestId, false);
        if ($req['status'] !== 'pending') {
            throw new CrInputError(
                'Можно изменить только ожидающий запрос (текущий статус: ' . $req['status'] . ').',
                409,
                ['code' => 'request_not_pending']
            );
        }
        $curVer = max(1, (int)($req['version'] ?? 1));
        if ($expectedVersion !== $curVer) {
            throw new CrInputError('Запрос был изменён другим действием. Загрузите актуальную версию.', 409, [
                'code' => 'version_conflict',
                'version' => $curVer,
            ]);
        }
        $nextVer = $curVer + 1;
        $at = cr_now();
        $enriched = ai_enrich_analysis_diffs(cr_public_analysis($analysis));
        $fieldsChanged = (int)($enriched['summary']['fields'] ?? 0);
        if ($nextMessage !== null) {
            $req['message'] = $nextMessage;
        }
        $req['operations'] = $kept;
        $req['analysis'] = $enriched;
        $req['version'] = $nextVer;
        $req['updatedAt'] = $at;
        $req['lastRevision'] = [
            'version' => $nextVer,
            'role' => 'guest',
            'by' => $actorName,
            'at' => $at,
        ];
        $req['revisions'] = array_slice(array_merge(is_array($req['revisions'] ?? null) ? $req['revisions'] : [], [[
            'version' => $nextVer,
            'role' => 'guest',
            'by' => $actorName,
            'at' => $at,
            'operations' => count($kept),
            'fields' => $fieldsChanged,
        ]]), -20);
        cr_save($req);
        cr_msg_add(
            $requestId,
            'guest',
            $actorId,
            $actorName,
            "Обновлён состав запроса через {$channelLabel}: версия {$nextVer}, операций: " . count($kept) . ", изменённых полей: {$fieldsChanged}."
        );
        return $req;
    });
}

/**
 * Создаёт новый Change Request под SQLite-блокировкой с проверкой idempotency-ключа и квот.
 *
 * @return array{req:array<string,mixed>,duplicate:bool}
 */
function ai_cr_submit(
    string $keyHash,
    array $account,
    array $effectiveLimits,
    string $nickname,
    string $message,
    array $kept,
    array $analysis,
    string $ip,
    string $userAgent,
    string $via
): array {
    return store_tx(function () use (
        $keyHash,
        $account,
        $effectiveLimits,
        $nickname,
        $message,
        $kept,
        $analysis,
        $ip,
        $userAgent,
        $via
    ): array {
        if ($keyHash !== '') {
            $existingId = store_submit_key_get($keyHash);
            if ($existingId !== null) {
                $existing = cr_load($existingId);
                if ($existing && cr_guest_owns($existing, $account)) {
                    return ['req' => $existing, 'duplicate' => true];
                }
            }
        }

        $pendingMine = cr_pending_count((string)($account['id'] ?? ''));
        if ($pendingMine >= (int)$effectiveLimits['max_pending']) {
            throw new CrInputError(
                "У вас уже {$pendingMine} запрос(ов) на рассмотрении (лимит {$effectiveLimits['max_pending']}). Дождитесь решения администратора или отзовите запрос.",
                429,
                ['code' => 'too_many_pending']
            );
        }
        if (cr_pending_count() >= CR_GLOBAL_PENDING_MAX) {
            throw new CrInputError('Очередь запросов заполнена. Попробуйте позже или попросите администратора разобрать накопившиеся запросы.', 429, ['code' => 'queue_full']);
        }
        $left = cr_ip_cooldown_left($ip, (int)$effectiveLimits['cooldown'], true);
        if ($left > 0) {
            throw new CrInputError('Подождите перед отправкой следующего запроса.', 429, ['code' => 'rate_limited', 'retry_after' => $left]);
        }

        $now = cr_now();
        $req = [
            'id' => cr_new_id(),
            'status' => 'pending',
            'version' => 1,
            'createdAt' => $now,
            'updatedAt' => $now,
            'author' => [
                'nickname' => $nickname,
                'guestId' => (string)($account['id'] ?? ''),
                'guestLogin' => (string)($account['login'] ?? ''),
                'guestName' => (string)($account['name'] ?? ''),
                'ip' => $ip,
                'userAgent' => $userAgent,
                'via' => $via,
            ],
            'message' => $message,
            'operations' => $kept,
            'analysis' => ai_enrich_analysis_diffs(cr_public_analysis($analysis)),
            'review' => null,
        ];
        cr_save($req);
        if ($keyHash !== '') {
            store_submit_key_put($keyHash, (string)$req['id'], (string)($account['id'] ?? ''));
            store_submit_keys_prune();
        }
        return ['req' => $req, 'duplicate' => false];
    });
}

/** Добавляет сообщение в переписку по Change Request и отмечает прочитанным отправителем. */
function ai_cr_reply(array $req, string $msgRole, string $authorId, string $authorName, string $text): array
{
    return store_tx(function () use ($req, $msgRole, $authorId, $authorName, $text): array {
        $created = cr_msg_add((string)$req['id'], $msgRole, $authorId, $authorName, $text);
        cr_msg_mark_read((string)$req['id'], $msgRole);
        $fresh = cr_load((string)$req['id']) ?? $req;
        $fresh['updatedAt'] = cr_now();
        cr_save($fresh);
        return $created;
    });
}

/** Отзывает ожидающий Change Request под SQLite-блокировкой. */
function ai_cr_withdraw(string $reqId, bool $isAdmin): array
{
    return store_tx(function () use ($reqId, $isAdmin): array {
        $req = cr_load_visible($reqId, $isAdmin);
        if ($req['status'] !== 'pending') {
            throw new CrInputError('Можно отозвать только запрос на рассмотрении.', 409, ['code' => 'request_not_pending']);
        }
        $req['status'] = 'withdrawn';
        $req['updatedAt'] = cr_now();
        cr_save($req);
        return $req;
    });
}

// ── Встроенный ИИ-чат редактора ─────────────────────────────────────────────
// Панель чата на странице работает через action=chat: сервер проксирует
// переписку к OpenAI-совместимому провайдеру. Ключ и модель живут только в
// окружении процесса (EDITOR_STUDIO_LLM_*), в браузер не попадают. Без ключа
// action=chat отвечает chat_not_configured (503), а chat_status — false.

/**
 * Каталог провайдеров для выпадающего списка в настройках: у каждого —
 * тип протокола (openai-совместимый или нативный anthropic), базовый URL,
 * подсказка модели и ключа. Выбор пресета лишь заполняет поля формы;
 * Base URL и модель всегда можно поправить вручную (пресет custom).
 */
function ai_chat_provider_presets(): array
{
    $preset = static fn(string $id, string $label, string $type, string $baseUrl, string $model, string $keyHint, bool $keyOptional = false): array => [
        'id' => $id,
        'label' => $label,
        'type' => $type,
        'base_url' => $baseUrl,
        'model' => $model,
        'key_hint' => $keyHint,
        'key_optional' => $keyOptional,
    ];
    $list = [
        $preset('openai', 'OpenAI', 'openai', 'https://api.openai.com/v1', 'gpt-4o-mini', 'sk-…'),
        $preset('anthropic', 'Anthropic (Claude)', 'anthropic', 'https://api.anthropic.com/v1', 'claude-sonnet-4-5', 'sk-ant-…'),
        $preset('gemini', 'Google Gemini', 'openai', 'https://generativelanguage.googleapis.com/v1beta/openai', 'gemini-2.5-flash', 'AIza…'),
        $preset('openrouter', 'OpenRouter', 'openai', 'https://openrouter.ai/api/v1', 'openai/gpt-4o-mini', 'sk-or-…'),
        $preset('groq', 'Groq', 'openai', 'https://api.groq.com/openai/v1', 'llama-3.3-70b-versatile', 'gsk_…'),
        $preset('deepseek', 'DeepSeek', 'openai', 'https://api.deepseek.com/v1', 'deepseek-chat', 'sk-…'),
        $preset('mistral', 'Mistral AI', 'openai', 'https://api.mistral.ai/v1', 'mistral-large-latest', 'sk-…'),
        $preset('xai', 'xAI (Grok)', 'openai', 'https://api.x.ai/v1', 'grok-4', 'xai-…'),
        $preset('together', 'Together AI', 'openai', 'https://api.together.xyz/v1', 'meta-llama/Llama-3.3-70B-Instruct-Turbo', 'sk-…'),
        $preset('fireworks', 'Fireworks AI', 'openai', 'https://api.fireworks.ai/inference/v1', 'accounts/fireworks/models/llama-v3p3-70b-instruct', 'fw_…'),
        $preset('ollama', 'Ollama (local)', 'openai', 'http://localhost:11434/v1', 'llama3.1', 'not required', true),
        $preset('lmstudio', 'LM Studio (local)', 'openai', 'http://localhost:1234/v1', 'local-model', 'not required', true),
        $preset('custom', 'Custom', 'openai', '', '', '…'),
    ];
    $byId = [];
    foreach ($list as $item) {
        $byId[$item['id']] = $item;
    }
    return $byId;
}

/**
 * Конфигурация провайдера: ключ, base URL и модель.
 * Приоритет: настройки сервера (ключ ai_chat в SQLite, заполняются со страницы
 * настроек) → переменные окружения EDITOR_STUDIO_LLM_* → значения по умолчанию.
 */
function ai_chat_config(): array
{
    $env = static fn(string $name): string => is_string(getenv($name)) ? trim((string)getenv($name)) : '';
    $stored = ai_chat_stored_settings();
    $key = (string)($stored['api_key'] ?? '');
    $base = (string)($stored['base_url'] ?? '');
    $model = (string)($stored['model'] ?? '');
    $presetId = (string)($stored['preset'] ?? '');
    $preset = $presetId !== '' ? (ai_chat_provider_presets()[$presetId] ?? null) : null;
    $source = null;
    if ($key !== '') {
        $source = 'settings';
    } else {
        $key = $env('EDITOR_STUDIO_LLM_API_KEY');
        if ($key !== '') {
            $source = 'env';
        }
    }
    if ($model === '') {
        $model = $env('EDITOR_STUDIO_LLM_MODEL');
    }
    if ($base === '') {
        $base = $env('EDITOR_STUDIO_LLM_BASE_URL');
    }
    if ($base === '' && is_array($preset) && (string)($preset['base_url'] ?? '') !== '') {
        $base = (string)$preset['base_url'];
    }
    $provider = (string)($stored['provider'] ?? '');
    if (!in_array($provider, ['openai', 'anthropic'], true)) {
        // auto: тип пресета, иначе Anthropic по хосту, иначе OpenAI-совместимый
        $provider = is_array($preset)
            ? (string)($preset['type'] ?? 'openai')
            : (($base !== '' && stripos($base, 'anthropic.com') !== false) ? 'anthropic' : 'openai');
    }
    $anthropic = $provider === 'anthropic';
    if ($base === '') {
        $base = $anthropic ? 'https://api.anthropic.com/v1' : 'https://api.openai.com/v1';
    }
    $guestToken = (string)($stored['guest_token'] ?? '');
    return [
        'configured' => $key !== '' || (is_array($preset) && !empty($preset['key_optional'])),
        'api_key' => $key,
        'base_url' => rtrim($base, '/'),
        'model' => $model !== '' ? $model : ($anthropic ? 'claude-sonnet-4-5' : 'gpt-4o-mini'),
        'provider' => $provider,
        'anthropic' => $anthropic,
        'preset' => $presetId,
        'source' => $source,
        'guest_bound' => $guestToken !== '' && (string)($stored['guest_id'] ?? '') !== '',
    ];
}

/** Сырые настройки чата из SQLite (только сервер; наружу — ai_chat_public_settings). */
function ai_chat_stored_settings(): array
{
    if (!function_exists('store_settings_load')) {
        return [];
    }
    try {
        $all = store_settings_load();
    } catch (Throwable) {
        return [];
    }
    $stored = $all['ai_chat'] ?? [];
    return is_array($stored) ? $stored : [];
}

/** Безопасный снимок настроек для браузера: без ключа и без токена гостя. */
function ai_chat_public_settings(): array
{
    $config = ai_chat_config();
    $stored = ai_chat_stored_settings();
    $guest = null;
    $guestId = (string)($stored['guest_id'] ?? '');
    if ($guestId !== '' && function_exists('store_guest_user_get')) {
        $row = store_guest_user_get($guestId);
        if (is_array($row)) {
            $guest = ['id' => (string)($row['id'] ?? $guestId), 'name' => (string)($row['name'] ?? $guestId)];
        }
    }
    return [
        'ok' => true,
        'configured' => $config['configured'],
        'source' => $config['source'],
        'base_url' => (string)($stored['base_url'] ?? ''),
        'model' => $config['model'],
        'has_key' => (string)($stored['api_key'] ?? '') !== '',
        'provider' => (string)($stored['provider'] ?? 'auto'),
        'provider_resolved' => $config['provider'],
        'preset' => (string)($stored['preset'] ?? ''),
        'presets' => array_values(ai_chat_provider_presets()),
        'guest_bound' => $guest !== null,
        'guest' => $guest,
        'last_probe' => is_array($stored['last_probe'] ?? null) ? $stored['last_probe'] : null,
    ];
}

/** Сохранение настроек провайдера (админ). Пустой ключ = оставить прежний. */
function ai_chat_save_settings(array $input): array
{
    $stored = ai_chat_stored_settings();
    $apiKey = $input['api_key'] ?? null;
    if (is_string($apiKey)) {
        $apiKey = trim($apiKey);
        if ($apiKey !== '') {
            if (strlen($apiKey) > 512) {
                throw new CrInputError('Слишком длинный API-ключ.', 400, ['field' => 'api_key']);
            }
            $stored['api_key'] = $apiKey;
        }
    }
    if (!empty($input['clear_key'])) {
        unset($stored['api_key']);
    }
    if (isset($input['base_url']) && is_string($input['base_url'])) {
        $base = trim($input['base_url']);
        if ($base !== '' && !preg_match('~^https?://~i', $base)) {
            throw new CrInputError('Base URL должен начинаться с http:// или https://.', 400, ['field' => 'base_url']);
        }
        if (strlen($base) > 300) {
            throw new CrInputError('Слишком длинный Base URL.', 400, ['field' => 'base_url']);
        }
        $stored['base_url'] = $base;
    }
    if (isset($input['preset']) && is_string($input['preset'])) {
        $presetId = trim($input['preset']);
        if ($presetId !== '' && !isset(ai_chat_provider_presets()[$presetId])) {
            throw new CrInputError('Неизвестный провайдер из списка.', 400, ['field' => 'preset']);
        }
        $stored['preset'] = $presetId;
    }
    if (isset($input['provider']) && is_string($input['provider'])) {
        $provider = trim($input['provider']);
        if (!in_array($provider, ['', 'auto', 'openai', 'anthropic'], true)) {
            throw new CrInputError('Неизвестный тип провайдера (ожидается auto, openai или anthropic).', 400, ['field' => 'provider']);
        }
        $stored['provider'] = $provider;
    }
    if (isset($input['model']) && is_string($input['model'])) {
        $model = trim($input['model']);
        if (strlen($model) > 200) {
            throw new CrInputError('Слишком длинное имя модели.', 400, ['field' => 'model']);
        }
        $stored['model'] = $model;
    }
    store_settings_set('ai_chat', $stored);
    if (function_exists('editor_audit')) {
        editor_audit('ai_chat.settings_save', '', [
            'source' => ai_chat_config()['source'],
            'model' => ai_chat_config()['model'],
        ]);
    }
    return ai_chat_public_settings();
}

/** Системный промпт: кто мы, чем умеет AI API и какая страница открыта. */
function ai_chat_system_prompt(?string $editor, ?string $page): string
{
    $where = trim((string)$page) !== '' ? trim((string)$page) : 'Editor Studio';
    $editorPart = trim((string)$editor) !== '' ? ' (editor key: "' . trim((string)$editor) . '")' : '';
    return implode("\n", [
        'You are the built-in assistant of Editor Studio, a web admin panel for the Teeworlds MRPG game database and scenario editor.',
        "The user currently has this page open: {$where}{$editorPart}. Answer in the user's language, concise and practical.",
        'You can explain editors, fields, relations and game mechanics, and help draft scenario JSON and Change Request payloads.',
        'Changes cannot be applied directly from this chat: edits go through the AI API Change Request flow (guest session, admin review). The API offers read/search/analyze actions (bootstrap, manifest, scenario_guide, search, context, analyze, similar, get, list, references) and write actions validate/preview/propose. For scenarios read the scenario guide: action=scenario_guide; the latest cutscene mechanics are in its "cutscenes" section.',
        'You also have tools in this chat: search_records, entity_context, scenario_guide, analyze_scenario, validate_operations, create_change_request and editor_link. Always search or open the entity before inventing IDs; validate operations before creating a request; create_change_request submits a pending Change Request for admin review (never a direct database write) and returns its link — include that link in your answer as a Markdown link. Ask the user before retrying with confirm_dangerous=true. Use editor_link to produce editor deep links (for example items-editor.html?resource=items&record=42) and include them when referring to records. For balance questions, base estimates on search/context/analyze evidence and keep facts, measurements and assumptions separate.',
        'Never claim you changed data or ran a tool you did not run. If a fact needs the live database or map, say exactly which API action or editor page provides it.',
    ]);
}

/**
 * Нормализация входящих сообщений: только user/assistant, последние ≤40,
 * суммарно ≤60000 символов, последнее — вопрос пользователя.
 *
 * @return array{ok: bool, messages: list<array{role: string, content: string}>, code?: string, error?: string, status?: int, field?: string}
 */
function ai_chat_normalize_messages(mixed $raw): array
{
    $fail = static fn(string $code, string $error, int $status, string $field): array => [
        'ok' => false, 'messages' => [], 'code' => $code, 'error' => $error, 'status' => $status, 'field' => $field,
    ];
    if (!is_array($raw) || $raw === []) {
        return $fail('chat_messages_required', 'Нужен непустой массив messages.', 400, 'messages');
    }
    if (count($raw) > 60) {
        return $fail('chat_too_many_messages', 'Слишком много сообщений в переписке (максимум 60).', 400, 'messages');
    }
    $clean = [];
    foreach ($raw as $index => $message) {
        if (!is_array($message)) {
            return $fail('chat_message_invalid', 'Каждое сообщение должно быть объектом {role, content}.', 400, "messages[{$index}]");
        }
        $role = (string)($message['role'] ?? '');
        if (!in_array($role, ['user', 'assistant'], true)) {
            return $fail('chat_role_invalid', 'Допустимы только роли user и assistant.', 400, "messages[{$index}].role");
        }
        $content = $message['content'] ?? null;
        if (!is_string($content) || trim($content) === '') {
            return $fail('chat_content_required', 'Текст сообщения не может быть пустым.', 400, "messages[{$index}].content");
        }
        $length = function_exists('mb_strlen') ? mb_strlen($content) : strlen($content);
        if ($length > 8000) {
            return $fail('chat_content_too_long', 'Сообщение длиннее 8000 символов.', 400, "messages[{$index}].content");
        }
        $clean[] = ['role' => $role, 'content' => $content];
    }
    if ($clean[count($clean) - 1]['role'] !== 'user') {
        return $fail('chat_last_message_not_user', 'Последнее сообщение должно быть от пользователя.', 400, 'messages');
    }
    // Последние ≤40 сообщений в пределах суммарного лимита контекста.
    $selected = [];
    $total = 0;
    for ($i = count($clean) - 1; $i >= 0 && count($selected) < 40; $i--) {
        $len = function_exists('mb_strlen') ? mb_strlen($clean[$i]['content']) : strlen($clean[$i]['content']);
        if ($total + $len > 60000 && $selected !== []) {
            break;
        }
        array_unshift($selected, $clean[$i]);
        $total += $len;
    }
    return ['ok' => true, 'messages' => $selected];
}

/** Тело запроса к провайдеру (OpenAI-совместимый chat/completions). */
function ai_chat_build_payload(array $config, array $messages, string $system): array
{
    return [
        'model' => $config['model'],
        'messages' => array_merge([['role' => 'system', 'content' => $system]], $messages),
        'temperature' => 0.4,
    ];
}

/** Достаёт текст ответа из распарсенного JSON провайдера. */
function ai_chat_extract_reply(mixed $decoded): ?string
{
    if (!is_array($decoded)) {
        return null;
    }
    $content = $decoded['choices'][0]['message']['content'] ?? null;
    return is_string($content) && trim($content) !== '' ? $content : null;
}

/** Короткая обрезка текста по символам (безопасна для UTF-8). */
function ai_chat_truncate(string $text, int $limit): string
{
    if (function_exists('mb_strlen') && mb_strlen($text) > $limit) {
        return mb_substr($text, 0, $limit);
    }
    return strlen($text) > $limit ? substr($text, 0, $limit) : $text;
}

/** HTTP-вызов провайдера (curl или stream-контекст). Ключ наружу не светит. */
function ai_chat_http_json(array $config, string $method, string $path, ?array $payload, int $timeout): array
{
    $url = $config['base_url'] . $path;
    $body = $payload !== null ? json_encode($payload, JSON_UNESCAPED_UNICODE) : '';
    if ($payload !== null && $body === false) {
        return ['ok' => false, 'status' => 0, 'decoded' => null, 'error' => 'Не удалось собрать запрос к провайдеру.'];
    }
    $headers = !empty($config['anthropic'])
        ? ['x-api-key: ' . $config['api_key'], 'anthropic-version: 2023-06-01', 'Content-Type: application/json']
        : ['Authorization: Bearer ' . (($config['api_key'] ?? '') !== '' ? $config['api_key'] : 'local'), 'Content-Type: application/json'];
    $status = 0;
    $responseBody = '';
    if (function_exists('curl_init')) {
        $ch = curl_init($url);
        $options = [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_CONNECTTIMEOUT => 10,
            CURLOPT_TIMEOUT => $timeout,
        ];
        if (strtoupper($method) === 'POST') {
            $options[CURLOPT_POST] = true;
            $options[CURLOPT_POSTFIELDS] = $body;
        }
        curl_setopt_array($ch, $options);
        $responseBody = curl_exec($ch);
        $status = (int)curl_getinfo($ch, CURLINFO_RESPONSE_CODE);
        $curlError = curl_error($ch);
        curl_close($ch);
        if ($responseBody === false) {
            return ['ok' => false, 'status' => $status, 'decoded' => null, 'error' => 'Провайдер недоступен: ' . ($curlError !== '' ? $curlError : 'network error')];
        }
    } else {
        $http = [
            'method' => strtoupper($method),
            'header' => implode("\r\n", $headers),
            'timeout' => $timeout,
            'ignore_errors' => true,
        ];
        if ($payload !== null) {
            $http['content'] = $body;
        }
        $context = stream_context_create(['http' => $http]);
        $responseBody = file_get_contents($url, false, $context);
        foreach ($http_response_header ?? [] as $line) {
            if (preg_match('~^HTTP/\S+\s+(\d+)~', $line, $m)) {
                $status = (int)$m[1];
            }
        }
        if ($responseBody === false) {
            return ['ok' => false, 'status' => $status, 'decoded' => null, 'error' => 'Провайдер недоступен: network error'];
        }
    }
    $decoded = json_decode((string)$responseBody, true);
    $decoded = is_array($decoded) ? $decoded : null;
    $ok = $status >= 200 && $status < 300;
    $error = '';
    if (!$ok) {
        $providerError = $decoded !== null ? (string)($decoded['error']['message'] ?? $decoded['error'] ?? '') : '';
        $error = 'Провайдер ИИ ответил с ошибкой' . ($status > 0 ? " (HTTP {$status})" : '') . (trim($providerError) !== '' ? ': ' . ai_chat_truncate(trim($providerError), 300) : '.');
    }
    return ['ok' => $ok, 'status' => $status, 'decoded' => $decoded, 'error' => $error];
}

/**
 * Перевод внутренней переписки (OpenAI-формат с tool_calls) в формат
 * Anthropic Messages: system отдельно, tool_use/tool_result блоками,
 * инструменты — с input_schema, обязательный max_tokens.
 */
function ai_chat_anthropic_payload(array $config, array $wire, array $tools): array
{
    $systemParts = [];
    $messages = [];
    $toolBuffer = [];
    $flushTools = static function () use (&$messages, &$toolBuffer): void {
        if ($toolBuffer !== []) {
            $messages[] = ['role' => 'user', 'content' => $toolBuffer];
            $toolBuffer = [];
        }
    };
    foreach ($wire as $message) {
        if (!is_array($message)) {
            continue;
        }
        $role = (string)($message['role'] ?? '');
        if ($role === 'system') {
            $flushTools();
            $systemParts[] = (string)($message['content'] ?? '');
            continue;
        }
        if ($role === 'tool') {
            $toolBuffer[] = [
                'type' => 'tool_result',
                'tool_use_id' => (string)($message['tool_call_id'] ?? ''),
                'content' => (string)($message['content'] ?? ''),
            ];
            continue;
        }
        $flushTools();
        if ($role === 'assistant' && is_array($message['tool_calls'] ?? null)) {
            $blocks = [];
            $text = is_string($message['content'] ?? null) ? trim($message['content']) : '';
            if ($text !== '') {
                $blocks[] = ['type' => 'text', 'text' => $message['content']];
            }
            foreach ($message['tool_calls'] as $call) {
                $fn = is_array($call['function'] ?? null) ? $call['function'] : [];
                $input = json_decode((string)($fn['arguments'] ?? '{}'), true);
                $blocks[] = [
                    'type' => 'tool_use',
                    'id' => (string)($call['id'] ?? ''),
                    'name' => (string)($fn['name'] ?? ''),
                    'input' => is_array($input) ? $input : new stdClass(),
                ];
            }
            if ($blocks !== []) {
                $messages[] = ['role' => 'assistant', 'content' => $blocks];
            }
            continue;
        }
        $messages[] = [
            'role' => $role === 'assistant' ? 'assistant' : 'user',
            'content' => (string)($message['content'] ?? ''),
        ];
    }
    $flushTools();

    $payload = [
        'model' => $config['model'],
        'max_tokens' => 4096,
        'messages' => $messages,
        'temperature' => 0.4,
    ];
    $system = trim(implode("\n\n", array_filter($systemParts, static fn($part): bool => trim((string)$part) !== '')));
    if ($system !== '') {
        $payload['system'] = $system;
    }
    if ($tools !== []) {
        $payload['tools'] = array_map(static fn($tool): array => [
            'name' => (string)($tool['function']['name'] ?? ''),
            'description' => (string)($tool['function']['description'] ?? ''),
            'input_schema' => is_array($tool['function']['parameters'] ?? null)
                ? $tool['function']['parameters']
                : ['type' => 'object', 'properties' => new stdClass()],
        ], $tools);
        $payload['tool_choice'] = ['type' => 'auto'];
    }
    return $payload;
}

/**
 * Один ход провайдера в нормализованном виде: {ok, status, error, content,
 * tool_calls: [{id, name, arguments(массив)}]}. Работает с OpenAI-совместимым
 * API и с нативным Anthropic (Claude).
 */
function ai_chat_complete_once(array $config, array $wire, array $tools): array
{
    if (!empty($config['anthropic'])) {
        $resp = ai_chat_http_json($config, 'POST', '/messages', ai_chat_anthropic_payload($config, $wire, $tools), 120);
        if (!$resp['ok']) {
            return ['ok' => false, 'status' => $resp['status'], 'error' => $resp['error'], 'content' => null, 'tool_calls' => []];
        }
        $text = '';
        $calls = [];
        $blocks = is_array($resp['decoded']['content'] ?? null) ? $resp['decoded']['content'] : [];
        foreach ($blocks as $block) {
            if (!is_array($block)) {
                continue;
            }
            if (($block['type'] ?? '') === 'text') {
                $text .= (string)($block['text'] ?? '');
            } elseif (($block['type'] ?? '') === 'tool_use') {
                $calls[] = [
                    'id' => (string)($block['id'] ?? ''),
                    'name' => (string)($block['name'] ?? ''),
                    'arguments' => is_array($block['input'] ?? null) ? $block['input'] : [],
                ];
            }
        }
        return ['ok' => true, 'status' => $resp['status'], 'error' => '', 'content' => $text !== '' ? $text : null, 'tool_calls' => $calls];
    }

    $payload = ['model' => $config['model'], 'messages' => $wire, 'temperature' => 0.4];
    if ($tools !== []) {
        $payload['tools'] = $tools;
        $payload['tool_choice'] = 'auto';
    }
    $resp = ai_chat_http_json($config, 'POST', '/chat/completions', $payload, 120);
    if (!$resp['ok']) {
        return ['ok' => false, 'status' => $resp['status'], 'error' => $resp['error'], 'content' => null, 'tool_calls' => []];
    }
    $message = $resp['decoded']['choices'][0]['message'] ?? null;
    if (!is_array($message)) {
        return ['ok' => false, 'status' => $resp['status'], 'error' => 'Провайдер вернул неожиданный ответ.', 'content' => null, 'tool_calls' => []];
    }
    $calls = [];
    $rawCalls = is_array($message['tool_calls'] ?? null) ? $message['tool_calls'] : [];
    foreach ($rawCalls as $call) {
        $fn = is_array($call['function'] ?? null) ? $call['function'] : [];
        $decodedArgs = json_decode((string)($fn['arguments'] ?? '{}'), true);
        $calls[] = [
            'id' => (string)($call['id'] ?? ''),
            'name' => (string)($fn['name'] ?? ''),
            'arguments' => is_array($decodedArgs) ? $decodedArgs : [],
        ];
    }
    $content = is_string($message['content'] ?? null) ? $message['content'] : null;
    return ['ok' => true, 'status' => $resp['status'], 'error' => '', 'content' => $content, 'tool_calls' => $calls];
}

/** Вызов провайдера чата без инструментов (совместимость). */
function ai_chat_call_provider(array $config, array $payload): array
{
    $messages = is_array($payload['messages'] ?? null) ? $payload['messages'] : [];
    $once = ai_chat_complete_once($config, $messages, []);
    if ($once['ok'] && is_string($once['content'] ?? null) && trim($once['content']) !== '') {
        return ['ok' => true, 'status' => $once['status'], 'reply' => $once['content']];
    }
    return [
        'ok' => false,
        'status' => $once['status'],
        'error' => ($once['error'] ?? '') !== '' ? $once['error'] : 'Провайдер вернул неожиданный ответ.',
    ];
}

/**
 * Проверка подключения и «переизучение базы»: пинг провайдера (/models) +
 * снимок состояния (модель, число доступных моделей, время). Результат
 * сохраняется в настройках и виден на странице настроек.
 */
function ai_chat_probe(): array
{
    $config = ai_chat_config();
    $probe = [
        'at' => gmdate('Y-m-d\TH:i:s\Z'),
        'ok' => false,
        'model' => $config['model'],
        'models_available' => null,
        'detail' => '',
    ];
    if (!$config['configured']) {
        $probe['detail'] = 'Провайдер не настроен: задайте API-ключ в настройках или через EDITOR_STUDIO_LLM_API_KEY.';
    } else {
        $resp = ai_chat_http_json($config, 'GET', '/models', null, 20);
        $models = is_array($resp['decoded']['data'] ?? null) ? $resp['decoded']['data'] : null;
        $probe['models_available'] = $models !== null ? count($models) : null;
        $probe['ok'] = $resp['ok'];
        $probe['detail'] = $resp['ok']
            ? 'Подключение работает; провайдер отдаёт список моделей, контекст редактора актуален.'
            : $resp['error'];
    }
    $stored = ai_chat_stored_settings();
    $stored['last_probe'] = $probe;
    store_settings_set('ai_chat', $stored);
    if (function_exists('editor_audit')) {
        editor_audit('ai_chat.probe', '', ['ok' => $probe['ok'], 'model' => $probe['model']]);
    }
    return array_merge(ai_chat_public_settings(), ['probe' => $probe]);
}

// ── Гостевой аккаунт чата ───────────────────────────────────────────────────
// Действия ассистента в редакторе выполняются от лица отдельного гостя
// «AI assistant» с AI-токеном (read/create/update): так запросы на изменение
// проходят ту же проверку и ревью администратора, что и внешние AI-клиенты.

/** Идентичность привязанного гостя, если токен ещё жив; иначе null. */
function ai_chat_guest_identity(): ?array
{
    $stored = ai_chat_stored_settings();
    $guestId = trim((string)($stored['guest_id'] ?? ''));
    $token = (string)($stored['guest_token'] ?? '');
    if ($guestId === '' || $token === '') {
        return null;
    }
    $row = function_exists('store_guest_user_get') ? store_guest_user_get($guestId) : null;
    if (!is_array($row)) {
        return null;
    }
    if (function_exists('store_ai_token_find_by_hash')) {
        $tok = store_ai_token_find_by_hash(hash('sha256', $token));
        $valid = is_array($tok)
            && (string)($tok['revokedAt'] ?? '') === ''
            && (string)($tok['guestId'] ?? '') === $guestId
            && !(function_exists('ai_token_expired') && ai_token_expired($tok));
        if (!$valid) {
            return null;
        }
    }
    $pages = is_array($row['pages'] ?? null) ? array_values($row['pages']) : [];
    return [
        'guest_id' => $guestId,
        'pages' => $pages,
        'account' => [
            'id' => (string)($row['id'] ?? $guestId),
            'login' => (string)($row['login'] ?? $guestId),
            'name' => (string)($row['name'] ?? $guestId),
            'pages' => $pages,
        ],
    ];
}

/** Создаёт (или находит) сервисного гостя и выдаёт ему AI-токен чата. */
function ai_chat_bind_guest(): array
{
    $login = 'ai-assistant';
    $user = function_exists('store_guest_user_by_login') ? store_guest_user_by_login($login) : null;
    if (!is_array($user)) {
        $user = [
            'id' => $login,
            'login' => $login,
            'name' => 'AI assistant',
            'enabled' => true,
            'pages' => function_exists('editor_guest_page_keys') ? editor_guest_page_keys() : [],
            'sessionVersion' => 1,
        ];
        // Случайный пароль сервисного гостя: вход по паролю никому не нужен,
        // доступ — только по AI-токену чата.
        $user['passwordHash'] = password_hash(bin2hex(random_bytes(32)), PASSWORD_DEFAULT);
        if (!store_guest_user_insert($user)) {
            throw new CrInputError('Не удалось создать гостевого аккаунта AI assistant.', 500);
        }
        $user = store_guest_user_by_login($login) ?? $user;
    }
    $guestId = (string)($user['id'] ?? $login);
    $stored = ai_chat_stored_settings();
    if (!empty($stored['guest_token_id']) && function_exists('store_ai_token_revoke')) {
        store_ai_token_revoke((string)$stored['guest_token_id'], gmdate('Y-m-d\TH:i:s\Z'));
    }
    $rawSecret = 'esai_' . bin2hex(random_bytes(24));
    $tok = [
        'id' => ai_token_new_id(),
        'tokenHash' => hash('sha256', $rawSecret),
        'tokenPrefix' => substr($rawSecret, 0, 12) . '…',
        'guestId' => $guestId,
        'name' => 'Built-in editor AI chat',
        'scopes' => ai_token_normalize_scopes(['read', 'create', 'update']),
        'pages' => is_array($user['pages'] ?? null) ? array_values($user['pages']) : [],
        'createdAt' => gmdate('Y-m-d\TH:i:s\Z'),
        'expiresAt' => '',
        'lastUsedAt' => '',
        'revokedAt' => '',
    ];
    store_ai_token_insert($tok);
    $stored['guest_id'] = $guestId;
    $stored['guest_token_id'] = $tok['id'];
    $stored['guest_token'] = $rawSecret;
    $stored['guest_bound_at'] = gmdate('Y-m-d\TH:i:s\Z');
    store_settings_set('ai_chat', $stored);
    if (function_exists('editor_audit')) {
        editor_audit('ai_chat.bind_guest', '', ['guest_id' => $guestId, 'token_id' => $tok['id']]);
    }
    return [
        'ok' => true,
        'guest' => ['id' => $guestId, 'name' => (string)($user['name'] ?? $guestId)],
        'token_prefix' => $tok['tokenPrefix'],
    ];
}

/** Отзывает токен гостя чата и отвязывает аккаунт. */
function ai_chat_unbind_guest(): array
{
    $stored = ai_chat_stored_settings();
    if (!empty($stored['guest_token_id']) && function_exists('store_ai_token_revoke')) {
        store_ai_token_revoke((string)$stored['guest_token_id'], gmdate('Y-m-d\TH:i:s\Z'));
    }
    $guestId = (string)($stored['guest_id'] ?? '');
    unset($stored['guest_id'], $stored['guest_token_id'], $stored['guest_token'], $stored['guest_bound_at']);
    store_settings_set('ai_chat', $stored);
    if (function_exists('editor_audit')) {
        editor_audit('ai_chat.unbind_guest', '', ['guest_id' => $guestId]);
    }
    return array_merge(ai_chat_public_settings(), ['ok' => true]);
}

/** Ссылка на запись в её редакторе (формат deep-link студии), если известна. */
function ai_chat_resource_url(string $resource, mixed $id): ?string
{
    $pages = [
        'items' => 'items-editor.html',
        'quests' => 'quests-editor.html',
        'bots_info' => 'bots-info-editor.html',
        'bots_npc' => 'bots-npc-editor.html',
        'bots_mobs' => 'mobs-editor.html',
        'worlds' => 'worlds-editor.html',
        'crafts' => 'crafts-editor.html',
        'warehouses' => 'warehouse-editor.html',
        'dungeons' => 'dungeons-editor.html',
        'aethers' => 'aethers-editor.html',
        'quest_boards' => 'quest-boards-editor.html',
        'vouchers' => 'vouchers-editor.html',
        'nodes_collecting' => 'nodes-collecting-editor.html',
    ];
    if (!isset($pages[$resource]) || !is_numeric($id)) {
        return null;
    }
    return $pages[$resource] . '?resource=' . $resource . '&record=' . (int)$id;
}

// ── Инструменты агента чата ─────────────────────────────────────────────────

/** Определения инструментов для провайдера (OpenAI-совместимый формат). */
function ai_chat_tool_definitions(): array
{
    $fn = static fn(string $name, string $description, array $properties, array $required = []): array => [
        'type' => 'function',
        'function' => [
            'name' => $name,
            'description' => $description,
            'parameters' => ['type' => 'object', 'properties' => $properties, 'required' => $required, 'additionalProperties' => false],
        ],
    ];
    return [
        $fn('search_records', 'Search database records and scenario files by text. Use before referencing IDs.', [
            'q' => ['type' => 'string', 'description' => 'Search query'],
            'resources' => ['type' => 'array', 'items' => ['type' => 'string'], 'description' => 'Optional resource whitelist (items, quests, worlds, bots_info, scenarios, ...)'],
            'limit_per_resource' => ['type' => 'integer', 'description' => 'Max matches per resource, default 5'],
        ], ['q']),
        $fn('entity_context', 'Open one record (or a scenario file) with its relations and linked records.', [
            'resource' => ['type' => 'string', 'description' => 'Resource name'],
            'id' => ['type' => ['integer', 'string'], 'description' => 'Record ID or scenario filename'],
        ], ['resource', 'id']),
        $fn('scenario_guide', 'Read a section of the scenario authoring guide (cutscenes, patterns, components, ...).', [
            'section' => ['type' => 'string', 'description' => 'Section name; omit for the table of contents'],
        ]),
        $fn('analyze_scenario', 'Deep-analyze a scenario file in scenarios/: links, tags, variables, design hints.', [
            'filename' => ['type' => 'string', 'description' => 'File name such as example_08_boss_prism_titan_phases.json'],
        ], ['filename']),
        $fn('validate_operations', 'Validate Change Request operations (same checks as action=validate) without submitting anything.', [
            'operations' => ['type' => 'array', 'description' => 'Operations like {"action":"create","resource":"items","data":{...}}'],
        ], ['operations']),
        $fn('create_change_request', 'Submit a pending Change Request as the bound AI guest (admin review required; never a direct write). Validate first. Returns the request link.', [
            'operations' => ['type' => 'array', 'description' => 'Operations to submit'],
            'message' => ['type' => 'string', 'description' => 'Short explanation for the reviewer'],
            'confirm_dangerous' => ['type' => 'boolean', 'description' => 'Set true only after the user explicitly confirmed dangerous/deleting operations'],
        ], ['operations']),
        $fn('editor_link', 'Build a deep link to an editor page (for example items-editor.html?resource=items&record=42).', [
            'page' => ['type' => 'string', 'description' => 'Page file such as scenarios.html or items-editor.html'],
            'query' => ['type' => 'string', 'description' => 'Query string without leading ?, e.g. resource=items&record=42'],
        ], ['page']),
    ];
}

/**
 * Исполнение одного инструмента. Идентичность: привязанный гость (если есть)
 * или текущая сессия для чтения; создание запросов — только от гостя.
 * $identity: ['db' => mysqli, 'role' => string, 'guest_pages' => ?array,
 *             'account' => array, 'bound' => bool, 'limits' => array]
 */
function ai_chat_execute_tool(string $name, mixed $args, array $identity): array
{
    $db = $identity['db'];
    $role = (string)$identity['role'];
    $guestPages = $identity['guest_pages'] ?? null;
    $bound = (bool)($identity['bound'] ?? false);
    $args = is_array($args) ? $args : [];

    switch ($name) {
        case 'search_records': {
            $q = trim((string)($args['q'] ?? ''));
            if ($q === '') {
                return ['ok' => false, 'error' => 'Укажите q — текст поиска.'];
            }
            $resources = isset($args['resources']) && is_array($args['resources'])
                ? array_values(array_filter(array_map('strval', $args['resources'])))
                : null;
            $res = ai_global_search($db, $q, $role, null, [
                'resources' => $resources,
                'limit_per_resource' => isset($args['limit_per_resource']) ? (int)$args['limit_per_resource'] : null,
            ]);
            return ['ok' => true, 'result' => $res];
        }
        case 'entity_context': {
            $resource = trim((string)($args['resource'] ?? ''));
            $id = $args['id'] ?? null;
            if ($resource === '' || $id === null || $id === '') {
                return ['ok' => false, 'error' => 'Нужны resource и id.'];
            }
            $result = ai_build_entity_context($db, $resource, $id, $role, $guestPages);
            $url = ai_chat_resource_url($resource, $id);
            if ($url !== null) {
                $result['url'] = $url;
            }
            return ['ok' => true, 'result' => $result];
        }
        case 'scenario_guide': {
            $section = trim((string)($args['section'] ?? ''));
            if ($section === '') {
                return ['ok' => true, 'sections' => ai_scenario_guide_sections(), 'version' => AI_SCENARIO_GUIDE_VERSION];
            }
            $data = ai_scenario_guide_section($section);
            if ($data === null) {
                return ['ok' => false, 'error' => 'Неизвестная секция гайда сценариев.', 'sections' => ai_scenario_guide_sections()];
            }
            return ['ok' => true, 'section' => $section, 'data' => $data];
        }
        case 'analyze_scenario': {
            $filename = trim((string)($args['filename'] ?? ''));
            if ($filename === '') {
                return ['ok' => false, 'error' => 'Укажите filename сценария.'];
            }
            $analysis = ai_analyze_scenario($db, $filename, $role, $guestPages);
            $summary = $analysis['summary'] ?? [];
            return ['ok' => true, 'result' => [
                'filename' => $analysis['filename'] ?? $filename,
                'summary' => $summary,
                'design_hints' => $analysis['design_hints'] ?? [],
                'unknown_component_types' => $analysis['unknown_component_types'] ?? [],
                'dependency_ok' => $analysis['dependency_ok'] ?? null,
                'missing_references' => $analysis['missing_references'] ?? [],
            ]];
        }
        case 'validate_operations':
        case 'create_change_request': {
            $ops = $args['operations'] ?? null;
            if (!is_array($ops) || $ops === []) {
                return ['ok' => false, 'error' => 'Нужен непустой массив operations.'];
            }
            $maxOps = (int)($identity['limits']['max_operations'] ?? 100);
            if (count($ops) > $maxOps) {
                return ['ok' => false, 'error' => 'Слишком много операций в одном запросе.'];
            }
            // Проверяем и создаём строго от лица гостя, чтобы результат совпадал
            // с тем, что увидит и проверит администратор.
            $val = ai_validate_operations($db, $ops, EDITOR_ROLE_GUEST, $bound ? $guestPages : null, null, $maxOps);
            $verdict = [
                'valid' => (bool)($val['valid'] ?? false),
                'errors' => array_slice(is_array($val['errors'] ?? null) ? $val['errors'] : [], 0, 10),
                'warnings' => array_slice(is_array($val['warnings'] ?? null) ? $val['warnings'] : [], 0, 10),
                'required_scopes' => $val['required_scopes'] ?? [],
                'requires_confirmation' => !empty($val['requires_confirmation']),
                'as' => $bound ? 'guest' : 'current',
            ];
            if ($name === 'validate_operations') {
                return ['ok' => true, 'result' => $verdict];
            }
            if (!$bound) {
                return ['ok' => false, 'error' => 'Гостевой аккаунт ИИ не подключён: администратор должен нажать «Подключить гостевой аккаунт» в настройках (AI assistant). Рекомендации по операциям уже проверены валидатором.', 'validation' => $verdict];
            }
            if (!$verdict['valid']) {
                return ['ok' => false, 'error' => 'Операции не прошли проверку; запрос не создан.', 'validation' => $verdict];
            }
            ai_assert_operation_scopes($val['required_scopes'] ?? []);
            if (!empty($val['requires_confirmation']) && empty($args['confirm_dangerous'])) {
                return ['ok' => false, 'error' => 'Операции требуют подтверждения пользователя (requires_confirmation). Спросите пользователя и повторите с confirm_dangerous=true только после явного согласия.', 'validation' => $verdict];
            }
            $normOps = cr_normalize_ops($val['normalized_operations'] ?? [], $maxOps);
            cr_assert_guest_resources($normOps);
            [$kept, $analysis] = cr_prepare_for_submit($db, $normOps);
            $account = $identity['account'];
            try {
                $nickname = cr_validate_nickname((string)($account['name'] ?? 'AI assistant'));
            } catch (Throwable) {
                $nickname = 'AI assistant';
            }
            $messageRaw = isset($args['message']) && is_string($args['message']) ? trim($args['message']) : '';
            $message = $messageRaw !== ''
                ? cr_validate_message($messageRaw)
                : 'Created by the built-in AI assistant in the editor chat.';
            $ip = function_exists('get_request_ip') ? (string)get_request_ip() : '';
            $res = ai_cr_submit(
                '',
                $account,
                $identity['limits'],
                $nickname,
                $message,
                $kept,
                $analysis,
                $ip,
                cr_substr(cr_clean_text((string)($_SERVER['HTTP_USER_AGENT'] ?? ''), false), 200),
                'AI chat'
            );
            $view = cr_full_view($res['req'], false);
            $requestId = (string)($view['id'] ?? ($res['req']['id'] ?? ''));
            return [
                'ok' => true,
                'request_id' => $requestId,
                'url' => 'change-requests.html?request=' . $requestId,
                'status' => $view['status'] ?? null,
                'note' => 'Запрос ожидает проверки администратора; прямая запись в базу не выполнялась.',
            ];
        }
        case 'editor_link': {
            $page = trim((string)($args['page'] ?? ''));
            if (!preg_match('/^[a-z0-9][a-z0-9-]*\.html$/', $page) || !is_file(__DIR__ . '/../' . $page)) {
                return ['ok' => false, 'error' => 'Страница редактора не найдена.'];
            }
            $query = isset($args['query']) && is_string($args['query']) ? trim($args['query'], "?& \t") : '';
            if ($query !== '' && (!preg_match('/^[A-Za-z0-9_=&%+.\-]+$/', $query) || strlen($query) > 300)) {
                return ['ok' => false, 'error' => 'Некорректная строка запроса ссылки.'];
            }
            return ['ok' => true, 'url' => $page . ($query !== '' ? '?' . $query : '')];
        }
    }
    return ['ok' => false, 'error' => 'Неизвестный инструмент: ' . $name];
}

/**
 * Агентный цикл чата: провайдер может вызывать инструменты редактора,
 * результаты возвращаются ему же; финальный текст + список выполненных
 * действий (со ссылками) уходят в панель.
 */
function ai_chat_agent_run(array $config, array $identity, array $messages, ?string $editor, ?string $page): array
{
    $wire = array_merge(
        [['role' => 'system', 'content' => ai_chat_system_prompt($editor, $page)]],
        $messages
    );
    $tools = ai_chat_tool_definitions();
    $actions = [];
    $totalCalls = 0;
    $reply = null;

    for ($round = 0; $round < 6; $round++) {
        $once = ai_chat_complete_once($config, $wire, $tools);
        if (!$once['ok']) {
            // Часть провайдеров не умеет tools: один повторный проход без них.
            if ($tools !== [] && $once['status'] === 400 && stripos((string)$once['error'], 'tool') !== false) {
                $tools = [];
                $round--;
                continue;
            }
            return ['ok' => false, 'error' => $once['error'] !== '' ? $once['error'] : 'Провайдер ИИ недоступен.', 'status' => $once['status']];
        }
        if ($once['tool_calls'] === []) {
            $reply = is_string($once['content'] ?? null) && trim($once['content']) !== '' ? $once['content'] : null;
            break;
        }
        $wire[] = [
            'role' => 'assistant',
            'content' => $once['content'],
            'tool_calls' => array_map(static fn(array $call): array => [
                'id' => $call['id'],
                'type' => 'function',
                'function' => [
                    'name' => $call['name'],
                    'arguments' => (string)json_encode($call['arguments'], JSON_UNESCAPED_UNICODE),
                ],
            ], $once['tool_calls']),
        ];
        foreach ($once['tool_calls'] as $call) {
            $totalCalls++;
            $toolName = (string)$call['name'];
            $toolArgs = $call['arguments'];
            if ($totalCalls > 12) {
                $result = ['ok' => false, 'error' => 'Превышен бюджет инструментов в этом запросе. Завершите ответ текстом.'];
            } else {
                try {
                    $result = ai_chat_execute_tool($toolName, is_array($toolArgs) ? $toolArgs : [], $identity);
                } catch (Throwable $e) {
                    $result = ['ok' => false, 'error' => $e->getMessage()];
                }
            }
            $encoded = json_encode($result, JSON_UNESCAPED_UNICODE);
            $wire[] = [
                'role' => 'tool',
                'tool_call_id' => (string)($call['id'] ?? ''),
                'content' => ai_chat_truncate((string)$encoded, 12000),
            ];
            if (($result['ok'] ?? false) === true && in_array($toolName, ['create_change_request', 'editor_link', 'entity_context'], true) && is_string($result['url'] ?? null)) {
                $actions[] = [
                    'tool' => $toolName,
                    'label' => $toolName === 'create_change_request'
                        ? 'Change request ' . (string)($result['request_id'] ?? '') . ' created'
                        : 'Open in editor',
                    'url' => $result['url'],
                ];
            }
        }
    }
    if ($reply === null) {
        $reply = 'Не удалось завершить работу с инструментами в отведённом числе шагов. Попробуйте уточнить запрос.';
    }
    return ['ok' => true, 'reply' => $reply, 'actions' => $actions, 'model' => $config['model']];
}

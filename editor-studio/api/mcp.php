<?php
// Universal Model Context Protocol (MCP) Server over HTTP (JSON-RPC 2.0).
// Endpoint: api/mcp.php (also routed at /mcp)
//
// Supports MCP protocol 2024-11-05 / 2025-03-26 / 2025-06-18:
//   - initialize, ping
//   - tools/list, tools/call (28 typed MRPG tools with MCP annotations, global search, composite context, semantic map analysis & PNG screenshots, symbolic refs, and Change Request lifecycle)
//   - resources/list, resources/templates/list, resources/read (dynamic schemas + cookbook + manifest + OpenAPI + llms.txt + entity context)
//   - prompts/list, prompts/get (tailored model-agnostic MRPG workflow prompts)
//
// Auth: Authorization: Bearer esai_<token> (or X-AI-Token) or Editor Studio session cookie.
// Unauthenticated `initialize`, `ping`, `tools/list`, and `prompts/list` return capability metadata only
// (no game data, no secrets); all data/write calls require authentication + token scopes.

declare(strict_types=1);

require_once __DIR__ . '/ai-lib.php';
require_once __DIR__ . '/db-history-lib.php';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const MCP_SUPPORTED_VERSIONS = ['2024-11-05', '2025-03-26', '2025-06-18'];
const MCP_SERVER_NAME = 'mrpg-editor-studio-mcp';
const MCP_SERVER_VERSION = '2.3.0';

function mcp_respond_rpc(mixed $id, mixed $result = null, ?array $error = null, int $status = 200): never
{
    $payload = ['jsonrpc' => '2.0', 'id' => $id];
    if ($error !== null) {
        $payload['error'] = $error;
    } else {
        $payload['result'] = $result ?? new stdClass();
    }
    respond($payload, $status);
}

/**
 * Lightweight runtime diagnostic. This endpoint confirms that the MCP entrypoint
 * and its required PHP modules are available without opening a game DB connection
 * or exposing credentials, filesystem paths, or database content.
 */
function mcp_runtime_status(): array
{
    $requiredExtensions = ['mysqli', 'pdo_sqlite', 'json'];
    $missingExtensions = [];
    foreach ($requiredExtensions as $extension) {
        if (!extension_loaded($extension)) {
            $missingExtensions[] = $extension;
        }
    }

    return [
        'ok' => $missingExtensions === [],
        'service' => MCP_SERVER_NAME,
        'version' => MCP_SERVER_VERSION,
        'protocol_version' => MCP_PROTOCOL_VERSION,
        'transport' => 'http_json_rpc_2_0',
        'required_extensions' => $requiredExtensions,
        'missing_extensions' => $missingExtensions,
        'checks' => [
            'entrypoint_loaded' => true,
            'php_runtime' => PHP_VERSION,
            'game_database_checked' => false,
            'authentication_checked' => false,
        ],
    ];
}

function mcp_tool_catalog(): array
{
    $ro = [
        'readOnlyHint' => true,
        'destructiveHint' => false,
        'idempotentHint' => true,
        'openWorldHint' => false,
    ];
    $writeSafe = [
        'readOnlyHint' => false,
        'destructiveHint' => false,
        'idempotentHint' => false,
        'openWorldHint' => false,
    ];

    $tuning = [];
    foreach ([
        'tuning_read'=>['Настройка баланса: action=help (правила и ключи), read (текущие значения) или propose (заявка через changes+message; только разрешённые ключи, значения в единицах хранения)', ['action'=>'string','changes'=>'object','message'=>'string']],
        'tuning_report'=>['Отчёт модели боя: без аргументов — агрегаты по осям level/gear/context/build и 10 худших ячеек; с context и/или level — ячейки среза для точечной диагностики; stale=true значит нужен пересчёт в UI', ['context'=>'string','level'=>'integer']],
        'tuning_content'=>['Точечная проверка записи item/mob/quest/craft: цена vs ECU, доля дропа, золото/угроза или доход квеста в час; передайте id и/или draft', ['type'=>'string','id'=>'integer','draft'=>'object']],
        'tuning_solve'=>['Подбор коэффициентов без записи: mode=solve (кандидаты с оценкой, худшими ячейками и причинами отказа) или mode=simulate с changes для проверки гипотезы; ответ содержит before/after с worst-ячейками среза; необязательные context/level', ['mode'=>'string','changes'=>'object','context'=>'string','level'=>'integer']],
    ] as $name=>[$description,$fields]) {
        $tuning[] = ['name'=>$name,'description'=>$description,'annotations'=>$name==='tuning_read'?$writeSafe:$ro,
            'inputSchema'=>['type'=>'object','properties'=>(object)array_map(fn($type)=>['type'=>$type],$fields),'additionalProperties'=>false]];
    }
    return [
        ...(getenv('MRPG_TUNING_MCP') === '0' ? [] : $tuning),
        [
            'name' => 'bootstrap_editor',
            'description' => 'Initialize an AI authoring session once. Returns authenticated scopes, exact readable and writable resources, feature capabilities, permission-filtered task profiles, the shared content quality framework (purpose, dependencies, quests, scenarios, map placement and text) and the evidence-first balance framework. Does not scan content or load all schemas; fetch only target schemas and related context needed for the current task.',
            'annotations' => $ro + ['title' => 'Initialize AI Authoring Session'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'include_schemas' => ['type' => 'boolean', 'default' => false, 'description' => 'Load all granted schemas only when explicitly required; keep false for fast initialization.'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_manifest',
            'description' => 'Inspect Editor Studio AI API capabilities, role, scopes, granted pages, limits, and resource directory.',
            'annotations' => $ro + ['title' => 'Get AI Capabilities Manifest'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'include_schemas' => ['type' => 'boolean', 'default' => false],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_schema',
            'description' => 'Get full field schema, enums, DSL syntax, foreign-key references, and valid examples for one resource or all allowed resources.',
            'annotations' => $ro + ['title' => 'Get Resource Schema'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'resource' => ['type' => 'string', 'description' => 'Resource key (items, worlds, scenarios, quests, bots_npc, etc.)'],
                    'include_examples' => ['type' => 'boolean', 'default' => true],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'search_editor',
            'description' => 'Cross-resource search across all allowed DB tables, scenarios, and lookups in a single call. Great first step to locate IDs, items, quests, NPCs, worlds, or scenarios without issuing multiple list_records calls.',
            'annotations' => $ro + ['title' => 'Search Across Editor Resources'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['query'],
                'properties' => [
                    'query' => ['type' => 'string', 'minLength' => 1, 'description' => 'Keyword, name fragment, or numeric ID'],
                    'resources' => ['anyOf' => [['type' => 'string'], ['type' => 'array', 'items' => ['type' => 'string']]], 'description' => 'Optional subset of resources to search (e.g. ["items","quests","scenarios"])'],
                    'limit_per_resource' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 20, 'default' => 5],
                    'max_matches' => ['type' => 'integer', 'minimum' => 5, 'maximum' => 100, 'default' => 40],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_context',
            'description' => 'One-shot composite context snapshot for a world (all NPCs, mobs, quest steps, shops, teleports, nodes, crafts, dungeons & map status), quest (ordered steps, givers, boards, chain), item (crafts, mob drops, harvest nodes, shops), bot (all spawns), or scenario.',
            'annotations' => $ro + ['title' => 'Get Composite Entity Context'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource', 'id'],
                'properties' => [
                    'resource' => ['type' => 'string', 'description' => 'Primary resource (worlds, quests, items, bots_info, scenarios, or any readable DB resource)'],
                    'id' => ['anyOf' => [['type' => 'integer'], ['type' => 'string']], 'description' => 'Record ID or scenario filename'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'list_records',
            'description' => 'Search, filter, sort, and paginate existing DB records, scenario files, lookups, or maps. Filter supports exact values, arrays (IN), null, and comparison objects like {"Level":{"gte":5,"lte":15},"Name":{"contains":"Iron"},"NextQuestID":{"not_null":true}}.',
            'annotations' => $ro + ['title' => 'List & Filter Records'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource'],
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'search' => ['type' => 'string'],
                    'filter' => ['type' => 'object', 'description' => 'Column filters: exact, array (IN), null, or operator map {eq,ne,gt,gte,lt,lte,contains,prefix,in,is_null,not_null}.'],
                    'sort' => ['type' => 'string', 'description' => 'Optional sort specification, e.g. "ID:desc", "-Level,Name:asc".'],
                    'fields' => ['anyOf' => [['type' => 'string'], ['type' => 'array', 'items' => ['type' => 'string']]]],
                    'limit' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 500, 'default' => 50],
                    'offset' => ['type' => 'integer', 'minimum' => 0, 'default' => 0],
                    'max_bytes' => ['type' => 'integer', 'minimum' => 4096, 'maximum' => 2097152],
                    'decode' => ['type' => 'boolean', 'default' => true],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_record',
            'description' => 'Read a single DB record by ID, a batch of up to 50 DB records by ids=[...], a scenario JSON by filename (with sha256 baseHash), or inspect a DDNet .map binary (with visual layers, recognized structures/buildings/houses/castles, zones, and point context).',
            'annotations' => $ro + ['title' => 'Get Record(s) / Scenario / Map'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource'],
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'id' => ['anyOf' => [['type' => 'integer'], ['type' => 'string']]],
                    'ids' => ['type' => 'array', 'items' => ['anyOf' => [['type' => 'integer'], ['type' => 'string']]], 'minItems' => 1, 'maxItems' => 50, 'description' => 'Batch-read up to 50 DB record IDs in one call.'],
                    'filename' => ['type' => 'string'],
                    'path' => ['type' => 'string', 'description' => 'For resource=maps: relative .map path when world id is not specified.'],
                    'fields' => ['anyOf' => [['type' => 'string'], ['type' => 'array', 'items' => ['type' => 'string']]]],
                    'summary_only' => ['type' => 'boolean', 'default' => false],
                    'include_references' => ['type' => 'boolean', 'default' => true],
                    'include_entities' => ['type' => 'boolean', 'default' => false],
                    'include_minimap' => ['type' => 'boolean', 'default' => false],
                    'x' => ['type' => 'integer'],
                    'y' => ['type' => 'integer'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_references',
            'description' => 'Inspect inbound/outbound foreign-key & JSON/scenario references for a record, lookup table entries (?source=...), or full schema graph.',
            'annotations' => $ro + ['title' => 'Inspect References & Lookups'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'id' => ['anyOf' => [['type' => 'integer'], ['type' => 'string']]],
                    'source' => ['type' => 'string'],
                    'search' => ['type' => 'string'],
                    'limit' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 500],
                    'offset' => ['type' => 'integer', 'minimum' => 0],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'validate_operations',
            'description' => 'Validate create/update/copy/delete/patch_json operations against DB schema, MRPG server compatibility, symbolic refs ("ref":"alias" / "$alias"), references, and dangerous action rules without writing anything. Returns self-healing did_you_mean hints on errors.',
            'annotations' => $ro + ['title' => 'Validate Operations (Dry-Run)'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['operations'],
                'properties' => [
                    'operations' => ['type' => 'array', 'minItems' => 1],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'preview_operations',
            'description' => 'Dry-run analysis returning exact field diffs, path-level json_diff, resolved_refs, dependency graph, warnings, dangerous_actions and preview_hash without mutating storage. Set compact=true for a resource-level summary.',
            'annotations' => $ro + ['title' => 'Preview Operations Diff'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['operations'],
                'properties' => [
                    'operations' => ['type' => 'array', 'minItems' => 1],
                    'compact' => ['type' => 'boolean'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'propose_changes',
            'description' => 'Submit or revise a Change Request in Editor Studio SQLite queue for administrator approval. Supports symbolic "ref"/"$alias" cross-links across ops in one atomic batch. Requires confirm_dangerous=true when deleting, clearing JSON, bulk >10 ops, or editing high-impact resources.',
            'annotations' => $writeSafe + ['title' => 'Submit / Revise Change Request'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['operations'],
                'properties' => [
                    'message' => ['type' => 'string', 'minLength' => 5],
                    'nickname' => ['type' => 'string'],
                    'operations' => ['type' => 'array', 'minItems' => 1],
                    'preview_hash' => ['type' => 'string', 'pattern' => '^[a-f0-9]{64}$', 'description' => 'Pass the hash from preview_operations to reject stale previews.'],
                    'confirm_dangerous' => ['type' => 'boolean', 'default' => false],
                    'idempotency_key' => ['type' => 'string'],
                    'request_id' => ['type' => 'string'],
                    'version' => ['type' => 'integer', 'minimum' => 1],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'manage_change_request',
            'description' => 'Inspect status, admin review feedback, and discussion messages of Change Requests, reply to an administrator in a request thread, or withdraw an outdated pending request (freeing max_pending quota).',
            'annotations' => $writeSafe + ['title' => 'Inspect / Reply / Withdraw Change Request'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['action'],
                'properties' => [
                    'action' => ['type' => 'string', 'enum' => ['list', 'get', 'reply', 'withdraw'], 'description' => 'list = own requests; get = full CR details + admin messages; reply = post message to admin; withdraw = cancel own pending CR'],
                    'request_id' => ['type' => 'string', 'description' => 'Required for get, reply, withdraw'],
                    'body' => ['type' => 'string', 'description' => 'Message text (required for action=reply)'],
                    'resource' => ['type' => 'string', 'description' => 'Optional resource filter for action=list'],
                    'status' => ['type' => 'string', 'enum' => ['pending', 'approved', 'rejected', 'withdrawn'], 'description' => 'Optional status filter for action=list'],
                    'limit' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 100, 'default' => 20],
                    'offset' => ['type' => 'integer', 'minimum' => 0, 'default' => 0],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'copy_record',
            'description' => 'Safely duplicate an existing DB record or scenario JSON file with optional field overrides or JSON merge patch; previews or submits a Change Request.',
            'annotations' => $writeSafe + ['title' => 'Duplicate Record or Scenario'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource'],
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'source_id' => ['type' => 'integer', 'minimum' => 0],
                    'source_filename' => ['type' => 'string'],
                    'filename' => ['type' => 'string'],
                    'data' => ['type' => 'object'],
                    'patch_json' => ['type' => 'object'],
                    'propose' => ['type' => 'boolean', 'default' => false],
                    'message' => ['type' => 'string'],
                    'idempotency_key' => ['type' => 'string'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'patch_json_record',
            'description' => 'Safely merge-patch (RFC 7396) a JSON column (items.Data, scenario JSON, quest_bots.ScenarioData, etc.) without wiping untouched sibling keys.',
            'annotations' => $writeSafe + ['title' => 'Safe JSON Merge Patch'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource', 'patch_json'],
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'id' => ['anyOf' => [['type' => 'integer'], ['type' => 'string']]],
                    'filename' => ['type' => 'string'],
                    'patch_json' => ['type' => 'object'],
                    'data' => ['type' => 'object'],
                    'baseHash' => ['type' => 'string'],
                    'expected_before' => ['type' => 'object'],
                    'propose' => ['type' => 'boolean', 'default' => false],
                    'confirm_dangerous' => ['type' => 'boolean', 'default' => false],
                    'message' => ['type' => 'string'],
                    'idempotency_key' => ['type' => 'string'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'analyze_scenario',
            'description' => 'Deep analysis of scenario JSON files: per-step component inventory (known/legacy/unknown), outbound references resolved against the game DB (missing items/quests/bots/worlds are flagged), inbound links, which other scenarios reuse the same components, and design_hints (gameplay mistakes the validator does not catch). With source=dungeons|items|quest_bots analyzes a scenario stored in the DB. Omit id for a corpus-wide overview (component histogram + missing dependencies across all scenarios).',
            'annotations' => $ro + ['title' => 'Analyze Scenario(s)'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'id' => ['type' => 'string', 'description' => 'Scenario filename to analyze, or the record ID when source is set. Omit for corpus-wide analysis.'],
                    'source' => ['type' => 'string', 'enum' => ['dungeons', 'items', 'quest_bots'], 'description' => 'Analyze a scenario stored in the game DB (dungeons.Scenario, items.ScenarioData, quest_bots.ScenarioData) of record id: which blocks the server runs, validation, missing references and design_hints.'],
                    'search' => ['type' => 'string', 'description' => 'Corpus mode only: filter scenario files by filename/component/event substring.'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_scenario_guide',
            'description' => 'Scenario authoring guide: runtime contracts plus player-experience archetypes, diversity dimensions, design patterns, exact component catalogue, host/event semantics, pitfalls and annotated examples. Read experience_design and patterns before designing; use components/pitfalls for implementation safety.',
            'annotations' => $ro + ['title' => 'Scenario Authoring Guide'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'section' => ['type' => 'string', 'enum' => ai_scenario_guide_sections(), 'description' => 'One section; omit for the whole guide.'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'find_similar',
            'description' => 'Find existing records similar to a proposed name (Dice bigram similarity on normalized text) to avoid duplicates before creating an item/quest/NPC/world. Returns scored candidates (id, label, score/score_percent).',
            'annotations' => $ro + ['title' => 'Find Similar Records'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource', 'name'],
                'properties' => [
                    'resource' => ['type' => 'string', 'description' => 'DB resource key (items, quests, bots_npc, ...) or lookup (skills, attributes, worlds, ...)'],
                    'name' => ['type' => 'string', 'description' => 'Proposed label to compare against existing records'],
                    'limit' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 25, 'default' => 5],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'apply_patch',
            'description' => 'Read-only server-side verify of patch_json against the live record/file: merges RFC 7396 patch, returns before/after/diff and the exact errors action=propose would emit. Writes nothing; does not consume cooldown or confirm_dangerous. Call this before propose_changes.',
            'annotations' => $ro + ['title' => 'Verify JSON Patch (Read-Only)'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['resource', 'patch_json'],
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'id' => ['anyOf' => [['type' => 'integer'], ['type' => 'string']]],
                    'filename' => ['type' => 'string'],
                    'patch_json' => ['type' => 'object'],
                    'data' => ['type' => 'object'],
                    'baseHash' => ['type' => 'string'],
                    'expected_before' => ['type' => 'object'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_history',
            'description' => 'Read the recent action audit log and Change Requests visible to the current AI token or session.',
            'annotations' => $ro + ['title' => 'Get Audit & Request History'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'resource' => ['type' => 'string'],
                    'limit' => ['type' => 'integer', 'minimum' => 1, 'maximum' => 200, 'default' => 20],
                    'offset' => ['type' => 'integer', 'minimum' => 0, 'default' => 0],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'placement_check',
            'description' => 'Check one MRPG placement with explicit px/tile units, server collision flags, mob spawn mode/candidates, or warehouse/quest-board zone coverage. Returns structured issues and coordinate units.',
            'annotations' => $ro + ['title' => 'Check Server-Aware Placement'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['kind'],
                'properties' => [
                    'kind' => ['type' => 'string', 'enum' => ['npc', 'quest_bot', 'mob', 'warehouse', 'quest_board', 'point']],
                    'world_id' => ['type' => 'integer', 'minimum' => 0],
                    'path' => ['type' => 'string', 'description' => 'Relative .map path when world_id is omitted.'],
                    'px' => ['type' => 'array', 'items' => ['type' => 'integer'], 'minItems' => 2, 'maxItems' => 2],
                    'tile' => ['type' => 'array', 'items' => ['type' => 'integer'], 'minItems' => 2, 'maxItems' => 2],
                    'x' => ['type' => 'integer', 'description' => 'Legacy pixel X; x/y cannot be mixed with px/tile.'],
                    'y' => ['type' => 'integer'],
                    'tile_x' => ['type' => 'integer'],
                    'tile_y' => ['type' => 'integer'],
                    'radius' => ['type' => 'integer', 'minimum' => 0, 'description' => 'Mob spawn radius in pixels.'],
                    'id' => ['type' => 'integer'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'check_points',
            'description' => 'Audit up to 200 placement points in one call. Each point accepts kind, world_id/path and exactly one coordinate format (px, tile, x/y, or tile_x/tile_y).',
            'annotations' => $ro + ['title' => 'Batch Placement Audit'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['points'],
                'properties' => [
                    'points' => ['type' => 'array', 'minItems' => 1, 'maxItems' => 200, 'items' => ['type' => 'object']],
                    'world_id' => ['type' => 'integer', 'minimum' => 0],
                    'path' => ['type' => 'string'],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'audit_world_positions',
            'description' => 'Audit NPCs, quest bots, mobs, warehouses, quest boards, aethers, world swaps and dungeon doors for one world using one map parse. Returns per-object verdicts and a flattened issue list.',
            'annotations' => $ro + ['title' => 'Audit World Positions'],
            'inputSchema' => [
                'type' => 'object',
                'required' => ['world_id'],
                'properties' => ['world_id' => ['type' => 'integer', 'minimum' => 0]],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'analyze_map',
            'description' => 'Deep semantic & structural analysis of a DDNet/MRPG .map file: reads visual tile/quad layers, tilesets, terrain elevation profile, recognizes buildings and structures (castles/guild halls, houses, shops/services, dungeons/ruins, caves, general buildings) with bounding boxes & floor counts, named zones (#zone/#action_zone/#text), correlated DB world objects, rich point_check (roof/floor enclosure, visual layers, inside_structure, nearest_standable_point), and a semantic ASCII minimap.',
            'annotations' => $ro + ['title' => 'Analyze Map Structure & Terrain'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'world_id' => ['type' => 'integer', 'minimum' => 0, 'description' => 'World ID from tw_worlds (alternative to path).'],
                    'path' => ['type' => 'string', 'description' => 'Relative .map path (e.g. "main.map", "worlds/Forest.map") when world_id is omitted.'],
                    'target' => ['type' => 'string', 'description' => 'Optional region focus: overview, spawn, guild_house:<id>, house:<id>, zone:<num|name>, structure:<id>, warehouse:<id>, aether:<id>.'],
                    'structure_kind' => ['type' => 'string', 'enum' => ['castle_or_guild_hall', 'house', 'shop_or_service', 'dungeon_or_ruins', 'cave_or_underground', 'building'], 'description' => 'Optional filter for structures.items by semantic kind.'],
                    'x' => ['type' => 'integer', 'description' => 'World pixel X coordinate for rich point_check or region center.'],
                    'y' => ['type' => 'integer', 'description' => 'World pixel Y coordinate for rich point_check or region center.'],
                    'radius' => ['type' => 'integer', 'minimum' => 128, 'maximum' => 6400, 'description' => 'Pixel radius around (x, y) for focused region analysis.'],
                    'radius_tiles' => ['type' => 'integer', 'minimum' => 4, 'maximum' => 200, 'description' => 'Tile radius around (x, y) for focused region analysis.'],
                    'x0' => ['type' => 'integer'],
                    'y0' => ['type' => 'integer'],
                    'x1' => ['type' => 'integer'],
                    'y1' => ['type' => 'integer'],
                    'tx0' => ['type' => 'integer'],
                    'ty0' => ['type' => 'integer'],
                    'tx1' => ['type' => 'integer'],
                    'ty1' => ['type' => 'integer'],
                    'include_entities' => ['type' => 'boolean', 'default' => false],
                    'include_minimap' => ['type' => 'boolean', 'default' => true],
                    'compact' => ['type' => 'boolean', 'default' => false],
                ],
                'additionalProperties' => false,
            ],
        ],
        [
            'name' => 'get_map_screenshot',
            'description' => 'Render a real PNG screenshot of a DDNet/MRPG map or zoomed region/building (returning native MCP image content + exact pixel-to-world coordinate mapping and visible structures). Supports hybrid (real visual tilesets + structure/house/castle outlines & labels), visual (clean in-game look), and schematic (collision/interior/terrain blueprint) modes.',
            'annotations' => $ro + ['title' => 'Render PNG Map Screenshot'],
            'inputSchema' => [
                'type' => 'object',
                'properties' => [
                    'world_id' => ['type' => 'integer', 'minimum' => 0, 'description' => 'World ID from tw_worlds (alternative to path).'],
                    'path' => ['type' => 'string', 'description' => 'Relative .map path when world_id is omitted.'],
                    'mode' => ['type' => 'string', 'enum' => ['hybrid', 'visual', 'schematic'], 'default' => 'hybrid'],
                    'target' => ['type' => 'string', 'default' => 'overview', 'description' => 'Viewport target: overview, spawn, guild_house:<id>, house:<id>, zone:<num|name>, structure:<id>, warehouse:<id>, aether:<id>, or partial building name.'],
                    'x' => ['type' => 'integer', 'description' => 'Center world pixel X (draws crosshair & crops around point).'],
                    'y' => ['type' => 'integer', 'description' => 'Center world pixel Y (draws crosshair & crops around point).'],
                    'radius' => ['type' => 'integer', 'minimum' => 128, 'maximum' => 6400],
                    'radius_tiles' => ['type' => 'integer', 'minimum' => 4, 'maximum' => 200],
                    'x0' => ['type' => 'integer'],
                    'y0' => ['type' => 'integer'],
                    'x1' => ['type' => 'integer'],
                    'y1' => ['type' => 'integer'],
                    'tx0' => ['type' => 'integer'],
                    'ty0' => ['type' => 'integer'],
                    'tx1' => ['type' => 'integer'],
                    'ty1' => ['type' => 'integer'],
                    'highlight_x' => ['type' => 'integer', 'description' => 'Optional world pixel X to mark with a red crosshair.'],
                    'highlight_y' => ['type' => 'integer', 'description' => 'Optional world pixel Y to mark with a red crosshair.'],
                    'width' => ['type' => 'integer', 'minimum' => 256, 'maximum' => 1600, 'default' => 1024],
                    'height' => ['type' => 'integer', 'minimum' => 256, 'maximum' => 1200, 'default' => 768],
                    'pad_tiles' => ['type' => 'integer', 'minimum' => 0, 'maximum' => 40, 'default' => 6],
                    'show_grid' => ['type' => 'boolean', 'default' => true],
                    'show_structures' => ['type' => 'boolean'],
                    'show_labels' => ['type' => 'boolean'],
                    'show_objects' => ['type' => 'boolean'],
                    'show_collision' => ['type' => 'boolean'],
                ],
                'additionalProperties' => false,
            ],
        ],
    ];
}

function mcp_prompts_catalog(): array
{
    return [
        [
            'name' => 'create_mrpg_item',
            'description' => 'Create a server-compatible MRPG item and optional craft/shop recipe safely in one atomic batch.',
            'arguments' => [
                ['name' => 'concept', 'description' => 'Item idea, stats, and rarity/purpose', 'required' => true],
            ],
        ],
        [
            'name' => 'create_mrpg_quest_scene',
            'description' => 'Design a quest + NPC/bot steps + scenario JSON linked via symbolic ref/$alias with verified map coordinates.',
            'arguments' => [
                ['name' => 'world_id', 'description' => 'Target world ID', 'required' => true],
                ['name' => 'goal', 'description' => 'Quest objective and rewards', 'required' => true],
            ],
        ],
        [
            'name' => 'create_mrpg_content',
            'description' => 'Create content in a specific MRPG Editor Studio resource using live schema, existing conventions, duplicate checks and an atomic dependency-aware batch.',
            'arguments' => [
                ['name' => 'resource', 'description' => 'Target resource key from bootstrap session.available_resources', 'required' => true],
                ['name' => 'goal', 'description' => 'Desired content, purpose and acceptance criteria', 'required' => true],
                ['name' => 'constraints', 'description' => 'Optional progression, rarity, economy, world or dependency constraints', 'required' => false],
            ],
        ],
        [
            'name' => 'edit_mrpg_content',
            'description' => 'Safely improve an existing MRPG record or scenario while preserving unrelated fields and guarding against stale writes.',
            'arguments' => [
                ['name' => 'resource', 'description' => 'Target resource key', 'required' => true],
                ['name' => 'id', 'description' => 'Record ID or scenario filename', 'required' => true],
                ['name' => 'changes', 'description' => 'Requested changes and fields that must remain unchanged', 'required' => true],
            ],
        ],
        [
            'name' => 'balance_mrpg_content',
            'description' => 'Run an evidence-first MRPG balance analysis: verify current server mechanics, compare like-for-like progression cohorts, trace acquisition/crafting/trade/reward dependencies, normalize effective time and value, model combat when relevant, propagate downstream effects, assess sensitivity and report confidence. Never invent formulas or claim an unrun simulation.',
            'arguments' => [
                ['name' => 'resource', 'description' => 'Resource to balance (items, bots_mobs, quests, crafts, warehouses, etc.)', 'required' => true],
                ['name' => 'target', 'description' => 'Record ID, name or set of records to compare', 'required' => true],
                ['name' => 'goal', 'description' => 'Desired balance direction, tier, role, progression or economy constraints', 'required' => true],
            ],
        ],
        [
            'name' => 'design_mrpg_scenario',
            'description' => 'Design a distinctive, replayable MRPG player experience for a scenario file, dungeon, item or quest-bot step. Select a fitting archetype and mechanics from the live guide, compare examples to avoid repetitive flows, then build and analyze a runtime-safe step graph.',
            'arguments' => [
                ['name' => 'goal', 'description' => 'What the scenario should do (story, fight, puzzle, phases)', 'required' => true],
                ['name' => 'host', 'description' => 'Where it runs: file name, dungeons:<id>, items:<id> or quest_bots:<id> (optional)', 'required' => false],
                ['name' => 'world_id', 'description' => 'World where it plays (optional)', 'required' => false],
            ],
        ],
        [
            'name' => 'safe_json_patch_edit',
            'description' => 'Inspect an existing object or scenario and apply a minimal verified patch_json without losing unrelated fields.',
            'arguments' => [
                ['name' => 'resource', 'description' => 'Target resource name', 'required' => true],
                ['name' => 'id', 'description' => 'Target record ID or scenario filename', 'required' => true],
            ],
        ],
        [
            'name' => 'inspect_map_and_place_object',
            'description' => 'Visually and structurally analyze a world map (buildings, castles, houses, terrain) with screenshots and point checks before placing NPCs, portals, or quest steps.',
            'arguments' => [
                ['name' => 'world_id', 'description' => 'Target world ID', 'required' => true],
                ['name' => 'goal', 'description' => 'What to inspect or where to place an object', 'required' => true],
            ],
        ],
        [
            'name' => 'review_and_revise_request',
            'description' => 'Check status and administrator feedback on pending Change Requests, revise with updated operations or withdraw stale drafts, and reply in the review thread.',
            'arguments' => [
                ['name' => 'request_id', 'description' => 'Optional Change Request ID (omit to list all pending requests first)', 'required' => false],
            ],
        ],
    ];
}

function mcp_prompt_message(string $name, array $args): string
{
    $argTxt = json_encode($args, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    return match ($name) {
        'create_mrpg_item' => "MRPG Item Authoring Workflow (concept: {$argTxt}):\n"
            . "1. Read `mrpg://cookbook`, `bootstrap.content_quality_framework`, and call `get_schema(resource='items')` + `get_references(source='attributes')`.\n"
            . "2. Call `find_similar(resource='items', name=...)` and `search_editor(query=...)`; compare purpose, effects and use cases to avoid functional duplicates, not only duplicate names.\n"
            . "3. Ensure `Group`/`Type` are valid live enum pairs. Define the item's gameplay role, progression tier, valid acquisition path and intended consumer/use; verify referenced attributes and effect semantics against the current server source. For numeric stats, attributes, price, chance, quantity or effects, also read bootstrap.balance_framework and run relevant balance_mrpg_content checks before choosing values.\n"
            . "4. To also create a craft recipe or shop entry in the same Change Request, set `\"ref\": \"new_item\"` on the item `create` op and reference `\"\$new_item\"` in `crafts.ItemID` or `\"[\$new_item/1(100)]\"` in `warehouses.Trades`.\n"
            . "5. Run `validate_operations` -> `preview_operations` -> `propose_changes` with a concise Russian/English summary.",
        'create_mrpg_quest_scene' => "MRPG Quest & Scenario Authoring Workflow ({$argTxt}):\n"
            . "1. Read `bootstrap.content_quality_framework`; call `get_context(resource='worlds', id=world_id)` to inspect existing NPCs, mobs, quests, shops, paths and world ownership.\n"
            . "2. Call `find_similar(resource='quests', name=...)`; inspect similar quest chains by objectives/rewards, not name only. Check how the quest is acquired (NPC GiveQuestID, board, prerequisite/NextQuest or intentional scenario route) and ensure the chain is reachable.\n"
            . "3. Call `analyze_scenario()` and read the live scenario guide `event_blocks`; quest-bot scenario hosts use the supported on_recieve_objectives / on_complete_objectives / on_end blocks, each as an independent run.\n"
            . "4. Call `analyze_map(world_id=...)` and a focused `get_map_screenshot`; verify every NPC, quest-bot, mob and move_to position with placement_check/check_points. Use the actual resource coordinate fields (`PosX`/`PosY` versus `PositionX`/`PositionY`) and nearest standable points.\n"
            . "5. Check continuous quest step numbering, valid task types/targets, item existence and a reachable source before the step requiring it. Verify required-item pickup/show/consumption behavior against current server code; do not infer it from labels. For task-driven NPC dialog, include the required actionable `action:true` line and inspect same-step NPC ordering so another NPC cannot complete/skip the task or reward first.\n"
            . "6. Compare objective counts, item/NPC/location names and rewards against dialogue and completion text; verify all quest references and hand-in/reward routes. Do not invent text placeholders or markup tokens.\n"
            . "7. Build ONE atomic operations batch using symbolic refs/aliases for linked records; do not guess IDs. If quest rewards, required-item costs, mob power, drops or repeatable progression change, run balance_mrpg_content for those values and their affected dependencies.\n"
            . "8. Run relevant analyzers, then `validate_operations` -> `preview_operations` -> `propose_changes`; resolve errors and review warnings before proposing.",
        'create_mrpg_content' => "MRPG Content Creation Workflow: " . $argTxt . "\n"
            . "1. If this connection/token has not been initialized yet, call bootstrap_editor once; use session.available_resources and session.scopes to confirm access.\n"
            . "2. Read bootstrap.content_quality_framework; call get_schema(resource=...), search_editor and find_similar. Inspect the closest working example, get_context and get_references when relationships or world placement matter.\n"
            . "3. Define player-facing purpose and progression role; trace relevant source -> record -> consumer/unlock links and confirm every reference is reachable. For quests, scenarios, maps and text, run matching quality checks from content_quality_framework. For linked records, use one atomic batch with ref/aliases; do not guess IDs.\n"
            . "4. Verify runtime field semantics, display limits and supported text tokens against current source where relevant. If numeric gameplay/economy values or player outcomes change, also read bootstrap.balance_framework and run relevant checks; narrative-only changes do not need a full balance pass.\n"
            . "5. Run relevant analyzers; resolve analyzer errors and review every design_hint/warning. Run validate_operations and preview_operations; inspect exact diff, resolved references and dangerous_actions.\n"
            . "6. Submit with propose_changes only when permitted and the user requested changes; describe scope, dependencies, checks performed and assumptions.",
        'edit_mrpg_content' => "MRPG Safe Content Editing Workflow: " . $argTxt . "\n"
            . "1. Read bootstrap.content_quality_framework, the current record with get_record(include_references=true), target schema and inbound/outbound references; for scenarios also run analyze_scenario.\n"
            . "2. Draft the smallest RFC 7396 patch_json that implements the request; preserve unrelated fields, unknown metadata and existing references. Recheck only content-quality domains affected by this edit (reachability, quest/scenario flow, position, runtime text). If numeric gameplay/economy fields change, also run relevant balance_framework checks before finalizing.\n"
            . "3. Keep the scenario sha256 as baseHash; use expected_before for important DB fields where useful.\n"
            . "4. Verify with apply_patch, then validate_operations and preview_operations; inspect the exact diff and dependent records.\n"
            . "5. On a conflict, re-read and rebuild instead of retrying stale data. Submit via propose_changes only with the right scope.",
        'balance_mrpg_content' => "MRPG Full-Journey Evidence-First Balance Workflow: " . $argTxt . "\n"
            . "1. Initialize once; read bootstrap.balance_framework and task_profiles.balance. Use only ACL-visible resources and fetch schemas on demand. Treat this as a player-experience and progression task, not just a numeric tuning task.\n"
            . "2. Define the player journey scope: onboarding through endgame (or the explicitly affected slice), progression bands, milestone goals, roles/builds, solo/party sizes, expected session style, excluded systems and owner-approved constraints. Derive stage boundaries from live data, never invented level bands.\n"
            . "3. Build a fresh comparable baseline from one immutable snapshot: targets, adjacent-tier cohorts, representative players/builds, acquisition routes, unlock requirements, quests, encounters, rewards and repeatable content. Record sample sizes, outliers, timestamps, schema/config revision and server commit.\n"
            . "4. Verify the actual runtime formulas and behavior in the server source/config before calculating: stat and damage formulas, scaling host, chance/roll semantics, quantity, caps, rounding, modifiers, stacking, respawn, reward ownership/distribution, quest progression and failure handling. Record file/function/line. If not verified, mark unknown and do not guess.\n"
            . "5. Trace the relevant player journey end-to-end: starter access -> first goals -> sources -> crafting/trade -> equipment/build growth -> quest/dungeon gates -> rewards -> next stage. Expand only along real links. Find broken/circular prerequisites, inaccessible mandatory items, missing sources, redundant gates, dominant farms, dead-end rewards and progression skips.\n"
            . "6. Evaluate whole-run pacing and friction: effective time between meaningful milestones, travel, waiting, competition, resource bottlenecks, consumables, fees, death/retry loss and recovery routes. Normalize to effective player minutes/hours at a named level/build/party size; include uncertainty and alternate practical routes. Do not treat theoretical drop expectation as guaranteed acquisition.\n"
            . "7. Evaluate difficulty as a multi-dimensional curve, not one power score: damage pressure, survivability, mechanic clarity, execution precision, resource/time pressure, coordination and recovery cost. Compare adjacent encounters and stages; check that mechanics are taught before punishment, telegraphs allow counterplay, roles/builds remain viable, and solo/party scaling/rewards are fair.\n"
            . "8. Evaluate reward quality and agency: whether rewards are useful when earned, whether progression choices have real trade-offs, whether professions/routes remain relevant, whether repeated content crowds out alternatives, and whether a single strategy/build dominates. Check reward distribution and repeatability as implemented.\n"
            . "9. Recalculate affected economy/combat systems and run relevant regression_invariants: source coverage, recipe integrity, tier progression, trade arbitrage, reward coverage, stat calibration, combat targets and data integrity. Propagate proposed changes through one shared state in dependency order; detect cycles/oscillation and duplicate field ownership. Only claim fixed-point convergence if an executable model ran and a separate final pass reproduced identical output.\n"
            . "10. Run sensitivity checks across defensible ranges for uncertain inputs and cohorts. Distinguish verified_runtime, live_record, observed, modeled, assumed and unknown. Report which recommendations remain valid across the range and which depend on a narrow assumption. Never invent player telemetry or call theoretical estimates observed behavior.\n"
            . "11. Recommend the smallest coherent change set. Compare conservative and ambitious alternatives when consequences are material; explain expected experience, pacing, fairness and economy impacts, plus regression risks and owner decisions required. Do not blindly increase stats, XP, drop rates or rewards to solve a difficulty/grind symptom.\n"
            . "12. Return a journey report: stage map and milestones; baseline/cohorts; source formulas; normalized time/effort and difficulty curve; bottlenecks/spikes/skips; viable and dominant routes/builds; before/after estimates; dependencies affected/unaffected; exact proposed field deltas; sensitivity/confidence; unresolved gaps; and checks actually run. Validation/preview prove API acceptance, not enjoyment or balance.\n"
            . "13. Apply only requested, evidence-supported deltas using minimal patch_json/data; run apply_patch, relevant analyzers, validate_operations and preview_operations. Do not submit unless explicitly requested and permitted; never claim an unrun simulation, playtest, telemetry result or convergence.\n",
        'design_mrpg_scenario' => "MRPG Scenario Experience Design & Runtime-Safe Authoring ({$argTxt}):\n"
            . "1. Initialize once if needed. Read bootstrap.scenario_design_framework and confirm scenario_design_quality is available. Use only ACL-visible resources and the requested host.\n"
            . "2. Resolve the real host and run scope before design: dungeon base steps; item on_got/on_lost/on_equip/on_unequip/on_use; quest-bot on_recieve_objectives/on_complete_objectives/on_end; or standalone scenario file. Each on_* block is a separate run with its own step IDs, variables, mob tags, actor tags, triggers and editor_data.groups.\n"
            . "3. Read get_scenario_guide(section='experience_design'), patterns, components, pitfalls and examples. Compare two or three closest examples by primary player verb and encounter structure; inspect their exact JSON and re-read any live DB examples with get_record. Reuse verified techniques, never copy a full sequence and merely rename it.\n"
            . "4. Write a design brief before JSON: player promise, audience/party, primary player verb, core loop, signature mechanic, meaningful agency/consequence, pacing and failure/recovery behavior. Choose one primary archetype and at most one or two supporting mechanics. Avoid the default dialogue -> three waves -> boss unless it is genuinely the requested experience.\n"
            . "5. Deliberately vary at least one meaningful dimension from the closest examples when the task allows it: player verb (investigate/explore/escort/defend/solve/capture/dodge/survive/coordinate/fight), encounter shape, pacing, player choice, actor role, world geometry or resolution. Do not add components just to look creative.\n"
            . "6. Choose only documented mechanics: use choice for a 2–4 option chat choice (not an improvised chat-code menu), rank_ending for a settled score, world_objective for the documented defend/escort/boss-HP objectives, mob_attack for telegraphed spatial threats, and actors/triggers only where they change player decisions or state. Verify every field against the live component catalogue/schema; do not invent enum values or mode strings.\n"
            . "7. Plan the full step/link graph first. Give every step a unique ID; keep all links inside the current run. Define completion_logic deliberately (all_of parallel, any_of first completion wins and may cut off siblings, sequential ordered). Draw explicit success, failure, timeout, retry and completion paths; merge branches only when their state/consequence is equivalent.\n"
            . "8. Make mechanics fair and completable: every wait/objective timeout has the intended outcome; every loop takes time and has an exit; every tag/actor is created before use in the same run. EXPRESSION SUPPORT RULE: defeat_mobs.kill_target and survival duration accept integer literals or scenario expressions and are evaluated once when the objective starts, using the current player count, variables and mob-tag context. Use formulas such as min(16, 10 + 2 * players) directly in kill_target. Other documented expression fields include mobs[].count/level/power, wait.duration and timeout. In wave mode, untagged mobs respawn until the evaluated kill_target is reached; tagged mobs do not respawn, so ensure the target does not exceed their initial tagged spawn count. For wave mode with tagged mobs, kill_target cannot exceed the initial spawned count. Variable reads have a real write; choice has an unconditional option and a timeout fallback; score is final before rank_ending; every boss phase changes player counterplay and gives area attacks a prepare window. For flexible damage, mob_attack.damage accepts a formula evaluated per hit participant with target_hp, target_max_hp, target_hp_pct, \${var} and pct(percent, base) (e.g. \"pct(25, target_max_hp)\"). Use mob_distance to route adaptive attacks before they start: measure the closest live source-mob/target pair (participants by default, or a different target_tag), then use 1–8 strictly increasing inclusive radius thresholds with one step_id per branch. The first matching threshold wins; add no_target_step_id for no live pair and out_of_range_step_id for a target beyond the final threshold. Keep the attack components in the destination steps, not in the same all_of step as the distance gate. For mob_attack rect/line/cone, default to direction='target': mob anchors face the nearest live participant and player anchors face the nearest tagged mob; use direction='angle' only for an explicitly requested fixed direction. target_range=0 means unlimited target acquisition; otherwise skip a directional area unless a live target is inside that range. target_range does not replace the cone reach or hit radius. Directional shapes automatically pin tagged mobs in place for the component's active lifetime, using movement-only freeze so incoming damage remains enabled. For circles, use freeze=true only when the user asks for an immobile attacker. Never set invulnerable unless the user explicitly asks for a shield. Keep mob_attack strikes finite (normally 1–3) with interval >= 0.5 seconds; strikes=0 is an intentional sustained loop and is forbidden unless explicitly requested. Do not combine indefinite strikes with prepare=0 by default. Use call_step_id for a reusable phase: the called step runs once, then the run continues with the caller's own successor. Leave the called step without a link, because an explicit link, timeout_step_id or goto inside it leaves the phase without returning; timeout_step_id and goto on the caller skip the call; recursive calls are refused by the server.\n"
            . "9. Keep runtime units exact: execution_time/delay are ticks (50 = 1 second); wait/timeout/duration are seconds. Use only supported expression functions and built-ins. CUTSCENE RULE: a cutscene does not block weapon shots by itself — open every cutscene with character_restrictions (movement_disabled true, fire_disabled true), keep fire_disabled true until the last shot, and clear all flags (fire_disabled false) at the end and on every exit. DODGE PHASE RULE: when a boss enters a dodge phase, disable damage on that mob for the whole phase with mob_control (tag, invulnerable \"true\"), make telegraphed mob_attack areas with prepare the only player damage (the freeze-type outline and jittering projectile fill show the exact hit zone, switching to an urgent shotgun outline before impact; players dodge outside it), and restore invulnerable \"false\" at the end and on every exit branch. Clear character_restrictions on every exit. Teleport only within the current world. End world success with scenario_complete and dungeon success with dungeon_complete; failure must not grant success rewards.\n"
            . "10. Build JSON from the graph using current IDs, map points and exact schema fields. Verify every position with analyze_map + a focused screenshot + placement_check/check_points. For DB bot/item/quest IDs, read the live records.\n"
            . "11. Run analyze_scenario on the draft. Fix every error, then resolve or justify every design_hint/warning; re-run analyze_scenario after structural changes until the final result has zero errors and no unexplained hints. If the analyzer is unavailable, state that validation is unverified—never claim zero errors.\n"
            . "12. Run validate_operations -> preview_operations; resolve all errors, inspect dangerous_actions, warnings and the exact diff. Submit only when explicitly requested and permitted.\n"
            . "13. Report the brief, selected archetype, primary verb, signature mechanic, what makes it distinct from the closest examples, flow/branches, host and actual analyzer/validation results. Separate verified runtime correctness from subjective design quality.\n",
        'safe_json_patch_edit' => "MRPG Safe JSON Patch Workflow ({$argTxt}):\n"
            . "1. Call `get_record(resource=..., id=..., include_references=true)` (keep `sha256` as `baseHash` for scenarios; note current field values for `expected_before`).\n"
            . "2. Draft a minimal RFC 7396 `patch_json` touching only the keys that must change (never send full replacement blobs unless required).\n"
            . "3. Verify server-side without writing using `apply_patch(resource=..., id|filename=..., patch_json=..., baseHash=...)` and inspect `diff` and `noop`.\n"
            . "4. Call `preview_operations` to inspect `dangerous_actions`, then `propose_changes` (or `patch_json_record` with `propose=true`).",
        'inspect_map_and_place_object' => "MRPG Visual Map Inspection & Spatial Placement Workflow ({$argTxt}):\n"
            . "1. Call `get_context(resource='worlds', id=world_id)` and `analyze_map(world_id=..., compact=true)` to list recognized buildings (castles/guild halls, houses, shops, caves), zones, and existing DB objects.\n"
            . "2. Call `get_map_screenshot(world_id=..., target='overview', mode='hybrid')` to visually see the whole world, then zoom in on a target building/region (`target='guild_house:1'` / `'house:1'` / `'spawn'` / `x,y,radius`).\n"
            . "3. Probe candidate coordinates with `analyze_map(world_id=..., x=..., y=...)` and verify `point_check.environment`, `inside_structure`, `safe_for_placement`, and `nearest_standable_point`.\n"
            . "4. Confirm final placement with `get_map_screenshot(..., highlight_x=x, highlight_y=y)` (red crosshair).\n"
            . "5. Submit object placement via `validate_operations` -> `preview_operations` -> `propose_changes`.",
        'review_and_revise_request' => "MRPG Change Request Review Loop ({$argTxt}):\n"
            . "1. Call `manage_change_request(action='list')` (or `action='get', request_id=...`) to inspect status, `version`, admin `review`, and unread `messages`.\n"
            . "2. If the admin requested adjustments on a `pending` CR, verify the updated operations with `validate_operations` + `preview_operations`, then revise in-place via `propose_changes(request_id=..., version=..., operations=...)`.\n"
            . "3. Post a concise update in the thread with `manage_change_request(action='reply', request_id=..., body=...)`.\n"
            . "4. If a pending CR is obsolete or blocking `max_pending`, cancel it with `manage_change_request(action='withdraw', request_id=...)`.",
        default => "Follow MRPG Editor Studio safety workflow ({$name}): 1) Orient via search_editor/get_context and read mrpg://cookbook; 2) Draft operations with ref/\$alias or patch_json; 3) Verify with apply_patch/validate_operations/preview_operations; 4) Submit via propose_changes. Arguments: {$argTxt}",
    };
}

function mcp_tool_result(array $payload, bool $isError = false): array
{
    return [
        'content' => [
            [
                'type' => 'text',
                'text' => (string)json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT),
            ],
        ],
        'structuredContent' => $payload,
        'isError' => $isError,
    ];
}

/**
 * MCP multimodal tool result: returns native image content block + compact JSON metadata
 * without duplicating base64 image data inside text/structuredContent.
 */
function mcp_tool_image_result(array $meta, string $pngBytes): array
{
    return [
        'content' => [
            [
                'type' => 'image',
                'data' => base64_encode($pngBytes),
                'mimeType' => 'image/png',
            ],
            [
                'type' => 'text',
                'text' => (string)json_encode($meta, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT),
            ],
        ],
        'structuredContent' => $meta,
        'isError' => false,
    ];
}

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));

if ($method === 'GET') {
    apply_security_headers();
    $status = mcp_runtime_status();
    respond(array_merge($status, [
        'ok' => true,
        'protocol' => 'mcp',
        'protocolVersion' => MCP_PROTOCOL_VERSION,
        'transport' => 'http_json_rpc_2_0',
        'serverInfo' => [
            'name' => MCP_SERVER_NAME,
            'version' => MCP_SERVER_VERSION,
        ],
        'auth' => [
            'methods' => ['bearer_token', 'guest_session'],
            'header' => 'Authorization: Bearer esai_<token>',
        ],
        'tools' => array_map(static fn(array $t): string => $t['name'], mcp_tool_catalog()),
    ]));
}

if ($method !== 'POST') {
    respond(['ok' => false, 'code' => 'method_not_allowed', 'error' => 'Используйте POST (JSON-RPC 2.0) или GET.'], 405);
}

$rawBody = editor_request_raw_body(CR_MAX_BODY_BYTES + 1);
if ($rawBody === '' || strlen($rawBody) > CR_MAX_BODY_BYTES) {
    mcp_respond_rpc(null, null, ['code' => -32600, 'message' => 'Empty or oversized JSON-RPC request body.'], 400);
}
$rpc = json_decode($rawBody, true, 128);
if (!is_array($rpc) || (($rpc['jsonrpc'] ?? '') !== '2.0') || empty($rpc['method']) || !is_string($rpc['method'])) {
    mcp_respond_rpc($rpc['id'] ?? null, null, ['code' => -32600, 'message' => 'Invalid JSON-RPC 2.0 request.'], 400);
}

$rpcId = $rpc['id'] ?? null;
$rpcMethod = (string)$rpc['method'];
$rpcParams = is_array($rpc['params'] ?? null) ? $rpc['params'] : [];

// JSON-RPC notifications (no id) acknowledge cleanly.
if (!array_key_exists('id', $rpc) || str_starts_with($rpcMethod, 'notifications/')) {
    apply_security_headers();
    http_response_code(204);
    exit;
}

// Discovery-only MCP methods before requiring auth (still validate Bearer header if client sent one!).
$publicMethods = ['initialize', 'ping', 'tools/list', 'prompts/list', 'prompts/get'];
if (in_array($rpcMethod, $publicMethods, true)) {
    if (editor_has_bearer_header()) {
        bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN, EDITOR_ROLE_GUEST], true);
    } else {
        apply_security_headers();
    }

    if ($rpcMethod === 'initialize') {
        $reqProto = isset($rpcParams['protocolVersion']) && is_string($rpcParams['protocolVersion'])
            ? trim($rpcParams['protocolVersion'])
            : '';
        if ($reqProto === '') {
            $negotiatedProto = MCP_PROTOCOL_VERSION;
        } elseif (in_array($reqProto, MCP_SUPPORTED_VERSIONS, true)) {
            $negotiatedProto = $reqProto;
        } else {
            $negotiatedProto = MCP_SUPPORTED_VERSIONS[count(MCP_SUPPORTED_VERSIONS) - 1];
        }
        mcp_respond_rpc($rpcId, [
            'protocolVersion' => $negotiatedProto,
            'capabilities' => [
                'tools' => ['listChanged' => false],
                'resources' => ['listChanged' => false, 'subscribe' => false],
                'prompts' => ['listChanged' => false],
            ],
            'serverInfo' => [
                'name' => MCP_SERVER_NAME,
                'version' => MCP_SERVER_VERSION,
            ],
            'instructions' => 'After authentication, call bootstrap_editor once per connection/token (or read mrpg://bootstrap) to get role, scopes, permitted resources and task workflows; keep include_schemas=false for fast startup. Then read mrpg://cookbook as needed. Orient quickly in 1 call via search_editor (cross-resource search) and get_context (full world/quest/item/bot snapshot). Reuse existing content with analyze_scenario and find_similar; before writing a scenario read get_scenario_guide (or prompt design_mrpg_scenario). For maps and spatial placement, call analyze_map and get_map_screenshot (native PNG). Read multiple IDs at once with get_record(ids=[...]), and filter/sort with list_records(filter, sort). Link newly created rows inside one atomic batch via symbolic "ref":"alias" and "$alias" (in FKs, DSL strings, or JSON). Verify patch_json via apply_patch, run validate_operations/preview_operations, submit via propose_changes, and track/reply/withdraw pending requests via manage_change_request.',
        ]);
    }
    if ($rpcMethod === 'ping') {
        mcp_respond_rpc($rpcId, new stdClass());
    }
    if ($rpcMethod === 'tools/list') {
        mcp_respond_rpc($rpcId, ['tools' => mcp_tool_catalog()]);
    }
    if ($rpcMethod === 'prompts/list') {
        mcp_respond_rpc($rpcId, ['prompts' => mcp_prompts_catalog()]);
    }
    if ($rpcMethod === 'prompts/get') {
        $pName = (string)($rpcParams['name'] ?? '');
        $pArgs = is_array($rpcParams['arguments'] ?? null) ? $rpcParams['arguments'] : [];
        foreach (mcp_prompts_catalog() as $p) {
            if ($p['name'] === $pName) {
                mcp_respond_rpc($rpcId, [
                    'description' => $p['description'],
                    'messages' => [[
                        'role' => 'user',
                        'content' => [
                            'type' => 'text',
                            'text' => mcp_prompt_message($pName, $pArgs),
                        ],
                    ]],
                ]);
            }
        }
        mcp_respond_rpc($rpcId, null, ['code' => -32602, 'message' => "Unknown prompt: {$pName}"], 400);
    }
}

// All data/execution MCP methods require authenticated guest/token/admin access.
$ROLE = bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN, EDITOR_ROLE_GUEST], true);
$IS_ADMIN = $ROLE === EDITOR_ROLE_ADMIN;
if ($rpcMethod !== 'tools/call' || (string)($rpcParams['name'] ?? '') !== 'preview_operations') {
    editor_release_session_lock();
}
$account = $IS_ADMIN ? null : editor_guest_user();
$effectiveLimits = ai_effective_limits($IS_ADMIN, $account);

try {
    // ── MCP resources/list, resources/templates/list & resources/read ───────
    if ($rpcMethod === 'resources/list') {
        ai_require_scope('read');
        $allowed = ai_allowed_resources($ROLE, null, false);
        $list = [
            ['uri' => 'mrpg://bootstrap', 'name' => 'AI Authoring Session Bootstrap', 'mimeType' => 'application/json'],
            ['uri' => 'mrpg://manifest', 'name' => 'AI Capabilities Manifest', 'mimeType' => 'application/json'],
            ['uri' => 'mrpg://cookbook', 'name' => 'MRPG Authoring Cookbook & DSL Cheat Sheet', 'mimeType' => 'application/json'],
            ['uri' => 'mrpg://scenario-guide', 'name' => 'MRPG Scenario Authoring Guide (semantics, components, patterns, pitfalls, examples)', 'mimeType' => 'application/json'],
            ['uri' => 'mrpg://openapi', 'name' => 'OpenAPI 3.1.0 Specification', 'mimeType' => 'application/json'],
            ['uri' => 'mrpg://llms.txt', 'name' => 'Editor Studio llms.txt Guide', 'mimeType' => 'text/markdown'],
        ];
        foreach ($allowed as $resKey => $meta) {
            $list[] = [
                'uri' => 'mrpg://schema/' . $resKey,
                'name' => (string)($meta['title'] ?? $resKey) . " ({$resKey})",
                'mimeType' => 'application/json',
            ];
        }
        mcp_respond_rpc($rpcId, ['resources' => $list]);
    }

    if ($rpcMethod === 'resources/templates/list') {
        ai_require_scope('read');
        mcp_respond_rpc($rpcId, [
            'resourceTemplates' => [
                [
                    'uriTemplate' => 'mrpg://schema/{resource}',
                    'name' => 'Resource Schema',
                    'description' => 'Full field schema, enums, DSL syntax, and examples for a specific MRPG resource.',
                    'mimeType' => 'application/json',
                ],
                [
                    'uriTemplate' => 'mrpg://context/{resource}/{id}',
                    'name' => 'Composite Entity Context',
                    'description' => 'One-shot domain snapshot for a world, quest, item, bot, or scenario (respects guest ACL).',
                    'mimeType' => 'application/json',
                ],
            ],
        ]);
    }

    if ($rpcMethod === 'resources/read') {
        ai_require_scope('read');
        $uri = trim((string)($rpcParams['uri'] ?? ''));
        if ($uri === 'mrpg://bootstrap') {
            $boot = ai_build_bootstrap($ROLE, $account, ai_manifest_limits($effectiveLimits), null, false);
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => (string)json_encode($boot, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]],
            ]);
        }
        if ($uri === 'mrpg://manifest') {
            $man = ai_build_manifest($ROLE, $account, ai_manifest_limits($effectiveLimits), null, true);
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => (string)json_encode($man, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]],
            ]);
        }
        if ($uri === 'mrpg://cookbook') {
            $book = ai_schema_cookbook();
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => (string)json_encode($book, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES | JSON_PRETTY_PRINT)]],
            ]);
        }
        if ($uri === 'mrpg://scenario-guide') {
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => (string)json_encode(ai_scenario_guide(), JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]],
            ]);
        }
        if ($uri === 'mrpg://llms.txt') {
            $base = editor_public_base_url();
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'text/markdown', 'text' => ai_build_llms_txt($base)]],
            ]);
        }
        if ($uri === 'mrpg://openapi') {
            $spec = @file_get_contents(__DIR__ . '/ai-openapi.json') ?: '{}';
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => $spec]],
            ]);
        }
        if (str_starts_with($uri, 'mrpg://schema/')) {
            $resKey = substr($uri, strlen('mrpg://schema/'));
            $allowed = ai_allowed_resources($ROLE, null, true);
            if (!isset($allowed[$resKey])) {
                mcp_respond_rpc($rpcId, null, ['code' => -32002, 'message' => "Resource not accessible or unknown: {$resKey}"], 403);
            }
            mcp_respond_rpc($rpcId, [
                'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => (string)json_encode($allowed[$resKey], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]],
            ]);
        }
        if (str_starts_with($uri, 'mrpg://context/')) {
            $rest = substr($uri, strlen('mrpg://context/'));
            $parts = explode('/', $rest, 2);
            if (count($parts) !== 2 || trim($parts[0]) === '' || trim($parts[1]) === '') {
                mcp_respond_rpc($rpcId, null, ['code' => -32602, 'message' => "Invalid context URI (expected mrpg://context/<resource>/<id>): {$uri}"], 400);
            }
            $db = db_connect();
            try {
                $ctx = ai_build_entity_context($db, trim($parts[0]), rawurldecode(trim($parts[1])), $ROLE, null);
                mcp_respond_rpc($rpcId, [
                    'contents' => [['uri' => $uri, 'mimeType' => 'application/json', 'text' => (string)json_encode($ctx, JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES)]],
                ]);
            } finally {
                $db->close();
            }
        }
        mcp_respond_rpc($rpcId, null, ['code' => -32602, 'message' => "Unknown resource URI: {$uri}"], 400);
    }

    if ($rpcMethod !== 'tools/call') {
        mcp_respond_rpc($rpcId, null, ['code' => -32601, 'message' => "Method not found: {$rpcMethod}"], 404);
    }

    $toolName = (string)($rpcParams['name'] ?? '');
    $args = is_array($rpcParams['arguments'] ?? null) ? $rpcParams['arguments'] : [];

    // ── Tool handlers ───────────────────────────────────────────────────────
    if (in_array($toolName, ['tuning_read','tuning_report','tuning_content','tuning_solve'], true)) {
        if (getenv('MRPG_TUNING_MCP') === '0') {
            mcp_respond_rpc($rpcId, mcp_tool_result(['error'=>'Инструменты настройки отключены'],true));
        }
        ai_require_scope('read');
        require_once __DIR__.'/balance-solve.php';
        if (!ai_can_read_resource('balance',$ROLE) || !ai_can_read_resource('economy',$ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['error'=>'Нет доступа к настройке'],true));
        }
        if ($toolName === 'tuning_read' && ($args['action'] ?? '') === 'help') {
            $helpLimit = 15;
            try {
                $helpDb = db_connect();
                try {
                    $helpLimit = (int)tuning_values(tuning_rows($helpDb))['verify.max_change'];
                } finally {
                    $helpDb->close();
                }
            } catch (Throwable) {
                // Help stays available even when the migration/database is not.
            }
            mcp_respond_rpc($rpcId, mcp_tool_result([
                'units'=>'x100: 50 = 0.50. Проценты задаются целыми числами; целые числа можно слать как 60.0 или "60".',
                'workflow'=>'tuning_report → гипотеза → tuning_solve mode=simulate → tuning_content для затронутых записей → одна заявка tuning_read action=propose → одобрение человеком → повторный tuning_report.',
                'proposal'=>'changes: объект ключ → полное новое значение (карты передаются целиком). В message укажите было → станет, причину, ожидаемый эффект и откат.',
                'ai_keys'=>['ctx.ttk','ctx.ttd','ctx.adds','ctx.gear_e','ctx.party_q','ctx.reward_mult','rewards.gold_k','rewards.reward_exponent','mobs.profiles'],
                'limits'=>"До {$helpLimit}% на координату от текущего значения (для целых настроек — минимум ±1 единица хранения). Цели, кривые, tolerance, лимиты и структура закрыты для ИИ."
            ]));
        }
        $db = db_connect();
        try {
            $rows = tuning_rows($db);
            $settings = tuning_values($rows);
            if ($toolName === 'tuning_content') {
                $resource = ['item'=>'items','mob'=>'bots_mobs','quest'=>'quests','craft'=>'crafts'][$args['type'] ?? ''] ?? '';
                if (!$resource || !ai_can_read_resource($resource,$ROLE)
                    || ($resource === 'crafts' && !ai_can_read_resource('items',$ROLE))) {
                    throw new CrInputError('Нет доступа к контенту',403);
                }
                if (isset($args['draft']) && !is_array($args['draft'])) {
                    throw new CrInputError('draft должен быть объектом');
                }
                $row = isset($args['id']) ? crud_fetch_row($db,editor_resources()[$resource],(int)$args['id']) : [];
                if ($row === null) throw new CrInputError('Запись не найдена');
                $result = tuning_content($db,$settings,$resource,array_replace($row,$args['draft'] ?? []));
                mcp_respond_rpc($rpcId,mcp_tool_result($result));
            }
            if ($toolName === 'tuning_report' || $toolName === 'tuning_solve') {
                $report = tuning_fingerprint($db,$rows);
                if ($toolName === 'tuning_solve') {
                    if ($report['stale']) {
                        throw new CrInputError('Отчёт устарел. Пересчитайте его.', 409, ['code' => 'stale_report']);
                    }
                    mcp_respond_rpc($rpcId,mcp_tool_result(tuning_solve($rows,$report,$args)));
                }
                if (isset($args['context']) || isset($args['level'])) {
                    // Point diagnosis: bounded slice of the snapshot cells
                    // (context+level = 12) instead of the summary-only view.
                    if (isset($args['context']) && !in_array($args['context'], ['map','scenario','dungeon','quest'], true)) {
                        throw new CrInputError('Неизвестный контекст боя');
                    }
                    $level = isset($args['level']) ? tuning_request_int($args['level'], 'level', 1, 10000) : null;
                    $fields = ['level','gear','build','context','ttk','ttd','gold_per_hour','target','deviation','outside'];
                    $cells = [];
                    foreach (($report['cells'] ?? []) as $cell) {
                        if (isset($args['context']) && $cell['context'] !== $args['context']) continue;
                        if ($level !== null && $cell['level'] !== $level) continue;
                        $cells[] = array_intersect_key($cell, array_flip($fields));
                    }
                    mcp_respond_rpc($rpcId, mcp_tool_result([
                        'stale'=>$report['stale'], 'hash'=>$report['hash'], 'count'=>count($cells), 'cells'=>$cells,
                    ]));
                }
                mcp_respond_rpc($rpcId,mcp_tool_result(tuning_summary($report)));
            }
            if (($args['action'] ?? 'read') !== 'propose') {
                mcp_respond_rpc($rpcId,mcp_tool_result(['settings'=>$settings]));
            }
            $changes = $args['changes'] ?? [];
            if (!is_array($changes) || !$changes || count($changes)>$settings['verify.max_ops']) throw new CrInputError('Неверное число правок');
            $args['operations'] = [];
            foreach ($changes as $name=>$value) {
                if (!tuning_ai_key($name)) throw new CrInputError("Ключ недоступен: $name");
                if (!isset($rows[$name])) throw new CrInputError("Отсутствует настройка $name");
                $row = $rows[$name];
                $raw = json_encode($value,JSON_THROW_ON_ERROR);
                tuning_validate($row,$raw,$settings['verify.max_change']);
                $args['operations'][] = ['type'=>'update','resource'=>$row['resource'],'id'=>(int)$row['ID'],
                    'expected_before'=>['Value'=>$row['Value']], 'data'=>['Value'=>$raw]];
            }
            // Reuse the existing scope checks, throttling, pending queue and audit trail.
            $toolName = 'propose_changes';
        } catch (InvalidArgumentException $e) {
            throw new CrInputError($e->getMessage(), 400, ['code' => 'invalid_tuning_input']);
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'bootstrap_editor') {
        ai_require_scope('read');
        $boot = ai_build_bootstrap(
            $ROLE,
            $account,
            ai_manifest_limits($effectiveLimits),
            null,
            !empty($args['include_schemas'])
        );
        mcp_respond_rpc($rpcId, mcp_tool_result($boot));
    }

    if ($toolName === 'get_manifest') {
        ai_require_scope('read');
        $inc = !empty($args['include_schemas']);
        $man = ai_build_manifest($ROLE, $account, [
            'nickname' => ['min' => CR_NICK_MIN, 'max' => CR_NICK_MAX],
            'message' => ['min' => CR_MESSAGE_MIN, 'max' => CR_MESSAGE_MAX],
            'max_operations' => $effectiveLimits['max_operations'],
            'max_pending' => $effectiveLimits['max_pending'],
            'cooldown' => $effectiveLimits['cooldown'],
            'max_scenario_bytes' => SCENARIO_MAX_BYTES,
        ], null, $inc);
        mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'manifest' => $man]));
    }

    if ($toolName === 'get_schema') {
        ai_require_scope('read');
        $incEx = array_key_exists('include_examples', $args) ? (bool)$args['include_examples'] : true;
        $allowed = ai_allowed_resources($ROLE, null, $incEx);
        $target = trim((string)($args['resource'] ?? ''));
        if ($target !== '') {
            if (!isset($allowed[$target])) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => "Ресурс «{$target}» недоступен или неизвестен."], true));
            }
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'resource' => $target, 'schema' => $allowed[$target]]));
        }
        mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'resources' => $allowed]));
    }

    if ($toolName === 'search_editor') {
        ai_require_scope('read');
        $query = trim((string)($args['query'] ?? ($args['q'] ?? '')));
        $db = db_connect();
        try {
            $res = ai_global_search($db, $query, $ROLE, null, [
                'resources' => $args['resources'] ?? null,
                'limit_per_resource' => $args['limit_per_resource'] ?? null,
                'max_matches' => $args['max_matches'] ?? null,
            ]);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true], $res)));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'get_context') {
        ai_require_scope('read');
        $resource = trim((string)($args['resource'] ?? ''));
        $rawId = trim((string)($args['id'] ?? ''));
        if ($resource === '' || $rawId === '') {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите resource и id.'], true));
        }
        $db = db_connect();
        try {
            $ctx = ai_build_entity_context($db, $resource, $rawId, $ROLE, null);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true], $ctx)));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'list_records') {
        ai_require_scope('read');
        $resource = trim((string)($args['resource'] ?? ''));
        if ($resource === '' || !ai_can_read_resource($resource, $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => "Ресурс «{$resource}» недоступен для чтения."], true));
        }
        $search = trim((string)($args['search'] ?? ''));
        $limit = clamp_int($args['limit'] ?? null, 1, 500, 50);
        $offset = clamp_int($args['offset'] ?? null, 0, 10000000, 0);
        $maxBytes = clamp_int($args['max_bytes'] ?? null, 4096, AI_MAX_RESPONSE_MAX_BYTES, AI_DEFAULT_RESPONSE_MAX_BYTES);

        if ($resource === 'scenarios') {
            $all = scenario_list_files($search);
            $filter = is_array($args['filter'] ?? null) ? $args['filter'] : [];
            if ($filter !== []) {
                $allowedScenarioFilters = ['scenario_mode', 'valid_json'];
                foreach (array_keys($filter) as $fk) {
                    if (!in_array((string)$fk, $allowedScenarioFilters, true)) {
                        mcp_respond_rpc($rpcId, mcp_tool_result([
                            'ok' => false,
                            'code' => 'unknown_filter_field',
                            'error' => "Неизвестное поле фильтрации «{$fk}» для ресурса «scenarios».",
                            'allowed' => $allowedScenarioFilters,
                        ], true));
                    }
                }
                $all = array_values(array_filter($all, static function (array $item) use ($filter): bool {
                    if (array_key_exists('scenario_mode', $filter) && (($item['summary']['scenario_mode'] ?? null) !== $filter['scenario_mode'])) {
                        return false;
                    }
                    if (array_key_exists('valid_json', $filter) && ((bool)$item['valid_json'] !== (bool)$filter['valid_json'])) {
                        return false;
                    }
                    return true;
                }));
            }
            $page = ai_paginate_slice(array_slice($all, $offset, $limit), count($all), $limit, $offset, $maxBytes);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'resource' => 'scenarios'], $page)));
        }
        $db = db_connect();
        try {
            if (isset(ai_schema_lookups()[$resource])) {
                $res = ai_query_lookup($db, $resource, ['search' => $search, 'limit' => $limit, 'offset' => $offset, 'max_bytes' => $maxBytes]);
                mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'resource' => $resource], $res)));
            }
            if ($resource === 'maps') {
                $worldsR = editor_resources()['worlds'];
                $wData = ai_query_db_list($db, $worldsR, ['search' => $search, 'filter' => is_array($args['filter'] ?? null) ? $args['filter'] : [], 'limit' => $limit, 'offset' => $offset, 'max_bytes' => $maxBytes, 'decode' => true]);
                $rows = [];
                foreach ($wData['rows'] as $w) {
                    $wid = (int)$w['ID'];
                    $loaded = ai_map_load_bytes($db, $wid, null);
                    $rows[] = [
                        'world_id' => $wid,
                        'name' => (string)($w['Name'] ?? ''),
                        'path' => (string)($w['Path'] ?? ''),
                        'type' => (string)($w['Type'] ?? ''),
                        'available' => (bool)$loaded['available'],
                        'source' => $loaded['source'],
                        'bytes' => is_string($loaded['bytes']) ? strlen($loaded['bytes']) : null,
                    ];
                }
                $page = ai_paginate_slice($rows, $wData['total'], $wData['limit'], $wData['offset'], $maxBytes);
                mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'resource' => 'maps'], $page)));
            }
            $R = editor_resources()[$resource] + ['key' => $resource];
            $res = ai_query_db_list($db, $R, [
                'search' => $search,
                'filter' => is_array($args['filter'] ?? null) ? $args['filter'] : [],
                'sort' => isset($args['sort']) ? trim((string)$args['sort']) : null,
                'fields' => $args['fields'] ?? null,
                'limit' => $limit,
                'offset' => $offset,
                'max_bytes' => $maxBytes,
                'decode' => array_key_exists('decode', $args) ? (bool)$args['decode'] : true,
            ]);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'resource' => $resource], $res)));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'get_record') {
        ai_require_scope('read');
        $resource = trim((string)($args['resource'] ?? ''));
        if ($resource === '' || !ai_can_read_resource($resource, $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => "Ресурс «{$resource}» недоступен для чтения."], true));
        }
        $incRefs = !empty($args['include_references']);

        if ($resource === 'scenarios') {
            $fn = (string)($args['filename'] ?? ($args['id'] ?? ''));
            $read = scenario_read_file($fn);
            if (!$read['ok']) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => $read['code'] ?? 'scenario_not_found', 'error' => $read['error']], true));
            }
            $out = [
                'ok' => true,
                'resource' => 'scenarios',
                'id' => $read['filename'],
                'filename' => $read['filename'],
                'bytes' => $read['bytes'],
                'sha256' => $read['sha256'],
                'updated_at' => $read['updated_at'],
                'summary' => $read['summary'],
            ];
            if (empty($args['summary_only'])) {
                $out['content'] = $read['content'];
            }
            if ($incRefs) {
                $db = db_connect();
                try { $out['references'] = ai_references_inspect($db, 'scenarios', $read['filename'], $ROLE); } finally { $db->close(); }
            }
            mcp_respond_rpc($rpcId, mcp_tool_result($out));
        }

        $db = db_connect();
        try {
            if ($resource === 'maps') {
                $worldId = isset($args['id']) && $args['id'] !== '' ? crud_record_id((string)$args['id'], 'worlds') : null;
                $pathArg = isset($args['path']) ? trim((string)$args['path']) : null;
                if ($worldId === null && ($pathArg === null || $pathArg === '')) {
                    mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите id мира или path карты.'], true));
                }
                $loaded = ai_map_load_bytes($db, $worldId, $pathArg);
                if (empty($loaded['available']) || !is_string($loaded['bytes'])) {
                    mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'resource' => 'maps', 'world' => $loaded['world'], 'available' => false, 'reason' => $loaded['reason'] ?? 'Карта недоступна']));
                }
                $effectiveWid = $worldId ?? (isset($loaded['world']['ID']) ? (int)$loaded['world']['ID'] : null);
                $parsed = ai_map_parse_datafile(
                    $loaded['bytes'],
                    !empty($args['include_entities']),
                    isset($args['x']) ? (int)$args['x'] : null,
                    isset($args['y']) ? (int)$args['y'] : null,
                    $db,
                    $effectiveWid,
                    $ROLE,
                    null,
                    ['include_minimap' => !empty($args['include_minimap'])]
                );
                mcp_respond_rpc($rpcId, mcp_tool_result([
                    'ok' => true,
                    'resource' => 'maps',
                    'world' => $loaded['world'],
                    'available' => true,
                    'source' => $loaded['source'],
                    'filename' => $loaded['basename'] ?? null,
                    'map' => $parsed,
                ]));
            }
            if (isset(ai_schema_lookups()[$resource])) {
                $recId = crud_record_id((string)($args['id'] ?? ''), $resource);
                if ($recId === null) {
                    mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'invalid_id', 'error' => 'Некорректный ID записи справочника.'], true));
                }
                $L = ai_schema_lookups()[$resource];
                $tbl = editor_identifier($L['table'], 'table');
                $cols = implode(', ', array_map(static fn(string $c): string => '`' . editor_identifier($c, 'c') . '`', $L['columns']));
                $stmt = $db->prepare("SELECT $cols FROM `$tbl` WHERE `ID` = ? LIMIT 1");
                $stmt->bind_param('i', $recId);
                $stmt->execute();
                $row = $stmt->get_result()->fetch_assoc();
                $stmt->close();
                if (!$row) {
                    mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'record_not_found', 'error' => "Запись {$resource} #{$recId} не найдена."], true));
                }
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'resource' => $resource, 'id' => $recId, 'record' => $row]));
            }
            if (!empty($args['ids']) && is_array($args['ids'])) {
                $R = editor_resources()[$resource] + ['key' => $resource];
                $batch = ai_query_db_batch_get($db, $R, $args['ids'], [
                    'fields' => $args['fields'] ?? null,
                    'decode' => array_key_exists('decode', $args) ? (bool)$args['decode'] : true,
                    'max_bytes' => $args['max_bytes'] ?? null,
                ]);
                mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'resource' => $resource, 'batch' => true], $batch)));
            }
            $recId = crud_record_id((string)($args['id'] ?? ''), $resource);
            if ($recId === null) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'invalid_id', 'error' => 'Некорректный ID записи.'], true));
            }
            $R = editor_resources()[$resource] + ['key' => $resource];
            $row = crud_fetch_row($db, $R, $recId);
            if ($row === null) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'record_not_found', 'error' => "Запись {$R['title']} #{$recId} не найдена."], true));
            }
            $decoded = (!array_key_exists('decode', $args) || (bool)$args['decode'])
                ? decode_json_cols($row, $R['json'] ?? [])
                : $row;
            $decoded = ai_project_record_fields($decoded, $R, $args['fields'] ?? null);
            $out = ['ok' => true, 'resource' => $resource, 'id' => $recId, 'record' => $decoded];
            if ($incRefs) {
                $out['references'] = ai_references_inspect($db, $resource, $recId, $ROLE, null, null, $row);
            }
            mcp_respond_rpc($rpcId, mcp_tool_result($out));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'get_references') {
        ai_require_scope('read');
        $source = trim((string)($args['source'] ?? ''));
        if ($source !== '') {
            if (!ai_can_read_lookup_source($source, $ROLE)) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => "Справочник «{$source}» недоступен."], true));
            }
            $db = db_connect();
            try {
                $res = ai_query_lookup($db, $source, ['search' => $args['search'] ?? '', 'limit' => $args['limit'] ?? 200, 'offset' => $args['offset'] ?? 0]);
                mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'mode' => 'lookup', 'source' => $source], $res)));
            } finally {
                $db->close();
            }
        }
        $resource = trim((string)($args['resource'] ?? ''));
        $rawId = trim((string)($args['id'] ?? ''));
        if ($resource !== '' && $rawId !== '') {
            if (!ai_can_read_resource($resource, $ROLE)) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => "Ресурс «{$resource}» недоступен."], true));
            }
            $idArg = $resource === 'scenarios' ? $rawId : crud_record_id($rawId, $resource);
            if ($idArg === null) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'invalid_id', 'error' => 'Некорректный ID.'], true));
            }
            $db = db_connect();
            try {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'mode' => 'record', 'references' => ai_references_inspect($db, $resource, $idArg, $ROLE)]));
            } finally {
                $db->close();
            }
        }
        $allowed = ai_allowed_resources($ROLE, null, false);
        $refSchema = editor_reference_schema();
        $tableMap = ai_table_to_resource_map();
        $graph = [];
        foreach ($allowed as $key => $info) {
            if (($info['kind'] ?? '') !== 'database') {
                continue;
            }
            $R = editor_resources()[$key];
            $rev = array_values(array_filter(
                editor_reverse_refs($R['table']),
                static function (array $r) use ($allowed, $tableMap): bool {
                    $resKey = $tableMap[$r['table']] ?? '';
                    return $resKey !== '' && isset($allowed[$resKey]);
                }
            ));
            $graph[$key] = [
                'table' => $R['table'],
                'direct_refs' => $R['refs'] ?? [],
                'embedded_rules' => $refSchema[$key] ?? [],
                'inbound_foreign_keys' => $rev,
            ];
        }
        mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'mode' => 'schema', 'resources' => array_keys($allowed), 'graph' => $graph]));
    }

    if ($toolName === 'get_scenario_guide') {
        ai_require_scope('read');
        $section = trim((string)($args['section'] ?? ''));
        if ($section === '') {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'guide' => ai_scenario_guide()]));
        }
        $part = ai_scenario_guide_section($section);
        if ($part === null) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'unknown_section', 'error' => "Unknown section «{$section}».", 'allowed' => ai_scenario_guide_sections()], true));
        }
        mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'section' => $section, 'version' => AI_SCENARIO_GUIDE_VERSION, 'content' => $part]));
    }

    if ($toolName === 'analyze_scenario' && trim((string)($args['source'] ?? '')) !== '') {
        ai_require_scope('read');
        $db = db_connect();
        try {
            $result = ai_analyze_embedded_scenario($db, trim((string)$args['source']), trim((string)($args['id'] ?? '')), $ROLE, null);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'mode' => 'embedded', 'resource' => 'scenarios'], $result)));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'analyze_scenario') {
        ai_require_scope('read');
        if (!ai_can_read_resource('scenarios', $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => 'Доступ к сценариям не выдан вашей учётной записи.'], true));
        }
        $search = trim((string)($args['search'] ?? ''));
        $id = trim((string)($args['id'] ?? ''));
        $db = db_connect();
        try {
            if ($id !== '') {
                $result = ai_analyze_scenario($db, $id, $ROLE, null);
                mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'mode' => 'scenario', 'resource' => 'scenarios'], $result)));
            }
            $result = ai_analyze_scenario_corpus($db, $ROLE, null, null, $search);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true, 'mode' => 'corpus', 'resource' => 'scenarios'], $result)));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'find_similar') {
        ai_require_scope('read');
        $resource = trim((string)($args['resource'] ?? ''));
        $known = isset(editor_resources()[$resource]) || isset(ai_schema_lookups()[$resource]);
        if ($resource === '' || !$known) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'unknown_resource', 'error' => "Неизвестный ресурс «{$resource}»."], true));
        }
        if (!ai_can_read_resource($resource, $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => "Ресурс «{$resource}» недоступен для чтения."], true));
        }
        $query = trim((string)($args['name'] ?? ($args['q'] ?? '')));
        if ($query === '') {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите name для сравнения.'], true));
        }
        $limit = clamp_int($args['limit'] ?? null, 1, 25, 5);
        $db = db_connect();
        try {
            $similar = ai_find_similar_records($db, $resource, $query, $limit, $ROLE);
        } finally {
            $db->close();
        }
        mcp_respond_rpc($rpcId, mcp_tool_result([
            'ok' => true,
            'resource' => $resource,
            'query' => $query,
            'candidates' => $similar['candidates'] ?? [],
            'scanned' => $similar['scanned'] ?? 0,
            'threshold' => $similar['threshold'] ?? 0.35,
        ]));
    }

    if ($toolName === 'apply_patch') {
        ai_require_scope('read');
        $db = db_connect();
        try {
            $res = ai_apply_patch_verify($db, $args, $ROLE);
        } finally {
            $db->close();
        }
        $payload = $res['payload'];
        mcp_respond_rpc($rpcId, mcp_tool_result($payload, empty($payload['ok'])));
    }

    if (in_array($toolName, ['validate_operations', 'preview_operations', 'propose_changes', 'copy_record', 'patch_json_record'], true)) {
        if ($toolName === 'copy_record') {
            $op = [
                'type' => 'copy',
                'resource' => (string)($args['resource'] ?? ''),
            ];
            if (isset($args['source_id'])) $op['source_id'] = $args['source_id'];
            if (isset($args['source_filename'])) $op['source_filename'] = $args['source_filename'];
            if (isset($args['filename'])) $op['filename'] = $args['filename'];
            if (isset($args['data'])) $op['data'] = $args['data'];
            if (isset($args['patch_json'])) $op['patch_json'] = $args['patch_json'];
            $rawOps = ai_extract_operations_payload(['operations' => [$op]]);
            $mode = !empty($args['propose']) ? 'propose' : 'preview';
        } elseif ($toolName === 'patch_json_record') {
            $op = [
                'type' => 'update',
                'resource' => (string)($args['resource'] ?? ''),
                'patch_json' => $args['patch_json'] ?? [],
            ];
            if (isset($args['id'])) $op['id'] = $args['id'];
            if (isset($args['filename'])) $op['filename'] = $args['filename'];
            if (isset($args['data'])) $op['data'] = $args['data'];
            if (isset($args['baseHash'])) $op['baseHash'] = $args['baseHash'];
            if (isset($args['expected_before'])) $op['expected_before'] = $args['expected_before'];
            $rawOps = ai_extract_operations_payload(['operations' => [$op]]);
            $mode = !empty($args['propose']) ? 'propose' : 'preview';
        } else {
            $rawOps = ai_extract_operations_payload($args);
            $mode = $toolName === 'validate_operations' ? 'validate' : ($toolName === 'preview_operations' ? 'preview' : 'propose');
        }

        $maxOps = $IS_ADMIN && $mode !== 'propose' ? 500 : (int)$effectiveLimits['max_operations'];
        $keyHash = '';
        if ($mode === 'propose' && !$IS_ADMIN && trim((string)($args['request_id'] ?? '')) === '') {
            $idemKey = trim((string)($args['idempotency_key'] ?? ($args['idempotencyKey'] ?? '')));
            if ($idemKey !== '' && !preg_match('/^[A-Za-z0-9_-]{8,80}$/', $idemKey)) {
                throw new CrInputError('Некорректный формат idempotency_key.', 400, ['code' => 'invalid_idempotency_key']);
            }
            if ($idemKey !== '') {
                $keyHash = hash('sha256', (string)($account['id'] ?? '') . '|' . $idemKey);
                $existingId = store_submit_key_get($keyHash);
                $existing = $existingId === null ? null : cr_load($existingId);
                if ($existing && cr_guest_owns($existing, $account)) {
                    mcp_respond_rpc($rpcId, mcp_tool_result([
                        'ok' => true, 'duplicate' => true, 'warnings' => [], 'request' => cr_full_view($existing, false),
                    ]));
                }
            }
        }
        $db = db_connect();
        try {
            $val = ai_validate_operations($db, $rawOps, $ROLE, null, null, $maxOps);
            if ($mode === 'validate') {
                mcp_respond_rpc($rpcId, mcp_tool_result([
                    'ok' => true,
                    'valid' => $val['valid'],
                    'errors' => $val['errors'],
                    'warnings' => $val['warnings'],
                    'resolved_refs' => $val['resolved_refs'] ?? new stdClass(),
                    'required_scopes' => $val['required_scopes'] ?? [],
                    'requires_confirmation' => $val['requires_confirmation'] ?? false,
                    'dangerous_actions' => $val['dangerous_actions'] ?? [],
                    'normalized_operations' => $val['normalized_operations'],
                    'placement_maps' => (object)($val['placement_maps'] ?? []),
                ], !$val['valid']));
            }

            if (!$val['valid']) {
                mcp_respond_rpc($rpcId, mcp_tool_result([
                    'ok' => false,
                    'code' => (string)($val['errors'][0]['code'] ?? 'validation_failed'),
                    'error' => (string)($val['errors'][0]['message'] ?? 'Проверка операций завершилась с ошибками.'),
                    'errors' => $val['errors'],
                    'warnings' => $val['warnings'],
                ], true));
            }

            $normOps = cr_normalize_ops($val['normalized_operations'], $maxOps);
            if (!$IS_ADMIN) {
                cr_assert_guest_resources($normOps);
            }

            if ($mode === 'preview') {
                cr_preview_throttle($IS_ADMIN);
                mcp_respond_rpc($rpcId, mcp_tool_result(ai_preview_response(
                    $normOps, cr_analyze($db, $normOps), $val, ($args['compact'] ?? false) === true, $ROLE
                )));
            }

            // mode === 'propose'
            if ($IS_ADMIN) {
                mcp_respond_rpc($rpcId, mcp_tool_result([
                    'ok' => false,
                    'code' => 'guest_session_required',
                    'error' => 'Для создания запросов на изменение AI должен работать через гостевой аккаунт или AI-токен.',
                ], true));
            }
            ai_assert_operation_scopes($val['required_scopes']);
            if (!empty($val['requires_confirmation']) && ($args['confirm_dangerous'] ?? false) !== true) {
                mcp_respond_rpc($rpcId, mcp_tool_result([
                    'ok' => false,
                    'code' => 'confirmation_required',
                    'error' => 'Операция требует confirm_dangerous=true после проверки dangerous_actions.',
                    'requires_confirmation' => true,
                    'dangerous_actions' => $val['dangerous_actions'],
                ], true));
            }

            $msg = trim((string)($args['message'] ?? ''));
            $requestId = trim((string)($args['request_id'] ?? ''));
            $isRevise = $requestId !== '';
            [$kept, $analysis] = ai_prepare_reviewed_submit($db, $normOps, $val, $args);
            $ip = get_request_ip();

            if ($isRevise) {
                $expectedVersion = (int)($args['version'] ?? 0);
                if ($expectedVersion < 1) {
                    mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите актуальную версию (version) для обновления запроса.'], true));
                }
                $actorId = (string)($account['id'] ?? '');
                $actorName = (string)($account['name'] ?? ($account['login'] ?? 'MCP Agent'));
                $nextMessage = $msg !== '' ? cr_validate_message($msg) : null;
                $updated = ai_cr_revise($requestId, $expectedVersion, $kept, $analysis, $nextMessage, $actorId, $actorName, 'MCP');
                editor_audit('mcp.propose.revise', $requestId, ['version' => (int)$updated['version'], 'ops' => count($kept)]);
                mcp_respond_rpc($rpcId, mcp_tool_result([
                    'ok' => true,
                    'revised' => true,
                    'duplicate' => false,
                    'warnings' => $val['warnings'],
                    'resolved_refs' => $val['resolved_refs'] ?? new stdClass(),
                    'request' => cr_full_view($updated, false),
                ]));
            }

            if ($msg === '') {
                $msg = $toolName === 'copy_record' ? 'Копирование объекта через MCP'
                    : ($toolName === 'patch_json_record' ? 'Безопасный JSON-патч через MCP' : 'Изменения через MCP');
            }
            $message = cr_validate_message($msg);
            $nickCleaned = cr_clean_text($args['nickname'] ?? ($account['name'] ?? ($account['login'] ?? 'MCP Agent')), false);
            if (cr_strlen($nickCleaned) < CR_NICK_MIN) $nickCleaned = 'MCP Agent';
            $nickname = cr_validate_nickname($nickCleaned);

            $acctCooldownKey = 'ai-submit|' . (string)($account['id'] ?? '');
            $lastAccount = store_rate_get($acctCooldownKey);
            if ((int)$effectiveLimits['cooldown'] > 0 && $lastAccount + (int)$effectiveLimits['cooldown'] > time()) {
                $leftEarly = $lastAccount + (int)$effectiveLimits['cooldown'] - time();
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'rate_limited', 'error' => 'Слишком частая отправка запросов.', 'retry_after' => $leftEarly], true));
            }

            $res = ai_cr_submit(
                $keyHash,
                $account,
                $effectiveLimits,
                $nickname,
                $message,
                $kept,
                $analysis,
                $ip,
                'MCP/' . MCP_SERVER_VERSION,
                'mcp'
            );
            if (!$res['duplicate']) {
                store_rate_touch('ai-submit|' . (string)($account['id'] ?? ''), time());
                editor_audit('mcp.propose', (string)$res['req']['id'], ['ops' => count($kept), 'tool' => $toolName]);
            }
            mcp_respond_rpc($rpcId, mcp_tool_result([
                'ok' => true,
                'duplicate' => $res['duplicate'],
                'warnings' => $val['warnings'],
                'resolved_refs' => $val['resolved_refs'] ?? new stdClass(),
                'request' => cr_full_view($res['req'], false),
            ]));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'manage_change_request') {
        $act = strtolower(trim((string)($args['action'] ?? '')));
        if (!in_array($act, ['list', 'get', 'reply', 'withdraw'], true)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'invalid_action', 'error' => 'Укажите action: list, get, reply или withdraw.'], true));
        }

        if ($act === 'list') {
            ai_require_scope('read');
            $limit = clamp_int($args['limit'] ?? null, 1, 100, 20);
            $offset = clamp_int($args['offset'] ?? null, 0, 100000, 0);
            $filter = [];
            if (!$IS_ADMIN) {
                $filter['guest_id'] = (string)($account['id'] ?? '');
            }
            if (!empty($args['resource'])) {
                $filter['resource'] = trim((string)$args['resource']);
            }
            if (!empty($args['status'])) {
                $filter['status'] = trim((string)$args['status']);
            }
            $reqList = cr_query_list($filter, $limit, $offset);
            $items = array_map(static fn(array $r): array => cr_list_item($r, $IS_ADMIN), $reqList['rows']);
            mcp_respond_rpc($rpcId, mcp_tool_result([
                'ok' => true,
                'action' => 'list',
                'total' => $reqList['total'],
                'requests' => $items,
            ]));
        }

        $reqId = trim((string)($args['request_id'] ?? ($args['id'] ?? '')));
        if ($reqId === '') {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите request_id.'], true));
        }

        if ($act === 'get') {
            ai_require_scope('read');
            $req = cr_load_visible($reqId, $IS_ADMIN);
            $view = cr_full_view($req, $IS_ADMIN);
            $msgRole = $IS_ADMIN ? 'admin' : 'guest';
            $view['messages'] = cr_msg_list((string)$req['id'], $msgRole);
            $view['unread'] = cr_msg_unread_for((string)$req['id'], $msgRole);
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'action' => 'get', 'request' => $view]));
        }

        if ($act === 'reply') {
            if (!$IS_ADMIN && !ai_actor_has_scope('create') && !ai_actor_has_scope('update')) {
                ai_require_scope('update');
            }
            $req = cr_load_visible($reqId, $IS_ADMIN);
            $text = cr_msg_validate($args['body'] ?? ($args['text'] ?? ($args['message'] ?? '')));
            $msgRole = $IS_ADMIN ? 'admin' : 'guest';
            $authorId = $IS_ADMIN
                ? (string)($_SESSION['editor_studio_user'] ?? 'admin')
                : (string)($account['id'] ?? '');
            $authorName = $IS_ADMIN
                ? ($authorId !== '' ? $authorId : 'admin')
                : (string)($account['name'] ?? $req['author']['guestName'] ?? 'MCP Agent');
            $rateKey = 'cr-msg|' . $msgRole . '|' . ($authorId !== '' ? $authorId : get_request_ip());
            $now = time();
            $last = store_rate_get($rateKey);
            if ($last > 0 && $last + 3 > $now) {
                mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'rate_limited', 'error' => 'Слишком быстро — подождите несколько секунд.', 'retry_after' => $last + 3 - $now], true));
            }
            $msg = ai_cr_reply($req, $msgRole, $authorId, $authorName, $text);
            store_rate_touch($rateKey, $now);
            editor_audit('mcp.request.reply', (string)$req['id'], ['role' => $msgRole]);
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'action' => 'reply', 'request_id' => (string)$req['id'], 'message' => $msg]));
        }

        // withdraw
        if (!$IS_ADMIN && !ai_actor_has_scope('update') && !ai_actor_has_scope('delete')) {
            ai_require_scope('delete');
        }
        $updated = ai_cr_withdraw($reqId, $IS_ADMIN);
        editor_audit('mcp.request.withdraw', (string)$updated['id']);
        mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'action' => 'withdraw', 'request' => cr_full_view($updated, $IS_ADMIN)]));
    }

    if ($toolName === 'get_history') {
        ai_require_scope('read');
        $limit = clamp_int($args['limit'] ?? null, 1, 200, 20);
        $offset = clamp_int($args['offset'] ?? null, 0, 100000, 0);
        $resFilter = trim((string)($args['resource'] ?? ''));
        if ($IS_ADMIN) {
            $hist = store_history_list(['resource' => $resFilter], $limit, $offset);
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => true, 'role' => 'admin', 'db_history' => $hist['rows'], 'total' => $hist['total']]));
        }
        $guestId = (string)($account['id'] ?? '');
        $reqList = cr_query_list(['guest_id' => $guestId, 'resource' => $resFilter], $limit, $offset);
        $auditList = store_audit_list(['actor_id' => $guestId], $limit, $offset);
        $auditSafe = array_map(static function (array $row): array {
            unset($row['ip']);
            return $row;
        }, $auditList['rows']);
        mcp_respond_rpc($rpcId, mcp_tool_result([
            'ok' => true,
            'role' => 'guest',
            'requests' => array_map(static fn(array $r): array => cr_list_item($r, false), $reqList['rows']),
            'audit' => $auditSafe,
        ]));
    }

    if ($toolName === 'placement_check' || $toolName === 'check_points' || $toolName === 'audit_world_positions') {
        ai_require_scope('read');
        if (!ai_can_read_resource('maps', $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => 'Доступ к картам запрещён вашей учётной записи.'], true));
        }
        $worldRaw = $args['world_id'] ?? ($args['world'] ?? null);
        $worldId = $worldRaw !== null && $worldRaw !== '' ? ai_placement_parse_world_id($worldRaw) : null;
        if ($worldRaw !== null && $worldRaw !== '' && $worldId === null) {
            throw new CrInputError('Некорректный ID мира.', 400, ['code' => 'invalid_world_id', 'field' => 'world_id']);
        }
        $pathArg = isset($args['path']) && trim((string)$args['path']) !== '' ? trim((string)$args['path']) : null;
        if ($toolName === 'audit_world_positions' && $worldId === null) {
            throw new CrInputError('Укажите world_id.', 400, ['code' => 'missing_required_field', 'field' => 'world_id']);
        }
        $db = db_connect();
        try {
            if ($toolName === 'placement_check') {
                $res = ai_placement_request($db, $worldId, $pathArg, $ROLE, null, $args);
            } elseif ($toolName === 'check_points') {
                $res = ai_placement_batch_request($db, $ROLE, null, $args['points'] ?? [], $worldId, $pathArg);
            } else {
                $res = ai_placement_audit_request($db, $worldId, $ROLE, null);
            }
            mcp_respond_rpc($rpcId, mcp_tool_result($res, empty($res['ok'])));
        } finally {
            $db->close();
        }
    }

    if ($toolName === 'analyze_map') {
        ai_require_scope('read');
        if (!ai_can_read_resource('maps', $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => 'Доступ к картам запрещён вашей учётной записи.'], true));
        }
        $worldId = isset($args['world_id']) && $args['world_id'] !== '' ? crud_record_id((string)$args['world_id'], 'worlds') : null;
        $pathArg = isset($args['path']) ? trim((string)$args['path']) : null;
        if ($worldId === null && ($pathArg === null || $pathArg === '')) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите world_id или относительный path карты.'], true));
        }
        $db = $worldId !== null ? db_connect() : null;
        try {
            $res = ai_map_analyze_request($db, $worldId, $pathArg, $ROLE, null, $args);
            mcp_respond_rpc($rpcId, mcp_tool_result(array_merge(['ok' => true], $res)));
        } finally {
            if ($db !== null) {
                $db->close();
            }
        }
    }

    if ($toolName === 'get_map_screenshot') {
        ai_require_scope('read');
        if (!ai_can_read_resource('maps', $ROLE)) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'resource_forbidden', 'error' => 'Доступ к картам запрещён вашей учётной записи.'], true));
        }
        $worldId = isset($args['world_id']) && $args['world_id'] !== '' ? crud_record_id((string)$args['world_id'], 'worlds') : null;
        $pathArg = isset($args['path']) ? trim((string)$args['path']) : null;
        if ($worldId === null && ($pathArg === null || $pathArg === '')) {
            mcp_respond_rpc($rpcId, mcp_tool_result(['ok' => false, 'code' => 'missing_required_field', 'error' => 'Укажите world_id или относительный path карты.'], true));
        }
        $db = $worldId !== null ? db_connect() : null;
        try {
            $res = ai_map_screenshot_request($db, $worldId, $pathArg, $ROLE, null, $args);
        } finally {
            if ($db !== null) {
                $db->close();
            }
        }
        $shot = $res['screenshot'];
        $pngBytes = (string)$shot['png_bytes'];
        unset($shot['png_bytes']);
        $meta = array_merge(['ok' => true], $res, ['screenshot' => $shot]);
        mcp_respond_rpc($rpcId, mcp_tool_image_result($meta, $pngBytes));
    }

    mcp_respond_rpc($rpcId, null, ['code' => -32601, 'message' => "Unknown tool: {$toolName}"], 404);
} catch (CrInputError $e) {
    mcp_respond_rpc($rpcId, mcp_tool_result([
        'ok' => false,
        'code' => (string)($e->extra['code'] ?? 'bad_request'),
        'error' => $e->getMessage(),
        'details' => $e->extra,
    ], true));
} catch (Throwable $e) {
    editor_log_error($e);
    mcp_respond_rpc($rpcId, mcp_tool_result([
        'ok' => false,
        'code' => 'internal_error',
        'error' => editor_safe_message($e),
    ], true));
}

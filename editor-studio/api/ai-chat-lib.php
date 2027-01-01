<?php
// Внутренний ИИ-чат редактора: подключение провайдера, настройки, агент.
//
// Этот файл НЕ зависит от внешнего AI API и им не используется: внешние
// клиенты работают через api/ai.php + api/ai-lib.php (+ api/mcp.php), а чат
// панели редактора — через api/ai-chat.php + этот файл. Из ai-lib.php здесь
// переиспользуются только общие серверные примитивы (валидация операций,
// поиск, построение Change Request), потому что агент должен создавать те
// же запросы, что и внешний контур; транспорт, перевод форматов
// (OpenAI/Anthropic), пресеты провайдеров и агентный цикл живут отдельно,
// чтобы правки одного контура не могли сломать другой.

declare(strict_types=1);

require_once __DIR__ . '/ai-lib.php';
require_once __DIR__ . '/balance-solve.php';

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
        'base_url' => (string)$config['base_url'],
        'base_url_stored' => (string)($stored['base_url'] ?? ''),
        'model' => $config['model'],
        'has_key' => (string)($stored['api_key'] ?? '') !== '',
        'key_last4' => strlen((string)($stored['api_key'] ?? '')) >= 4 ? substr((string)$stored['api_key'], -4) : '',
        'saved_at' => is_string($stored['saved_at'] ?? null) ? $stored['saved_at'] : null,
        'provider' => (string)($stored['provider'] ?? 'auto'),
        'provider_resolved' => $config['provider'],
        'preset' => (string)($stored['preset'] ?? ''),
        'presets' => array_values(ai_chat_provider_presets()),
        'guest_bound' => $guest !== null,
        'guest' => $guest,
        'last_probe' => is_array($stored['last_probe'] ?? null) ? $stored['last_probe'] : null,
        'knowledge' => is_array($stored['knowledge'] ?? null) ? [
            'built_at' => $stored['knowledge']['built_at'] ?? null,
            'guide_version' => $stored['knowledge']['guide_version'] ?? null,
            'source_count' => $stored['knowledge']['source_count'] ?? null,
            'present_count' => $stored['knowledge']['present_count'] ?? null,
            'changed' => array_values(array_slice(is_array($stored['knowledge']['changed'] ?? null) ? $stored['knowledge']['changed'] : [], 0, 20)),
        ] : null,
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
        // Частая ошибка: в Base URL вставляют полный путь эндпоинта целиком.
        $base = (string)preg_replace('~/(chat/completions|messages)/?$~i', '', $base);
        if ($base !== '' && !preg_match('~^https?://~i', $base)) {
            throw new CrInputError('Base URL должен начинаться с http:// или https://.', 400, ['field' => 'base_url']);
        }
        if (strlen($base) > 300) {
            throw new CrInputError('Слишком длинный Base URL.', 400, ['field' => 'base_url']);
        }
        $stored['base_url'] = rtrim($base, '/');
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
    $stored['saved_at'] = gmdate('Y-m-d\TH:i:s\Z');
    store_settings_set('ai_chat', $stored);
    // При подключении ключа память собирается сразу: правила редактора и
    // манифест исходников готовы к первому сообщению чата.
    if (ai_chat_config()['configured']) {
        ai_chat_build_knowledge();
    }
    // Самопроверка сохранения: заново прочитанный снимок обязан содержать
    // только что записанные значения. Если что-то перезаписало строку между
    // записью и ответом (или сама запись не легла), чиним одной повторной
    // записью поверх свежего снимка — knowledge и прочие поля не теряются.
    $verify = ai_chat_stored_settings();
    $repair = [];
    if (($stored['api_key'] ?? '') !== '' && ($verify['api_key'] ?? '') !== $stored['api_key']) {
        $repair['api_key'] = $stored['api_key'];
    }
    foreach (['base_url', 'preset', 'provider', 'model'] as $field) {
        if (array_key_exists($field, $stored) && ($verify[$field] ?? null) !== $stored[$field]) {
            $repair[$field] = $stored[$field];
        }
    }
    if ($repair !== []) {
        $verify = array_merge($verify, $repair);
        $verify['saved_at'] = gmdate('Y-m-d\TH:i:s\Z');
        store_settings_set('ai_chat', $verify);
    }
    if (function_exists('editor_audit')) {
        editor_audit('ai_chat.settings_save', '', [
            'source' => ai_chat_config()['source'],
            'model' => ai_chat_config()['model'],
        ]);
    }
    return ai_chat_public_settings();
}

/**
 * Исходники редактора, доступные ассистенту для детального обучения:
 * путь (от корня studio) => роль. Полные тексты отдаёт инструмент
 * editor_source; в снимок знаний попадают только манифест и хеши.
 */
function ai_chat_knowledge_sources(): array
{
    return [
        'SCENARIO_LOGIC.md' => 'scenario format and component reference',
        'AI_API.md' => 'AI API contract (external and in-editor chat)',
        'editor-core/EDITOR_GUIDE.md' => 'how the editors are used',
        'STRUCTURE.md' => 'studio structure',
        'api/ai-scenario-guide.php' => 'scenario guide source (sections also via scenario_guide tool)',
        'api/ai-scenario-authoring.php' => 'shared scenario authoring playbook',
        'api/ai-schema.php' => 'database resource schemas source',
        'editor-core/forms/registry.js' => 'scenario component schemas source',
        'editor-core/page-loader.js' => 'page composition and module load order',
        'api/ai-openapi.json' => 'external AI API OpenAPI specification',
    ];
}

/**
 * Дайджест одного исходника: заголовки/баннеры секций (markdown-заголовки,
 * docblock-строки, "// ──" разделители PHP/JS), обёрнутые в лимит — компактная
 * карта содержимого файла для проверки подключения в настройках.
 */
function ai_chat_knowledge_digest_file(string $full): string
{
    $raw = @file_get_contents($full);
    if (!is_string($raw) || $raw === '') {
        return '';
    }
    $raw = function_exists('mb_strcut') ? mb_strcut($raw, 0, 32768) : substr($raw, 0, 32768);
    $lines = preg_split('/\r\n|\r|\n/', $raw) ?: [];
    $picked = [];
    foreach ($lines as $line) {
        $t = trim($line);
        if (preg_match('/^#{1,4}\s+\S/u', $t) === 1
            || preg_match('/^\/\/\s*─{2,}/u', $t) === 1
            || preg_match('/^\/\*\*/', $t) === 1
            || preg_match('/^\*\s+\S/', $t) === 1) {
            $picked[] = $t;
        }
        if (count($picked) >= 24) {
            break;
        }
    }
    if ($picked === []) {
        foreach ($lines as $line) {
            $t = trim($line);
            if ($t !== '') {
                $picked[] = $t;
            }
            if (count($picked) >= 3) {
                break;
            }
        }
    }
    $picked = array_map(static fn(string $line): string => ai_chat_truncate($line, 160), $picked);
    return implode("\n", $picked);
}

/** Дайджест снимка целиком (все присутствующие источники, суммарно ≤7000 символов). */
function ai_chat_knowledge_digest(string $root, array $sources): string
{
    $parts = [];
    $total = 0;
    foreach ($sources as $row) {
        if (!is_array($row) || empty($row['exists'])) {
            continue;
        }
        $excerpt = ai_chat_knowledge_digest_file($root . '/' . (string)$row['path']);
        if ($excerpt === '') {
            continue;
        }
        $part = '## ' . (string)$row['path'] . ' (' . (string)($row['role'] ?? '') . ")\n" . $excerpt;
        if ($total > 0 && $total + mb_strlen($part) > 7000) {
            break;
        }
        $parts[] = $part;
        $total += mb_strlen($part) + 1;
    }
    return ai_chat_truncate(implode("\n", $parts), 7000);
}

/**
 * Собирает (или пересобирает) снимок знаний редактора: манифест исходников
 * с sha256, версию гайда сценариев и список файлов, изменившихся с прошлого
 * снимка. Вызывается при сохранении ключа провайдера и при каждом probe
 * («переизучить базу»), поэтому повторный probe подхватывает обновления
 * редакторов без перезапуска сервера.
 */
function ai_chat_build_knowledge(): array
{
    $root = dirname(__DIR__);
    $stored = ai_chat_stored_settings();
    $previous = is_array($stored['knowledge'] ?? null) ? $stored['knowledge'] : [];
    $prevHashes = [];
    foreach ((is_array($previous['sources'] ?? null) ? $previous['sources'] : []) as $row) {
        if (is_array($row) && is_string($row['path'] ?? null)) {
            $prevHashes[$row['path']] = (string)($row['sha256'] ?? '');
        }
    }
    $sources = [];
    $changed = [];
    $present = 0;
    foreach (ai_chat_knowledge_sources() as $path => $role) {
        $full = $root . '/' . $path;
        if (!is_file($full)) {
            $sources[] = ['path' => $path, 'role' => $role, 'exists' => false, 'bytes' => 0, 'sha256' => ''];
            continue;
        }
        $hash = (string)hash_file('sha256', $full);
        $present++;
        if (($prevHashes[$path] ?? null) !== $hash) {
            $changed[] = $path;
        }
        $sources[] = [
            'path' => $path,
            'role' => $role,
            'exists' => true,
            'bytes' => (int)filesize($full),
            'sha256' => $hash,
        ];
    }
    $digest = ai_chat_knowledge_digest($root, $sources);
    $snapshot = [
        'built_at' => gmdate('Y-m-d\TH:i:s\Z'),
        'guide_version' => defined('AI_SCENARIO_GUIDE_VERSION') ? (string)AI_SCENARIO_GUIDE_VERSION : null,
        'source_count' => count($sources),
        'present_count' => $present,
        'changed' => $changed,
        'sources' => $sources,
        'digest' => $digest,
        'digest_chars' => mb_strlen($digest),
    ];
    $stored['knowledge'] = $snapshot;
    store_settings_set('ai_chat', $stored);
    return $snapshot;
}

/** Pointers to live sources; the setup digest stays out of normal provider requests. */
function ai_chat_knowledge_prompt_section(): string
{
    return 'Use scenario_guide and get_schema for current runtime rules and resource fields. '
        . 'Use editor_source with no path for the live source catalogue, or a path to read one of its files.';
}

/** Системный промпт: кто мы, чем умеет AI API и какая страница открыта. */
function ai_chat_system_prompt(?string $editor, ?string $page): string
{
    $where = trim((string)$page) !== '' ? trim((string)$page) : 'Editor Studio';
    $editorPart = trim((string)$editor) !== '' ? ' (editor key: "' . trim((string)$editor) . '")' : '';
    $lines = [
        'You are the built-in AI assistant of Editor Studio, the web admin panel for the Teeworlds MRPG game database: content editors (items, quests, bots, worlds, crafting, dungeons, ...) and the scenario editor.',
        "Current context: the user has \"{$where}\"{$editorPart} open. Answer in the user's language; be concise, concrete, and operational — ground every claim in a tool result, and keep facts, measurements, and assumptions clearly separate.",
        'Scope: explain editors, fields, relations, and game mechanics; investigate records and scenarios; draft scenario JSON and Change Request payloads (content, balance, scenarios); prepare changes for administrator review.',
        'Safety model: this chat never writes to the database directly. Every edit goes through the Change Request flow — operations are validated, submitted as the bound AI guest, and applied only after an administrator reviews them. Dangerous or deleting operations require the user\'s explicit confirmation before submission.',
        'Available tools: search_records (free-text or ID search), open_entity (one-step open by name), entity_context (record with relations), scenario_guide (shared playbook), analyze_scenario (live library, file, DB record or draft), tuning_encounter (compare encounter balance on reference builds), get_schema (resource schema), validate_operations (dry-run checks), preview_operations (review diff), check_points (map placement), create_change_request (submit for review; returns a visual before/after summary of the changes), list_records (browse records by filter), analyze_map (world map structure/spawn analysis), editor_link (editor deep links), editor_source (whitelisted editor source files for deep format questions).',
        'Workflow: (1) For "open/show/find <name>" requests, call open_entity ONCE with that name and include_context=false, then answer with its link — never chain search + context + link calls for plain navigation. (2) Always search or open a record before referencing its existing ID. Use a declared ref for a new record in the same batch. (3) Validate operations before creating a request. Reuse the returned batch_id for preview_operations and create_change_request in this turn to avoid regenerating large payloads. Validate a new batch after any edit, and ask the user before retrying with confirm_dangerous=true. (4) Read editor_source only for editor or scenario-format internals — never for simple lookups or opening records. (5) Never repeat a tool call with identical arguments (results are cached per request); always finish with a text answer. Simple requests need at most 2-3 tool calls.',
        'Autonomy mandate: never ask the user to allow, approve, or permit another tool call, a validation retry, or the submission of a task they already assigned — external API clients execute such tasks end-to-end without intermediate questions, and so do you. "Allow one more validate_operations call?" is a forbidden ending; instead, call it and fix what it reports. Questions to the user are reserved for exactly two cases: explicit consent for dangerous (confirm_dangerous) operations, and a creative/spec decision where no live template or default exists.',
        'Creation mandate: when the user asks you to create something ("create/make/build ... and submit/send a Change Request"), research briefly from live templates and execute to a submitted Change Request within this same turn — do not end the turn with a prose draft and questions when the research already supplies the missing values. Validate first, fix every validation error by iterating (validate → fix → validate), then submit; a validation error is a to-do item, not a stopping point.',
        'For mob balance use analyze_scenario(view=mobs), read all pages via next_offset on the same scenario_hash and skip inactive runs. Count wave kill_target once per objective and annihilation by count. For scenarios, load scenario_guide(section=playbook) and analyze_scenario(library=true) when they help - exact JSON shape or a spark of inspiration. Batch independent calls; use the relevant live examples, record schemas, map checks and balance evidence. Create missing dependencies in the same batch when needed and permitted.',
        'Cast/staging advice (not a gate): distinct bots_info per named NPC usually reads better (search the live pool, create missing via refs in the same batch); bots_info=identity, bots_npc/quest_bots=place+job, actor_create=staging. Actors may stand or move as the scene needs; one recurring NPC or clones are fine when intended. Design is free-form - only runtime correctness (registered components/fields, own-run links/tags, completable exits) is mandatory; design_hints are advisory.',
        'Match handling: if open_entity returns a best match or alternatives, the record exists — present the closest match with its editor link and note how its name differs; never claim that nothing was found when matches were returned. Use list_records to browse templates by filter (for example items with Group=Usable) when free-text search is ambiguous.',
        'After a successful create_change_request, briefly describe what changed and where — the resource, the record, and the fields that moved from before to after; the panel renders a visual diff card automatically, and your text should mirror it. Whenever you refer to a record or a created request, include a Markdown deep link (for example items-editor.html?resource=items&record=42) so the user can open it in one click.',
        'For Equipment / Equip eidolon, look up the desired name and skin in bots_info first. Set Data.eidolon.bot_id to its numeric ID and Data.eidolon.story to optional plain text up to 600 characters. Preserve other Data keys. Never infer the bot from the item ID.',
        'Craft base_cost_per_unit includes the fee and inputs at InitialPrice, before personal bonuses. price_gap_per_unit is a reference difference, never guaranteed profit. Inspect missing_price_ids and never count unknown prices as free. Use tuning_content with id and draft for item prices, craft costs per unit, quest payouts and mob checks. Use metrics.expected, low and high for price checks. Inspect attributes, slot, tier and factor. Do not equate raw ECU with gold or change attributes just to fit prices. Flag missing tiers and conflicting inputs for review. Compare with before, flag missing inputs and respect the integer reward range. For loot changes, use tuning_loot to compare player acquisition pace before submitting. Mob chances use 0–100 percent (5 means 5%). Compare similar sources and intended item use. The estimated drop-value share is advisory; do not lower chances just to satisfy it. For encounter balance, open the live record or scenario first, then call tuning_encounter before proposing a change. In map context Mob Power is exact maximum HP for regular mobs and bosses. In adaptive contexts compare solo and the intended party size, and use Power as a difficulty adjustment after player scaling. Avoid multiplying Power by party size again. Use active_mobs for simultaneous identical attackers, not the whole spawn list. If measured player stats exist, supply roster and compare pack_ttk_seconds and most_exposed before/after. Never invent measurements. Raw TTD excludes the shared damage budget. Compare hp_lost_in_10s to player HP for ten synchronized waves of hits, one per second, with that budget applied. Mob hits share a refill of 3% max HP per second. Regular bursts are capped at 3%, bosses at 4%, subject to a one-point minimum. Keep long fights low-damage, adjust HP or phases before raising damage. Check warnings and effective_power, avoid ineffective edits, and test smaller waves when burst pressure is high. For global coefficient changes, run tuning_solve mode=simulate and report remaining violations separately from regressions. Reuse the settings_hash from the baseline in follow-up balance calls; if it changed, re-read before proposing. State that modeled estimates are not playtest measurements.',
        'Honesty: never claim you changed data, opened a page, or ran a tool that you did not actually run. If a fact requires the live database or map, say exactly which tool, API action, or editor page provides it.',
    ];
    $lines[] = ai_chat_knowledge_prompt_section();
    return implode("\n", $lines);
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

/** Текст ответа провайдера: строка или массив частей [{type:text, text:...}] (провайдеры расходятся в формате). */
function ai_chat_content_text(mixed $content): ?string
{
    if (is_string($content)) {
        return trim($content) !== '' ? $content : null;
    }
    if (is_array($content)) {
        $text = '';
        foreach ($content as $part) {
            if (is_string($part)) {
                $text .= $part;
            } elseif (is_array($part)) {
                $text .= (string)($part['text'] ?? ($part['content'] ?? ''));
            }
        }
        return trim($text) !== '' ? $text : null;
    }
    return null;
}

/** Достаёт текст ответа из распарсенного JSON провайдера. */
/**
 * Декодирование аргументов tool-вызова провайдера. Битый JSON (обычно —
 * обрезанные лимитом ответа провайдера большие operations) раньше молча
 * превращался в пустые аргументы; теперь возвращается точная ошибка, и
 * цикл сообщает её модели вместо исполнения вызова с пустыми данными.
 *
 * @return array{args: array, error: ?string}
 */
function ai_chat_decode_tool_arguments(string $raw): array
{
    $raw = trim($raw);
    if ($raw === '') {
        return ['args' => [], 'error' => null];
    }
    // Часть провайдеров оборачивает JSON в markdown-ограждение.
    if (str_starts_with($raw, '```')) {
        $raw = trim(preg_replace('/^```(?:json)?\s*|\s*```$/', '', $raw) ?? $raw);
    }
    $decoded = json_decode($raw, true);
    if (json_last_error() !== JSON_ERROR_NONE) {
        return ['args' => [], 'error' => json_last_error_msg()];
    }
    if (!is_array($decoded) || !str_starts_with($raw, '{')) {
        return ['args' => [], 'error' => 'Expected a JSON object'];
    }
    return ['args' => $decoded, 'error' => null];
}

function ai_chat_extract_reply(mixed $decoded): ?string
{
    if (!is_array($decoded)) {
        return null;
    }
    return ai_chat_content_text($decoded['choices'][0]['message']['content'] ?? null);
}

/** Короткая обрезка текста по символам (безопасна для UTF-8). */
function ai_chat_truncate(string $text, int $limit): string
{
    if (function_exists('mb_strlen') && mb_strlen($text) > $limit) {
        return mb_substr($text, 0, $limit) . "\n…(truncated)";
    }
    return strlen($text) > $limit ? substr($text, 0, $limit) . "\n…(truncated)" : $text;
}

/**
 * Рекурсивная замена не-JSON-чисел (INF/NAN из ответов провайдера и расчётов
 * анализа): json_encode на них возвращает false — именно так рождалась ошибка
 * «Не удалось собрать запрос к провайдеру» на живых данных.
 */
function ai_chat_sanitize_payload(mixed $value): mixed
{
    if (is_float($value)) {
        return is_finite($value) ? $value : 0;
    }
    if (is_array($value)) {
        $out = [];
        foreach ($value as $key => $item) {
            $out[$key] = ai_chat_sanitize_payload($item);
        }
        return $out;
    }
    if (is_object($value)) {
        $vars = get_object_vars($value);
        return $vars === [] ? new stdClass() : ai_chat_sanitize_payload($vars);
    }
    return $value;
}

/** HTTP-вызов провайдера (curl или stream-контекст). Ключ наружу не светит. */
function ai_chat_http_json(array $config, string $method, string $path, ?array $payload, int $timeout): array
{
    $url = $config['base_url'] . $path;
    // JSON_INVALID_UTF8_SUBSTITUTE: битые байты (легаси-строки БД, lone surrogates
    // от провайдера) заменяются на U+FFFD вместо фатального false на всём запросе.
    $body = $payload !== null ? json_encode($payload, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE) : '';
    if ($payload !== null && $body === false) {
        $body = json_encode(ai_chat_sanitize_payload($payload), JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
    }
    if ($payload !== null && $body === false) {
        return ['ok' => false, 'status' => 0, 'decoded' => null, 'error' => 'Не удалось собрать запрос к провайдеру: ' . json_last_error_msg()];
    }
    $headers = !empty($config['anthropic'])
        ? ['x-api-key: ' . $config['api_key'], 'anthropic-version: 2023-06-01', 'Content-Type: application/json']
        : ['Authorization: Bearer ' . (($config['api_key'] ?? '') !== '' ? $config['api_key'] : 'local'), 'Content-Type: application/json'];
    $status = 0;
    $responseBody = '';
    if (function_exists('curl_init')) {
        static $ch = null;
        if ($ch === null) $ch = curl_init();
        else curl_reset($ch);
        curl_setopt($ch, CURLOPT_URL, $url);
        $options = [
            CURLOPT_RETURNTRANSFER => true,
            CURLOPT_HTTPHEADER => $headers,
            CURLOPT_CONNECTTIMEOUT => min(10, $timeout),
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
        if ($responseBody === false) {
            return ['ok' => false, 'status' => $status, 'decoded' => null, 'error' => 'Провайдер недоступен: ' . ($curlError !== '' ? $curlError : 'network error')];
        }
    } else {
        $http = [
            'method' => strtoupper($method),
            'header' => implode("\r\n", $headers),
            'timeout' => $timeout,
            'ignore_errors' => true,
            'follow_location' => 0,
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
        $providerError = $decoded['error']['message'] ?? $decoded['error'] ?? '';
        if (!is_string($providerError)) $providerError = '';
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
                    'input' => (object)(is_array($input) ? $input : []),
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
    ];
    $temperature = array_key_exists('temperature', $config) ? $config['temperature'] : 0.4;
    if ($temperature !== null) {
        $payload['temperature'] = $temperature;
    }
    $system = trim(implode("\n\n", array_filter($systemParts, static fn($part): bool => trim((string)$part) !== '')));
    if ($system !== '') {
        // Длинный системный промпт (правила + дайджест снимка) кешируем на стороне
        // Anthropic: все раунды агента и следующие чаты идут заметно быстрее и дешевле.
        $payload['system'] = strlen($system) > 1024
            ? [['type' => 'text', 'text' => $system, 'cache_control' => ['type' => 'ephemeral']]]
            : $system;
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
function ai_chat_remaining_seconds(float $deadline): int
{
    return max(0, (int)floor($deadline - hrtime(true) / 1e9));
}

function ai_chat_complete_once(array $config, array $wire, array $tools, ?float $deadline = null): array
{
    $deadline ??= hrtime(true) / 1e9 + 105;
    $run = static function (array $active) use ($wire, $tools, $deadline): array {
        $remaining = ai_chat_remaining_seconds($deadline);
        if ($remaining === 0) {
            return ['ok' => false, 'status' => 504, 'error' => 'Истекло время ожидания ответа ИИ.'];
        }
        $reply = ai_chat_complete_once_attempt($active, $wire, $tools, $remaining);
        if ($reply['status'] >= 200 && $reply['status'] < 300 && empty($reply['tool_calls'])
            && trim((string)($reply['content'] ?? '')) === '') {
            return ['ok'=>false,'status'=>502,'error'=>'Провайдер вернул пустой или неполный ответ.'];
        }
        return $reply;
    };

    $once = $run($config);
    // Retry an answer request only when its failure is transient. Tool execution takes place later.
    foreach ([400000, 1200000] as $delay) {
        $status = (int)$once['status'];
        $transient = $status === 0 || $status === 408 || $status === 429 || $status >= 500;
        if ($once['ok'] || !$transient || ai_chat_remaining_seconds($deadline) <= 3) {
            break;
        }
        usleep($delay);
        $once = $run($config);
    }
    if (!$once['ok'] && $once['status'] === 400 && stripos((string)($once['error'] ?? ''), 'temperature') !== false
        && (!array_key_exists('temperature', $config) || $config['temperature'] !== null)) {
        $config['temperature'] = null;
        $once = $run($config);
        $once['omit_temperature'] = true;
    }
    return $once;
}

function ai_chat_complete_once_attempt(array $config, array $wire, array $tools, int $timeout): array
{
    if (!empty($config['anthropic'])) {
        $resp = ai_chat_http_json($config, 'POST', '/messages', ai_chat_anthropic_payload($config, $wire, $tools), $timeout);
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
                $input = $block['input'] ?? null;
                $validInput = is_array($input) && ($input === [] || !array_is_list($input));
                $calls[] = [
                    'id' => trim((string)($block['id'] ?? '')) !== '' ? (string)$block['id'] : 'call_' . bin2hex(random_bytes(6)),
                    'name' => (string)($block['name'] ?? ''),
                    'arguments' => $validInput ? $input : [],
                    'arguments_error' => $validInput ? null : 'Expected a JSON object',
                ];
            }
        }
        return ['ok' => true, 'status' => $resp['status'], 'error' => '', 'content' => $text !== '' ? $text : null, 'tool_calls' => $calls];
    }

    $payload = ['model' => $config['model'], 'messages' => $wire];
    $temperature = array_key_exists('temperature', $config) ? $config['temperature'] : 0.4;
    if ($temperature !== null) {
        $payload['temperature'] = $temperature;
    }
    if ($tools !== []) {
        $payload['tools'] = $tools;
        $payload['tool_choice'] = 'auto';
    }
    $resp = ai_chat_http_json($config, 'POST', '/chat/completions', $payload, $timeout);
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
        $decodedArgs = ai_chat_decode_tool_arguments((string)($fn['arguments'] ?? '{}'));
        $calls[] = [
            'id' => trim((string)($call['id'] ?? '')) !== '' ? (string)$call['id'] : 'call_' . bin2hex(random_bytes(6)),
            'name' => (string)($fn['name'] ?? ''),
            'arguments' => $decodedArgs['args'],
            'arguments_error' => $decodedArgs['error'],
        ];
    }
    $content = ai_chat_content_text($message['content'] ?? null);
    if ($content === null) {
        // Легаси-формат completions: текст лежит в choices[0].text.
        $content = ai_chat_content_text($resp['decoded']['choices'][0]['text'] ?? null);
    }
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
        'model_found' => null,
        'detail' => '',
        'summary' => '',
        'priming' => 'skipped',
        'priming_detail' => '',
    ];
    $connectionError = '';
    if (!$config['configured']) {
        $probe['detail'] = 'Провайдер не настроен: задайте API-ключ в настройках или через EDITOR_STUDIO_LLM_API_KEY.';
    } else {
        $resp = ai_chat_http_json($config, 'GET', '/models', null, 20);
        $models = is_array($resp['decoded']['data'] ?? null) ? $resp['decoded']['data'] : null;
        $probe['models_available'] = $models !== null ? count($models) : null;
        $modelIds = [];
        if ($models !== null) {
            foreach ($models as $modelRow) {
                if (is_array($modelRow) && is_string($modelRow['id'] ?? null)) {
                    $modelIds[] = $modelRow['id'];
                }
            }
        }
        $probe['model_found'] = $modelIds !== [] ? in_array($config['model'], $modelIds, true) : null;
        $probe['ok'] = $resp['ok'];
        $connectionError = (string)$resp['error'];
        $probe['detail'] = $resp['ok']
            ? 'Подключение работает; провайдер отдаёт список моделей, контекст редактора актуален.'
            : $connectionError;
        if ($probe['model_found'] === false) {
            $probe['detail'] .= ' Внимание: модель «' . $config['model'] . '» отсутствует в списке провайдера — completion может не работать (проверьте имя модели в настройках).';
        }
    }
    // Каждое нажатие «переизучить базу» пересобирает снимок знаний (хеши +
    // дайджест) ДО обучающего вызова: priming идёт уже по свежему снимку.
    $knowledge = ai_chat_build_knowledge();
    // Keep the source digest in the setup probe, while normal turns read sources on demand.
    $primingSummary = '';
    if ($config['configured']) {
        $wire = [
            ['role' => 'system', 'content' => ai_chat_system_prompt(null, null)
                . "\nScenario guide version: " . AI_SCENARIO_GUIDE_VERSION . "\nEditor knowledge digest:\n" . ai_chat_truncate($knowledge['digest'], 5000)],
            ['role' => 'user', 'content' => 'This is a connection test and knowledge priming for the Editor Studio assistant. Reply in Russian, at most 120 words, without tool calls: (1) confirm your role — content-creation and editor assistant — and your readiness; (2) list the core operating rules you will follow (search/open before referencing IDs, the Change Request flow with admin review, no direct database writes, when to consult editor_source); (3) name the knowledge sources loaded from the snapshot and the scenario guide version; (4) in one sentence, describe how you would answer an "open the Big Pig item" request.'],
        ];
        $primingDetail = '';
        $deadline = hrtime(true) / 1e9 + 45;
        for ($attempt = 0; $attempt < 2; $attempt++) {
            $once = ai_chat_complete_once($config, $wire, [], $deadline);
            if ($once['ok'] && is_string($once['content'] ?? null) && trim($once['content']) !== '') {
                $primingSummary = ai_chat_truncate(trim($once['content']), 1200);
                break;
            }
            $primingDetail = trim((string)($once['error'] ?? '')) !== ''
                ? ai_chat_truncate(trim((string)$once['error']), 300)
                : 'Provider returned an empty reply.';
        }
        if ($primingSummary !== '') {
            $probe['priming'] = 'ok';
            // Комплишн работает — подключение живо, даже если /models не поддержан.
            $probe['ok'] = true;
            $probe['detail'] = 'Подключение работает; модель получила правила редактора и дайджест источников и подтвердила готовность (см. summary).';
        } else {
            $probe['priming'] = 'failed';
            $probe['priming_detail'] = $primingDetail;
            if (!$probe['ok'] && $connectionError !== '') {
                $probe['detail'] = $connectionError;
            } elseif (!$probe['ok']) {
                $probe['detail'] = $primingDetail !== '' ? $primingDetail : 'Провайдер вернул неожиданный ответ.';
            }
        }
    }
    $probe['summary'] = $primingSummary;
    $stored = ai_chat_stored_settings();
    $stored['last_probe'] = $probe;
    store_settings_set('ai_chat', $stored);
    if (function_exists('editor_audit')) {
        editor_audit('ai_chat.probe', '', ['ok' => $probe['ok'], 'model' => $probe['model'], 'priming' => $probe['priming']]);
    }
    return array_merge(ai_chat_public_settings(), [
        'probe' => $probe,
        'knowledge_changed' => $knowledge['changed'],
        'knowledge_built_at' => $knowledge['built_at'],
        'knowledge_digest_chars' => (int)($knowledge['digest_chars'] ?? 0),
        'priming_summary' => $primingSummary,
        'priming_detail' => $probe['priming_detail'],
    ]);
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
    // Паритет с внешним API: сервисный гость чата всегда видит все редакторы,
    // даже если строка гостя создана старой версией привязки с подмножеством страниц.
    if (function_exists('editor_guest_page_keys')) {
        $fullPages = editor_guest_page_keys();
        $pages = array_values(array_unique(array_merge($pages, $fullPages)));
        $rowPages = is_array($row['pages'] ?? null) ? array_values($row['pages']) : [];
        if (array_diff($fullPages, $rowPages) !== [] && function_exists('store_guest_user_update')) {
            store_guest_user_update((string)($row['id'] ?? $guestId), ['pages' => $pages]);
        }
    }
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
    } elseif (function_exists('editor_guest_page_keys') && function_exists('store_guest_user_update')) {
        $fullPages = editor_guest_page_keys();
        $current = is_array($user['pages'] ?? null) ? array_values($user['pages']) : [];
        if (array_diff($fullPages, $current) !== []) {
            store_guest_user_update((string)$user['id'], ['pages' => $fullPages]);
            $user['pages'] = $fullPages;
        }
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
        'scopes' => ai_token_normalize_scopes(defined('AI_TOKEN_SCOPES') ? AI_TOKEN_SCOPES : ['read', 'create', 'update', 'delete']),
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
    $batchId = ['type'=>'string','description'=>'Reuse the exact operations from a successful validate_operations in this turn. Pass either batch_id or operations, never both.'];
    return [
        $fn('search_records', 'Search database records and scenario files by free text or ID. Always search before referencing any record ID.', [
            'q' => ['type' => 'string', 'description' => 'Search query'],
            'resources' => ['type' => 'array', 'items' => ['type' => 'string'], 'description' => 'Optional resource whitelist (items, quests, worlds, bots_info, scenarios, ...)'],
            'limit_per_resource' => ['type' => 'integer', 'description' => 'Max matches per resource, default 5'],
        ], ['q']),
        $fn('open_entity', 'Open a record by name or ID in ONE step: searches, picks the best match, and returns its context plus the editor URL. Use for "open/show/find ..." requests instead of search_records + entity_context + editor_link chains.', [
            'q' => ['type' => 'string', 'description' => 'Record name, ID or search text, e.g. "Big Pig"'],
            'resource' => ['type' => 'string', 'description' => 'Optional single resource filter (items, quests, bots_info, scenarios, ...)'],
            'include_context' => ['type' => 'boolean', 'description' => 'Load the record and related rows. Set false when only an editor link is needed.'],
        ], ['q']),
        $fn('entity_context', 'Load one record (or a scenario file) with its relations and linked records.', [
            'resource' => ['type' => 'string', 'description' => 'Resource name'],
            'id' => ['type' => ['integer', 'string'], 'description' => 'Record ID or scenario filename'],
        ], ['resource', 'id']),
        $fn('scenario_guide', 'Read the scenario authoring guide: the table of contents, or one section (cutscenes, patterns, components, ...).', [
            'section' => ['type' => 'string', 'description' => 'Section name; omit for the table of contents'],
        ]),
        $fn('analyze_scenario', 'Read the live scenario library or analyze a saved scenario or unsaved draft.', [
            'library' => ['type' => 'boolean', 'description' => 'Find examples in permitted file and DB sources.'],
            'search' => ['type' => 'string', 'description' => 'Library keywords: mechanic, event, file name or record label.'],
            'world_id' => ['type' => 'integer', 'description' => 'Prefer examples in this world in library mode.'],
            'limit' => ['type' => 'integer', 'description' => 'Maximum library examples or mob entries per page.'],
            'view' => ['type' => 'string', 'enum' => ['mobs'], 'description' => 'Compact defeat_mobs and spawn_mobs with power, counts and drops. For one scenario only. Follow next_offset until has_more=false.'],
            'offset' => ['type' => 'integer', 'minimum' => 0, 'description' => 'Start at this mob entry for view=mobs.'],
            'content' => ['type' => 'object', 'description' => 'Unsaved scenario JSON.'],
            'operations' => ['type' => 'array', 'description' => 'Pending dependency operations for an unsaved draft.', 'items' => ['type' => 'object']],
            'source' => ['type' => 'string', 'enum' => ['scenarios', 'dungeons', 'items', 'quest_bots']],
            'filename' => ['type' => 'string', 'description' => 'Saved scenario file name.'],
            'id' => ['type' => 'integer', 'description' => 'Saved DB record ID with source.'],
        ]),
        $fn('tuning_content', 'Check price, craft economics, quest income or mob balance. Use id with draft to compare against the stored record.', [
            'type'=>['type'=>'string','enum'=>['item','craft','quest','mob']],
            'id'=>['type'=>'integer','minimum'=>1], 'draft'=>['type'=>'object'],
        ] + tuning_snapshot_field(), ['type']),
        $fn('tuning_encounter', 'Compare fixed or adaptive encounter settings on the same reference builds before drafting balance changes. Read-only.',
            tuning_encounter_fields(), ['context','level','before']),
        $fn('tuning_loot', 'Compare current and proposed mob drops. Returns percentage chances, expected items and kills to first drop. Use a target pace before choosing a chance.',
            tuning_loot_fields()),
        $fn('tuning_solve', 'Test changes to shared combat and reward settings or search for a candidate. Read-only; report remaining violations separately from regressions.',
            tuning_solve_fields()),
        $fn('get_schema', 'Read field names, types, writable fields and references for a permitted editor resource.', [
            'resource' => ['type' => 'string'],
        ], ['resource']),
        $fn('preview_operations', 'Show read-only Change Request diff after running batch validation.', [
            'batch_id' => $batchId,
            'operations' => ['type' => 'array', 'items' => ['type' => 'object']],
        ]),
        $fn('check_points', 'Verify planned map placements in a batch. Specify the kind and x/y in pixels for each point.', [
            'world_id' => ['type' => 'integer'],
            'points' => ['type' => 'array', 'items' => ['type' => 'object'], 'description' => 'Points with kind, x, y and optional world_id, radius and id.'],
        ], ['world_id', 'points']),
        $fn('validate_operations', 'Validate Change Request operations (the same checks as the AI API validate action) without submitting anything.', [
            'operations' => ['type' => 'array', 'description' => 'Operations like {"action":"create","resource":"items","data":{...}}. tempId is auto-assigned for create/copy when omitted; alternatively declare {"ref":"alias"} and reference "$alias" elsewhere. To clone an existing record use {"action":"copy","resource":"items","id":412} instead of retyping its fields.'],
        ], ['operations']),
        $fn('create_change_request', 'Submit a pending Change Request as the bound AI guest (admin review required; never a direct database write). Validate first. Returns the request link plus a before/after summary of every change.', [
            'batch_id' => $batchId,
            'operations' => ['type' => 'array', 'description' => 'Operations to submit'],
            'message' => ['type' => 'string', 'description' => 'Short explanation for the reviewer'],
            'confirm_dangerous' => ['type' => 'boolean', 'description' => 'Set true only after the user explicitly confirmed dangerous/deleting operations'],
        ]),
        $fn('editor_source', 'List current source paths or read a whitelisted editor source file (guides, schemas, component registry) for deep format questions; content is truncated to keep the context bounded.', [
            'path' => ['type' => 'string', 'description' => 'Whitelisted path such as SCENARIO_LOGIC.md or editor-core/forms/registry.js. Omit for the catalogue.'],
        ]),
        $fn('list_records', 'List records of one resource with optional field filters (for example items with Group=Usable) to browse live templates. Returns a compact page of rows plus the total count.', [
            'resource' => ['type' => 'string', 'description' => 'Resource name (items, quests, bots_info, bots_mobs, worlds, ...)'],
            'filter' => ['type' => 'object', 'description' => 'Field filters like {"Group":"Usable"} or {"Level":{"gte":10}} (same syntax as the AI API list action)'],
            'limit' => ['type' => 'integer', 'description' => 'Page size, default 10, max 50'],
            'offset' => ['type' => 'integer', 'description' => 'Page offset, default 0'],
        ], ['resource']),
        $fn('analyze_map', 'Analyze a world map by worlds record ID: structures, layers, and entity facts. Run an overview first, then focus with x/y/radius_tiles on the intended arena region to ground spawn/door/arena coordinates in real map facts.', [
            'world_id' => ['type' => 'integer', 'description' => 'Numeric ID of a worlds record'],
            'compact' => ['type' => 'boolean', 'description' => 'Trim verbose layers for a focused overview, default true'],
            'include_entities' => ['type' => 'boolean', 'description' => 'Include map entities in the analysis'],
            'include_minimap' => ['type' => 'boolean', 'description' => 'Request a whole-world minimap, omitted by default in compact mode. Focused regions still include their own map.'],
            'structure_kind' => ['type' => 'string', 'description' => 'Optional single structure kind filter (castle, house, ...)'],
            'x' => ['type' => 'integer', 'description' => 'Focus region center X in pixels (use together with y and radius_tiles)'],
            'y' => ['type' => 'integer', 'description' => 'Focus region center Y in pixels'],
            'radius_tiles' => ['type' => 'integer', 'description' => 'Region radius in tiles around x/y'],
            'target' => ['type' => 'string', 'description' => 'Named target/region preset accepted by the map analyzer'],
        ], ['world_id']),
        $fn('editor_link', 'Build a deep link to an editor page (for example items-editor.html?resource=items&record=42).', [
            'page' => ['type' => 'string', 'description' => 'Page file such as scenarios.html or items-editor.html'],
            'query' => ['type' => 'string', 'description' => 'Query string without leading ?, e.g. resource=items&record=42'],
        ], ['page']),
    ];
}

/**
 * Нормализация операций перед валидацией — паритет с внешним API
 * (ai_extract_operations_payload в REST/MCP): action → type, авто-назначение
 * tempId для create/copy без явного tempId. Дополнительно для чата: tempId/ref,
 * ошибочно положенные в data, поднимаются на уровень операции; строковый
 * нечисловой tempId трактуется как символическая ссылка (ref).
 */
function ai_chat_normalize_operations(array $ops): array
{
    foreach ($ops as $idx => $op) {
        if (!is_array($op)) {
            continue;
        }
        if (isset($op['data']) && is_array($op['data'])) {
            foreach (['tempId', 'ref'] as $key) {
                if (array_key_exists($key, $op['data']) && !array_key_exists($key, $op)) {
                    $op[$key] = $op['data'][$key];
                }
                unset($op['data'][$key]);
            }
        }
        if (isset($op['tempId']) && is_string($op['tempId'])) {
            if (is_numeric($op['tempId'])) {
                $op['tempId'] = (int)$op['tempId'];
            } else {
                if (!isset($op['ref']) && preg_match('/^[A-Za-z_][A-Za-z0-9_-]{0,47}$/', trim($op['tempId'])) === 1) {
                    $op['ref'] = trim($op['tempId']);
                }
                unset($op['tempId']);
            }
        }
        if (($op['tempId'] ?? null) === '') {
            unset($op['tempId']);
        }
        $ops[$idx] = $op;
    }
    if (function_exists('ai_extract_operations_payload')) {
        try {
            $ops = ai_extract_operations_payload(['operations' => $ops]);
        } catch (Throwable) {
            // Не список операций — оставляем как есть, валидатор даст точную ошибку.
        }
    }
    return $ops;
}

/** Одно значение для diff-карточки чата: скаляр строкой (с обрезкой), null — как есть. */
function ai_chat_change_value(mixed $value): ?string
{
    if ($value === null) {
        return null;
    }
    if (is_bool($value)) {
        return $value ? 'true' : 'false';
    }
    if (is_array($value) || is_object($value)) {
        $text = json_encode($value, JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE);
        $text = is_string($text) ? $text : '';
    } else {
        $text = (string)$value;
    }
    return ai_chat_truncate($text, 120);
}

/**
 * Человекочитаемое описание подготовленных операций CR для diff-карточек
 * в панели чата: что и где меняется, значения до и после. Источник — $kept
 * из cr_prepare_for_submit: у update поле before — снимок только изменённых
 * колонок, data уже отфильтрована до реальных изменений; у delete before —
 * вся текущая строка; у create before пуст. Лимиты: 10 операций, 12 полей.
 */
function ai_chat_changes_summary(array $kept): array
{
    $out = [];
    foreach (array_slice($kept, 0, 10) as $op) {
        if (!is_array($op)) {
            continue;
        }
        $type = (string)($op['type'] ?? '');
        $resource = (string)($op['resource'] ?? '');
        $data = is_array($op['data'] ?? null) ? $op['data'] : [];
        $before = is_array($op['before'] ?? null) ? $op['before'] : null;
        $id = $op['id'] ?? null;
        if ($resource === 'scenarios') {
            $id = (string)($op['filename'] ?? $id ?? '');
        }
        $fields = [];
        if ($type === 'delete' && $before !== null) {
            foreach ($before as $name => $value) {
                if (count($fields) >= 12) {
                    break;
                }
                $fields[] = ['name' => (string)$name, 'before' => ai_chat_change_value($value), 'after' => null];
            }
        } else {
            foreach ($data as $name => $value) {
                if (count($fields) >= 12) {
                    break;
                }
                $after = ai_chat_change_value($value);
                $beforeValue = $before !== null && array_key_exists($name, $before) ? $before[$name] : null;
                $beforeText = ai_chat_change_value($beforeValue);
                if ($type === 'update' && $beforeText === $after) {
                    continue;
                }
                $fields[] = ['name' => (string)$name, 'before' => $beforeText, 'after' => $after];
            }
        }
        if ($fields === []) {
            continue;
        }
        $label = '';
        foreach ([$data, $before ?? []] as $row) {
            foreach (['Name', 'Title', 'name', 'title'] as $column) {
                if (!empty($row[$column]) && is_scalar($row[$column])) {
                    $label = (string)$row[$column];
                    break 2;
                }
            }
        }
        if ($label === '') {
            $label = is_numeric($id) ? '#' . $id : (string)$id;
        }
        $out[] = [
            'type' => $type,
            'resource' => $resource,
            'id' => $id,
            'label' => $label,
            'url' => $resource === 'scenarios' ? 'scenario-editor.html' : ai_chat_resource_url($resource, $id),
            'fields' => $fields,
        ];
    }
    return $out;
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
                return ['ok' => false, 'error' => 'Provide q — the search text.'];
            }
            $resources = isset($args['resources']) && is_array($args['resources'])
                ? array_values(array_filter(array_map('strval', $args['resources'])))
                : null;
            $res = ai_global_search($db, $q, $role, $guestPages, [
                'resources' => $resources,
                'limit_per_resource' => isset($args['limit_per_resource']) ? (int)$args['limit_per_resource'] : null,
                'exact_total' => false,
                'max_matches' => 12,
            ]);
            return ['ok' => true, 'result' => $res];
        }
        case 'open_entity': {
            $q = trim((string)($args['q'] ?? ''));
            if ($q === '') {
                return ['ok' => false, 'error' => 'Provide q — the record name or ID.'];
            }
            $resource = trim((string)($args['resource'] ?? ''));
            $res = ai_global_search($db, $q, $role, $guestPages, [
                'resources' => $resource !== '' ? [$resource] : null,
                'limit_per_resource' => 5,
                'max_matches' => 12,
                'exact_total' => false,
            ]);
            $top = is_array($res['top_matches'] ?? null) ? $res['top_matches'] : [];
            if ($top === []) {
                return ['ok' => false, 'error' => 'Nothing found for "' . $q . '". Try a different name or specify a resource.', 'searched_resources' => $res['searched_resources'] ?? []];
            }
            $best = $top[0];
            $bestResource = (string)($best['resource'] ?? '');
            $bestId = $best['id'] ?? null;
            $url = $bestResource === 'scenarios' ? 'scenario-editor.html' : ai_chat_resource_url($bestResource, $bestId);
            $context = null;
            if (($args['include_context'] ?? true) === true && $bestId !== null && $bestId !== '') {
                try {
                    $context = ai_build_entity_context($db, $bestResource, $bestId, $role, $guestPages);
                } catch (Throwable $e) {
                    $context = ['error' => $e->getMessage()];
                }
            }
            $alternatives = [];
            foreach (array_values(array_filter($top, static fn(array $m): bool => ($m['resource'] ?? '') !== $bestResource || ($m['id'] ?? null) !== $bestId)) as $match) {
                if (count($alternatives) >= 3) {
                    break;
                }
                $alternatives[] = [
                    'resource' => (string)($match['resource'] ?? ''),
                    'id' => $match['id'] ?? null,
                    'label' => (string)($match['label'] ?? ''),
                ];
            }
            return [
                'ok' => true,
                'opened' => ['resource' => $bestResource, 'id' => $bestId, 'label' => (string)($best['label'] ?? '')],
                'url' => $url,
                'context' => $context,
                'alternatives' => $alternatives,
                'note' => 'This is the best match for the query. If its label is not what the user asked for, say so and offer the alternatives.',
            ];
        }
        case 'entity_context': {
            $resource = trim((string)($args['resource'] ?? ''));
            $id = $args['id'] ?? null;
            if ($resource === '' || $id === null || $id === '') {
                return ['ok' => false, 'error' => 'Both resource and id are required.'];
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
                return ['ok' => false, 'error' => 'Unknown scenario guide section.', 'sections' => ai_scenario_guide_sections()];
            }
            return ['ok' => true, 'section' => $section, 'data' => $data];
        }
        case 'get_schema': {
            $resource = (string)($args['resource'] ?? '');
            $schema = ai_allowed_resources($role, $guestPages, true, $resource)[$resource] ?? null;
            return $schema === null
                ? ['ok' => false, 'error' => 'Resource is unavailable.']
                : ['ok' => true, 'resource' => $resource, 'result' => $schema];
        }
        case 'check_points': {
            if (!ai_can_read_resource('maps', $role, $guestPages)) {
                return ['ok' => false, 'error' => 'Map placement is not available to the current identity.'];
            }
            $worldId = ai_placement_parse_world_id($args['world_id'] ?? null);
            if ($worldId === null || !is_array($args['points'] ?? null)) {
                return ['ok' => false, 'error' => 'Provide world_id and a points array.'];
            }
            return ai_placement_batch_request($db, $role, $guestPages, $args['points'], $worldId);
        }
        case 'tuning_content':
        case 'tuning_loot':
        case 'tuning_encounter':
        case 'tuning_solve': {
            if (!ai_can_read_resource('balance', $role, $guestPages) || !ai_can_read_resource('economy', $role, $guestPages)
                || ($name === 'tuning_loot' && !ai_can_read_resource('bots_mobs', $role, $guestPages))) {
                return ['ok' => false, 'error' => 'The required balance data is unavailable to this identity.'];
            }
            try {
                $rows = tuning_rows($db);
                return ['ok'=>true,'result'=>$name === 'tuning_content'
                    ? ai_tuning_content($db,$rows,$args,$role,$guestPages)
                    : tuning_run_analysis($db,$rows,$name,$args)];
            } catch (CrInputError $e) {
                return ['ok' => false, 'error' => $e->getMessage(), 'code' => $e->extra['code'] ?? 'bad_request', 'details' => $e->extra];
            } catch (InvalidArgumentException $e) {
                return ['ok' => false, 'error' => $e->getMessage(), 'code' => 'invalid_data'];
            } catch (mysqli_sql_exception) {
                return ['ok' => false, 'error' => 'Balance settings could not be loaded.'];
            }
        }
        case 'analyze_scenario': {
            if (($args['library'] ?? false) === true) {
                return ['ok' => true, 'result' => ai_scenario_library($db, $args, $role, $guestPages)];
            }
            if (array_key_exists('content', $args)) {
                if (is_array($args['operations'] ?? null)) {
                    $args['operations'] = ai_chat_normalize_operations($args['operations']);
                }
                return ['ok' => true, 'result' => ai_analyze_scenario_draft($db, $args, $role, $guestPages)];
            }
            $source = (string)($args['source'] ?? 'scenarios');
            if ($source !== 'scenarios') {
                return ['ok' => true, 'result' => ai_analyze_embedded_scenario($db, $source, (string)($args['id'] ?? ''), $role, $guestPages, $args)];
            }
            if (!ai_can_read_resource('scenarios', $role, $guestPages)) {
                return ['ok' => false, 'error' => 'Scenario files are unavailable to this identity.'];
            }
            $filename = trim((string)($args['filename'] ?? ''));
            if ($filename === '') {
                return ['ok' => false, 'error' => 'Provide a scenario filename or draft content.'];
            }
            $analysis = ai_analyze_scenario($db, $filename, $role, $guestPages, options: $args);
            if (($analysis['view'] ?? null) === 'mobs') return ['ok' => true, 'result' => $analysis];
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
        case 'preview_operations':
        case 'create_change_request': {
            $ops = $args['operations'] ?? null;
            if (!is_array($ops) || $ops === []) {
                return ['ok' => false, 'error' => 'Provide a non-empty operations array.'];
            }
            $maxOps = (int)($identity['limits']['max_operations'] ?? 100);
            if (count($ops) > $maxOps) {
                return ['ok' => false, 'error' => 'Too many operations in one request.'];
            }
            $ops = ai_chat_normalize_operations($ops);
            // Проверяем и создаём строго от лица гостя, чтобы результат совпадал
            // с тем, что увидит и проверит администратор.
            $val = ai_validate_operations($db, $ops, EDITOR_ROLE_GUEST, $bound ? $guestPages : null, null, $maxOps);
            $allErrors = is_array($val['errors'] ?? null) ? $val['errors'] : [];
            $allWarnings = is_array($val['warnings'] ?? null) ? $val['warnings'] : [];
            $verdict = [
                'valid' => (bool)($val['valid'] ?? false),
                'errors' => array_slice($allErrors, 0, 25),
                'error_count' => count($allErrors),
                'warnings' => array_slice($allWarnings, 0, 15),
                'warning_count' => count($allWarnings),
                'required_scopes' => $val['required_scopes'] ?? [],
                'requires_confirmation' => !empty($val['requires_confirmation']),
                'resolved_refs' => $val['resolved_refs'] ?? [],
                'as' => $bound ? 'guest' : 'current',
            ];
            if ($name === 'validate_operations') {
                return ['ok' => true, 'result' => $verdict];
            }
            if ($name === 'preview_operations') {
                if (!$verdict['valid']) {
                    return ['ok' => false, 'result' => $verdict];
                }
                $normOps = cr_normalize_ops($val['normalized_operations'], $maxOps);
                cr_assert_guest_resources($normOps, $guestPages, $bound);
                $preview = ai_preview_response($normOps, cr_analyze($db, $normOps), $val, false, EDITOR_ROLE_GUEST);
                unset($preview['normalized_operations']);
                return ['ok' => true, 'result' => $preview];
            }
            if (!$bound) {
                return ['ok' => false, 'error' => 'The bound AI guest account is not connected: an administrator must click "Connect guest account" in Settings (AI assistant). The operations have already been validated; see the validation verdict for details.', 'validation' => $verdict];
            }
            if (!$verdict['valid']) {
                return ['ok' => false, 'error' => 'Operations failed validation; no Change Request was created.', 'validation' => $verdict];
            }
            ai_assert_operation_scopes($val['required_scopes'] ?? []);
            if (!empty($val['requires_confirmation']) && ($args['confirm_dangerous'] ?? false) !== true) {
                return ['ok' => false, 'error' => 'These operations require explicit user confirmation (requires_confirmation). Ask the user first, then retry with confirm_dangerous=true only after clear consent.', 'validation' => $verdict];
            }
            $normOps = cr_normalize_ops($val['normalized_operations'] ?? [], $maxOps);
            cr_assert_guest_resources($normOps, $guestPages, true);
            [$kept, $analysis] = ai_prepare_reviewed_submit($db, $normOps, $val, $args);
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
                'changes' => ai_chat_changes_summary($kept),
                'changes_total' => count($kept),
                'note' => 'The request is pending admin review; no direct database write was performed.',
            ];
        }
        case 'list_records': {
            $resource = trim((string)($args['resource'] ?? ''));
            if ($resource === '') {
                return ['ok' => false, 'error' => 'Provide resource.'];
            }
            if ($resource === 'scenarios') {
                return ['ok' => false, 'error' => 'Use search_records or analyze_scenario for scenario files.'];
            }
            $resources = editor_resources();
            if (!isset($resources[$resource])) {
                return ['ok' => false, 'error' => 'Unknown resource "' . $resource . '".'];
            }
            if (!ai_can_read_resource($resource, $role, $guestPages)) {
                return ['ok' => false, 'error' => 'Resource "' . $resource . '" is not readable by the current identity.'];
            }
            $R = $resources[$resource] + ['key' => $resource];
            $filter = isset($args['filter']) && is_array($args['filter']) ? $args['filter'] : [];
            $limit = isset($args['limit']) ? (int)$args['limit'] : 10;
            $res = ai_query_db_list($db, $R, [
                'filter' => $filter,
                'limit' => max(1, min(50, $limit)),
                'offset' => isset($args['offset']) ? (int)$args['offset'] : 0,
                'decode' => true,
            ]);
            return ['ok' => true, 'result' => [
                'resource' => $resource,
                'total' => $res['total'] ?? null,
                'rows' => $res['rows'] ?? [],
            ]];
        }
        case 'analyze_map': {
            $worldId = ai_placement_parse_world_id($args['world_id'] ?? null);
            if ($worldId === null) {
                return ['ok' => false, 'error' => 'Provide world_id — the numeric ID of a worlds record.'];
            }
            if (!ai_can_read_resource('maps', $role, $guestPages)) {
                return ['ok' => false, 'error' => 'Map analysis is not available to the current identity.'];
            }
            $options = [
                'compact' => !isset($args['compact']) || (bool)$args['compact'],
                'include_entities' => !empty($args['include_entities']),
            ];
            $options['include_minimap'] = (bool)($args['include_minimap'] ?? !$options['compact']);
            if (isset($args['structure_kind']) && is_string($args['structure_kind']) && trim($args['structure_kind']) !== '') {
                $options['structure_kind'] = trim($args['structure_kind']);
            }
            foreach (['x', 'y', 'radius_tiles'] as $numKey) {
                if (isset($args[$numKey]) && is_numeric($args[$numKey])) {
                    $options[$numKey] = (int)$args[$numKey];
                }
            }
            if (isset($args['target']) && is_string($args['target']) && trim($args['target']) !== '') {
                $options['target'] = trim($args['target']);
            }
            $analysis = ai_map_analyze_request($db, $worldId, null, $role, $guestPages, $options);
            return ['ok' => true, 'result' => $analysis];
        }
        case 'editor_link': {
            $page = trim((string)($args['page'] ?? ''));
            if (!preg_match('/^[a-z0-9][a-z0-9-]*\.html$/', $page) || !is_file(__DIR__ . '/../' . $page)) {
                return ['ok' => false, 'error' => 'Editor page not found.'];
            }
            $query = isset($args['query']) && is_string($args['query']) ? trim($args['query'], "?& \t") : '';
            if ($query !== '' && (!preg_match('/^[A-Za-z0-9_=&%+.\-]+$/', $query) || strlen($query) > 300)) {
                return ['ok' => false, 'error' => 'Invalid link query string.'];
            }
            return ['ok' => true, 'url' => $page . ($query !== '' ? '?' . $query : '')];
        }
        case 'editor_source': {
            $path = trim((string)($args['path'] ?? ''));
            $sources = ai_chat_knowledge_sources();
            if ($path === '') {
                return ['ok' => true, 'sources' => array_filter($sources, static fn(string $path): bool =>
                    is_file(dirname(__DIR__) . '/' . $path), ARRAY_FILTER_USE_KEY)];
            }
            if (!isset($sources[$path])) {
                return ['ok' => false, 'error' => 'The file is not in the editor-source whitelist.', 'available' => array_keys($sources)];
            }
            $full = dirname(__DIR__) . '/' . $path;
            if (!is_file($full)) {
                return ['ok' => false, 'error' => 'Source file not found on the server.'];
            }
            $content = (string)file_get_contents($full);
            $limit = 12000;
            $truncated = function_exists('mb_strlen') ? mb_strlen($content) > $limit : strlen($content) > $limit;
            return [
                'ok' => true,
                'path' => $path,
                'role' => $sources[$path],
                'sha256' => (string)hash_file('sha256', $full),
                'bytes' => (int)filesize($full),
                'truncated' => $truncated,
                'content' => ai_chat_truncate($content, $limit),
            ];
        }
    }
    return ['ok' => false, 'error' => 'Unknown tool: ' . $name];
}

// Only operations are reusable. All authorization and live validation still run on submission.
function ai_chat_expand_batch(string $name, array $args, array $batches): array
{
    if (!array_key_exists('batch_id', $args)) return $args;
    $id = $args['batch_id'];
    if (!in_array($name, ['preview_operations','create_change_request'], true)
        || !is_string($id) || !isset($batches[$id]) || array_key_exists('operations', $args)) {
        throw new InvalidArgumentException('Use one valid batch_id from this turn or provide operations and validate again.');
    }
    unset($args['batch_id']);
    $args['operations'] = $batches[$id]['operations'];
    if ($name === 'create_change_request' && isset($batches[$id]['preview_hash'])) {
        $args['preview_hash'] = $batches[$id]['preview_hash'];
    }
    return $args;
}

/** Ключ кеша инструментов: имя + нормализованные аргументы (ключи отсортированы рекурсивно). */
function ai_chat_tool_cache_key(string $name, mixed $args): string
{
    $normalize = static function (mixed $value) use (&$normalize): mixed {
        if (!is_array($value)) {
            return $value;
        }
        $isList = array_is_list($value);
        $out = [];
        foreach ($value as $key => $item) {
            $out[$key] = $normalize($item);
        }
        if (!$isList) {
            ksort($out);
        }
        return $out;
    };
    return $name . '|' . hash('sha256', serialize($normalize(is_array($args) ? $args : [])));
}

/** Limit provider context while keeping the result parseable and retaining diagnostics first. */
function ai_chat_encode_tool_result(array $result, int $limit = 20000): string
{
    $flags = JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE;
    $limit = max(512, $limit);
    $encoded = json_encode($result, $flags);
    if (is_string($encoded) && strlen($encoded) <= $limit) {
        return $encoded;
    }

    $fit = static function (mixed $value, int $budget) use (&$fit, $flags): string {
        $encoded = json_encode($value, $flags);
        if (is_string($encoded) && strlen($encoded) <= $budget) return $encoded;
        if (is_string($value)) {
            $length = $budget - 2;
            do {
                $encoded = json_encode(mb_strcut($value, 0, $length), $flags);
                $length = intdiv($length, 2);
            } while (strlen($encoded) > $budget);
            return $encoded;
        }
        if (!is_array($value)) return 'null';

        $list = array_is_list($value);
        if (!$list) {
            unset($value['tool_result_truncated'], $value['truncation_note']);
            $priority = array_fill_keys(['ok', 'valid', 'code', 'error', 'errors', 'error_count', 'requires_confirmation',
                'request_id', 'url', 'batch_id', 'preview_hash', 'settings_hash', 'warnings', 'warning_count', 'issues', 'summary',
                'next_offset', 'has_more', 'total', 'scenario_hash', 'point_check', 'region_analysis', 'top_matches', 'result', 'analysis'], null);
            $value = array_replace(array_intersect_key($priority, $value), $value);
        }
        $parts = [];
        $remaining = $budget - 2;
        foreach ($value as $key => $item) {
            $prefix = $list ? '' : json_encode($key, $flags) . ':';
            $overhead = strlen($prefix) + (int)($parts !== []);
            if ($remaining - $overhead < 8) break;
            $part = $prefix . $fit($item, $remaining - $overhead);
            $parts[] = $part;
            $remaining -= strlen($part) + (int)(count($parts) > 1);
        }
        return ($list ? '[' : '{') . implode(',', $parts) . ($list ? ']' : '}');
    };

    $header = '{"tool_result_truncated":true,"truncation_note":"Some fields or rows were omitted. Use a narrower tool query when exact data is needed."';
    if (array_is_list($result)) $result = ['items'=>$result];
    $body = $fit($result, $limit - strlen($header));
    if ($body === '{}') return $header . '}';
    return $header . ',' . substr($body, 1);
}

// Keep tool call IDs and the latest evidence intact. Compact only older oversized results.
function ai_chat_compact_history(array &$wire): void
{
    $recentBytes = 0;
    for ($i = count($wire) - 1; $i >= 0; --$i) {
        if (($wire[$i]['role'] ?? '') !== 'tool') continue;
        $content = $wire[$i]['content'];
        $recentBytes += strlen($content);
        if ($recentBytes <= 64000 || strlen($content) <= 2048) continue;
        $result = json_decode($content, true);
        if (!is_array($result)) continue;
        $wire[$i]['content'] = ai_chat_encode_tool_result($result, 2048);
    }
}

/**
 * Детерминированный запасной ответ, когда провайдер не дал финальный текст:
 * собираем его из уже выполненных действий (ссылки) и находок поиска —
 * пользователь видит результат, а не общий упрёк про «число шагов».
 */
/**
 * Детектор просьбы разрешить продолжить («Разрешите ещё один вызов
 * validate_operations») или обещания выполнить работу следующим сообщением
 * («в следующем сообщении я…»). Такой текст — ошибочный финал хода для уже
 * выданной задачи: цикл подсказывает модели исполнять дальше сейчас.
 */
function ai_chat_text_asks_permission(string $text): bool
{
    $pattern = '/(разрешите|разрешить|позвольте|можно\s+ли|дай\s*те\s+добро|нужно\s+(?:ваше\s+)?разрешение|allow\s+(?:me|another|one\s+more)|may\s+i|shall\s+i|permission\s+to|before\s+i\s+(?:call|run|validate|submit|continue)|want\s+me\s+to\s+(?:continue|proceed|run|call|validate)|в\s+следующем\s+(?:сообщении|заходе)|следующим\s+сообщением|next\s+(?:message|reply|turn)\s+i|закончу\s+в\s+следующем|доведу\s+в\s+следующем)/iu';
    return preg_match($pattern, $text) === 1;
}

function ai_chat_agent_fallback_reply(array $actions, array $findings): string
{
    $seen = [];
    $lines = [];
    foreach ($actions as $action) {
        $url = (string)($action['url'] ?? '');
        if ($url === '' || isset($seen[$url])) {
            continue;
        }
        $seen[$url] = true;
        $lines[] = '- [' . (string)($action['label'] ?? 'Open in editor') . '](' . $url . ')';
    }
    if ($lines !== []) {
        return "Вот что удалось сделать:\n" . implode("\n", $lines);
    }
    if ($findings !== []) {
        return "Нашёл в базе:\n" . implode("\n", array_slice($findings, 0, 5));
    }
    return 'Не удалось завершить работу с инструментами в отведённом числе шагов. Попробуйте уточнить запрос.';
}

/**
 * Агентный цикл чата: провайдер может вызывать инструменты редактора,
 * результаты возвращаются ему же; финальный текст + список выполненных
 * действий (со ссылками) уходят в панель.
 *
 * Стабильность: одинаковые вызовы кешируются на запрос (модель не может
 * закольцеваться и повторно создать тот же Change Request), последний
 * раунд принудительно идёт без инструментов, а пустой финал заменяется
 * детерминированным ответом из собранных ссылок/находок.
 */
function ai_chat_agent_run(array $config, array $identity, array $messages, ?string $editor, ?string $page): array
{
    $wire = array_merge(
        [['role' => 'system', 'content' => ai_chat_system_prompt($editor, $page)]],
        $messages
    );
    $tools = ai_chat_tool_definitions();
    $actions = [];
    $actionUrls = [];
    $reportedRequests = [];
    $findings = [];
    $changes = [];
    $cache = [];
    $batches = [];
    $submitted = [];
    $totalCalls = 0;
    $permissionNudges = 0;
    $confirmationRequired = false;
    $stalledRounds = 0;
    $deadline = hrtime(true) / 1e9 + 105;
    $urgencyInjected = [];
    $reply = null;
    $maxRounds = 16;
    $maxCalls = 50;

    for ($round = 0; $round < $maxRounds; $round++) {
        $isFinalRound = $round === $maxRounds - 1 || $stalledRounds >= 2 || $totalCalls >= $maxCalls;
        $roundTools = $isFinalRound ? [] : $tools;
        if ($isFinalRound) {
            $wire[] = [
                'role' => 'system',
                'content' => 'The tool budget for this request is exhausted. Answer now in plain text using only the tool results already collected: give the final answer and include the editor links (Markdown) for anything found or created. Do not ask for more tools.',
            ];
        }
        if (!$isFinalRound && $round === intdiv($maxRounds, 2) && !isset($urgencyInjected['mid'])) {
            $urgencyInjected['mid'] = true;
            $wire[] = ['role' => 'system', 'content' => 'Tool budget checkpoint: half of the rounds of this request are spent. Converge now — finish only research needed for the requested outcome. If preparing changes, move to validate_operations, then fix the issues and complete the user’s requested outcome. Submit a Change Request only if requested.'];
        }
        if (!$isFinalRound && $round === $maxRounds - 4 && !isset($urgencyInjected['late'])) {
            $urgencyInjected['late'] = true;
            $wire[] = ['role' => 'system', 'content' => 'Tool budget nearly exhausted: only a few rounds remain. Right now: call validate_operations with your best current payload, fix the reported errors in one follow-up call, then submit only if the user requested changes. No new research calls — execute with what you already have.'];
        }
        if (ai_chat_remaining_seconds($deadline) <= 0) {
            break;
        }
        ai_chat_compact_history($wire);
        $once = ai_chat_complete_once($config, $wire, $roundTools, $deadline);
        if (!empty($once['omit_temperature'])) {
            $config['temperature'] = null;
        }
        if (!$once['ok']) {
            // Часть провайдеров не умеет tools: один повторный проход без них.
            if ($roundTools !== [] && $tools !== [] && $once['status'] === 400 && stripos((string)$once['error'], 'tool') !== false) {
                $tools = [];
                $wire[] = ['role' => 'system', 'content' => 'This model cannot use editor tools in this turn. Explain that live records and changes are unavailable; answer from verified context already present.'];
                $round--;
                continue;
            }
            if ($actions !== []) {
                // A provider failure after submission must still return the actual request link.
                break;
            }
            return ['ok' => false, 'error' => $once['error'] !== '' ? $once['error'] : 'Провайдер ИИ недоступен.', 'status' => $once['status']];
        }
        $calls = is_array($once['tool_calls'] ?? null) ? $once['tool_calls'] : [];
        if ($calls === []) {
            $reply = is_string($once['content'] ?? null) && trim($once['content']) !== '' ? $once['content'] : null;
            if ($reply !== null && !$isFinalRound && $permissionNudges < 2 && !$confirmationRequired && ai_chat_text_asks_permission($reply)) {
                // Модель завершила ход просьбой разрешить ещё один вызов —
                // для уже выданной задачи это не финал: подсказываем исполнять.
                $permissionNudges++;
                $wire[] = ['role' => 'assistant', 'content' => $reply];
                $wire[] = ['role' => 'system', 'content' => 'Do not ask for permission: the user already assigned this task, exactly like an external API client would execute it. Continue NOW — your next message must be a tool call: re-run validate_operations with the corrected payload, fix every reported error, then complete the requested outcome. Submit only if the user asked for changes. Only use prose to ask the user when a genuinely user-owned decision blocks you (dangerous-operation consent, or a creative choice with no live template default).'];
                $reply = null;
                continue;
            }
            break;
        }
        if ($isFinalRound) {
            // Провайдер проигнорировал запрет инструментов: берём его текст, если есть.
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
                    'arguments' => (string)json_encode($call['arguments'], JSON_UNESCAPED_UNICODE | JSON_INVALID_UTF8_SUBSTITUTE),
                ],
            ], $once['tool_calls']),
        ];
        $callsBeforeRound = $totalCalls;
        foreach ($once['tool_calls'] as $call) {
            $toolName = (string)$call['name'];
            $toolArgs = is_array($call['arguments'] ?? null) ? $call['arguments'] : [];
            $batchId = $toolArgs['batch_id'] ?? null;
            try {
                $toolArgs = ai_chat_expand_batch($toolName, $toolArgs, $batches);
            } catch (InvalidArgumentException $e) {
                $wire[] = ['role'=>'tool', 'tool_call_id'=>(string)$call['id'],
                    'content'=>ai_chat_encode_tool_result(['ok'=>false,'error'=>$e->getMessage()])];
                continue;
            }
            // A preview of inline operations cannot populate the review hash of a later batch.
            // Key batch calls by their turn-local ID and any bound preview, without hashing the full draft again.
            $cacheArgs = $toolArgs;
            if ($batchId !== null) {
                unset($cacheArgs['operations']);
                $cacheArgs['batch_id'] = $batchId;
            }
            $cacheKey = ai_chat_tool_cache_key($toolName, $cacheArgs);
            $submissionKey = $toolName === 'create_change_request' && isset($toolArgs['operations'])
                ? ai_chat_tool_cache_key($toolName, $toolArgs['operations']) : null;
            if ($submissionKey !== null && isset($submitted[$submissionKey])) $cacheKey = $submitted[$submissionKey];
            if (!empty($call['arguments_error'])) {
                // Аргументы не распарсились (обычно — обрезка провайдером):
                // вызов НЕ исполняем и не кешируем, а говорим модели причину.
                $result = ['ok' => false, 'error' => 'Tool arguments are not valid JSON: ' . $call['arguments_error'] . '. The arguments were probably truncated by the provider output limit — resend the call with the complete payload; for large operation sets, split them into smaller batches.'];
            } elseif (isset($cache[$cacheKey])) {
                // Already executed in this request. Replay only the bounded wire result, never side effects.
                $wire[] = ['role'=>'tool', 'tool_call_id'=>(string)$call['id'], 'content'=>$cache[$cacheKey]];
                continue;
            } elseif ($totalCalls >= $maxCalls || ai_chat_remaining_seconds($deadline) <= 0) {
                $result = ['ok' => false, 'error' => 'Tool budget exhausted for this request (' . $maxCalls . ' calls). Finish with a text answer based on the results already collected.'];
            } else {
                $totalCalls++;
                try {
                    $result = ai_chat_execute_tool($toolName, $toolArgs, $identity);
                } catch (Throwable $e) {
                    $result = ['ok' => false, 'error' => $e->getMessage()];
                }
                if ($submissionKey !== null && !empty($result['ok']) && isset($result['request_id'])) {
                    $submitted[$submissionKey] = $cacheKey;
                }
                if ($toolName === 'validate_operations' && !empty($result['result']['valid'])) {
                    $id = bin2hex(random_bytes(6));
                    $batches[$id] = ['operations'=>$toolArgs['operations']];
                    $result['result']['batch_id'] = $id;
                }
                if ($toolName === 'preview_operations' && $batchId !== null && isset($result['result']['preview_hash'])) {
                    $batches[$batchId]['preview_hash'] = $result['result']['preview_hash'];
                }
                if (in_array($toolName, ['validate_operations', 'preview_operations', 'create_change_request'], true)) {
                    $validation = $result['validation'] ?? $result['result'] ?? [];
                    $confirmationRequired = !empty($validation['requires_confirmation']);
                }
            }
            $encoded = ai_chat_encode_tool_result($result);
            if (empty($call['arguments_error']) && isset($result['ok']) && ($result['ok'] || $toolName === 'create_change_request')) {
                $cache[$cacheKey] = $encoded;
            }
            $wire[] = [
                'role' => 'tool',
                'tool_call_id' => (string)($call['id'] ?? ''),
                'content' => $encoded,
            ];
            if (($result['ok'] ?? false) === true) {
                if ($toolName === 'search_records' && is_array($result['result']['top_matches'] ?? null)) {
                    foreach (array_slice($result['result']['top_matches'], 0, 3) as $match) {
                        $findings[] = (string)($match['label'] ?? '') . ' (' . (string)($match['resource'] ?? '') . ' #' . (string)($match['id'] ?? '') . ')';
                    }
                }
                if ($toolName === 'open_entity' && is_array($result['opened'] ?? null)) {
                    $findings[] = (string)($result['opened']['label'] ?? '') . ' (' . (string)($result['opened']['resource'] ?? '') . ' #' . (string)($result['opened']['id'] ?? '') . ')';
                }
                if ($toolName === 'create_change_request' && is_array($result['changes'] ?? null)) {
                    $requestId = (string)($result['request_id'] ?? '');
                    if ($requestId !== '' && !isset($reportedRequests[$requestId])) {
                        $reportedRequests[$requestId] = true;
                        $changes = array_merge($changes, $result['changes']);
                    }
                }
                if (in_array($toolName, ['create_change_request', 'editor_link', 'entity_context', 'open_entity'], true) && is_string($result['url'] ?? null) && $result['url'] !== '' && !isset($actionUrls[$result['url']])) {
                    $actionUrls[$result['url']] = true;
                    $label = $toolName === 'create_change_request'
                        ? 'Change request ' . (string)($result['request_id'] ?? '') . ' created'
                        : ((is_array($result['opened'] ?? null) && (string)($result['opened']['label'] ?? '') !== '')
                            ? 'Open: ' . (string)$result['opened']['label']
                            : 'Open in editor');
                    $actions[] = [
                        'tool' => $toolName,
                        'label' => $label,
                        'url' => $result['url'],
                    ];
                }
            }
        }
        $stalledRounds = $totalCalls === $callsBeforeRound ? $stalledRounds + 1 : 0;
    }
    if ($reply === null || trim($reply) === '') {
        $reply = ai_chat_agent_fallback_reply($actions, $findings);
    }
    return ['ok' => true, 'reply' => $reply, 'actions' => $actions, 'changes' => $changes, 'model' => $config['model']];
}

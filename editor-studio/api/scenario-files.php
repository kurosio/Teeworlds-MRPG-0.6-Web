<?php
// Безопасная работа с JSON-файлами сценариев в каталоге scenarios/.
// Используется общим AI API (api/ai.php) и системой запросов на изменение
// (api/change-requests-lib.php / api/change-requests.php).
//
// Гостевая прямая запись запрещена: все операции со сценариями из гостевой
// сессии проходят валидацию, предпросмотр diff и утверждение администратором.
//
// Модуль не выполняет сетевых/HTTP-операций и побочных эффектов при подключении.

declare(strict_types=1);

/** Верхний размер одного файла сценария (1 MiB — согласовано с историей БД). */
const SCENARIO_MAX_BYTES = 1048576;

/** Максимальная длина имени файла сценария (байт). */
const SCENARIO_FILENAME_MAX_BYTES = 128;

/** Каталог сценариев на диске. */
function scenario_dir(?string $baseDir = null): string
{
    if ($baseDir !== null && $baseDir !== '') {
        return rtrim($baseDir, '/\\');
    }
    return dirname(__DIR__) . DIRECTORY_SEPARATOR . 'scenarios';
}

/** Виртуальное описание ресурса для записи в журнал db_history (revertable=false). */
function scenario_history_resource(): array
{
    return [
        'table' => 'scenarios',
        'pk' => 'filename',
        'label' => 'filename',
        'title' => 'Сценарии (файлы)',
    ];
}

/**
 * Проверка имени файла сценария без скрытой «очистки»: попытки обхода пути
 * (../, /, \, NUL, ведущая точка, не-.json) отклоняются явным кодом ошибки.
 *
 * @return array{ok:bool, filename?:string, code?:string, error?:string}
 */
function scenario_validate_filename(mixed $raw): array
{
    if (!is_string($raw)) {
        return ['ok' => false, 'code' => 'invalid_filename', 'error' => 'Имя файла сценария должно быть строкой.'];
    }
    $trimmed = trim($raw);
    if ($trimmed === '' || $trimmed !== $raw) {
        return ['ok' => false, 'code' => 'invalid_filename', 'error' => 'Имя файла сценария не должно быть пустым или содержать крайние пробелы.'];
    }
    if (strlen($raw) > SCENARIO_FILENAME_MAX_BYTES) {
        return ['ok' => false, 'code' => 'filename_too_long', 'error' => 'Имя файла сценария слишком длинное (максимум ' . SCENARIO_FILENAME_MAX_BYTES . ' байт).'];
    }
    if (preg_match('//u', $raw) !== 1 || preg_match('/[\x00-\x1f\x7f]/', $raw)) {
        return ['ok' => false, 'code' => 'invalid_filename', 'error' => 'Имя файла сценария содержит недопустимые управляющие символы.'];
    }
    if (str_contains($raw, '/') || str_contains($raw, '\\') || str_contains($raw, ':') || str_contains($raw, '..')) {
        return ['ok' => false, 'code' => 'path_traversal_blocked', 'error' => 'Имя файла сценария не должно содержать путь или «..».'];
    }
    if (str_starts_with($raw, '.')) {
        return ['ok' => false, 'code' => 'invalid_filename', 'error' => 'Скрытые файлы и файлы начинающиеся с точки запрещены.'];
    }
    if (!str_ends_with(strtolower($raw), '.json')) {
        return ['ok' => false, 'code' => 'invalid_extension', 'error' => 'Файл сценария должен иметь расширение .json.'];
    }
    if (preg_match('/^[A-Za-z0-9_\p{L}][A-Za-z0-9\p{L}._ -]*\.json$/u', $raw) !== 1) {
        return ['ok' => false, 'code' => 'invalid_filename', 'error' => 'Допустимы только буквы, цифры, «_», «-», «.» и расширение .json.'];
    }
    return ['ok' => true, 'filename' => $raw];
}

/**
 * Разрешение пути файла строго внутри scenarios/ (защита от symlink и выхода за каталог).
 *
 * @return array{ok:bool, filename?:string, dir?:string, path?:string, exists?:bool, code?:string, error?:string}
 */
function scenario_resolve_path(mixed $rawFilename, ?string $baseDir = null, bool $mustExist = false): array
{
    $nameCheck = scenario_validate_filename($rawFilename);
    if (!$nameCheck['ok']) {
        return $nameCheck;
    }
    $filename = (string)$nameCheck['filename'];
    $dir = scenario_dir($baseDir);
    $dirReal = realpath($dir);
    if ($dirReal === false || !is_dir($dirReal)) {
        return ['ok' => false, 'code' => 'scenarios_dir_missing', 'error' => 'Каталог сценариев не найден на сервере.'];
    }
    $target = $dirReal . DIRECTORY_SEPARATOR . $filename;
    if (is_link($target)) {
        return ['ok' => false, 'code' => 'path_traversal_blocked', 'error' => 'Символические ссылки в каталоге сценариев запрещены.'];
    }
    $exists = file_exists($target);
    if ($exists) {
        if (!is_file($target)) {
            return ['ok' => false, 'code' => 'invalid_filename', 'error' => 'Указанный объект не является обычным файлом.'];
        }
        $targetReal = realpath($target);
        if ($targetReal === false || !str_starts_with($targetReal, $dirReal . DIRECTORY_SEPARATOR)) {
            return ['ok' => false, 'code' => 'path_traversal_blocked', 'error' => 'Путь сценария выходит за пределы разрешённого каталога.'];
        }
        $target = $targetReal;
    } elseif ($mustExist) {
        return ['ok' => false, 'code' => 'scenario_not_found', 'error' => "Файл сценария «{$filename}» не найден."];
    }

    return [
        'ok' => true,
        'filename' => $filename,
        'dir' => $dirReal,
        'path' => $target,
        'exists' => $exists,
    ];
}

/** Короткая сводка по структуре декодированного JSON сценария. */
function scenario_extract_summary(array $content): array
{
    $mode = isset($content['scenario_mode']) && is_string($content['scenario_mode'])
        ? $content['scenario_mode']
        : null;

    $stepsRaw = $content['steps'] ?? [];
    $stepsCount = 0;
    $stepIds = [];
    $componentTypes = [];
    $events = [];

    if (is_array($stepsRaw)) {
        foreach ($stepsRaw as $k => $step) {
            if (!is_array($step)) {
                continue;
            }
            $stepsCount++;
            $sid = isset($step['id']) && is_scalar($step['id']) ? (string)$step['id'] : (is_string($k) ? $k : '');
            if ($sid !== '') {
                $stepIds[] = $sid;
            }
            if (isset($step['event']) && is_string($step['event']) && $step['event'] !== '') {
                $events[$step['event']] = true;
            }
            if (is_array($step['components'] ?? null)) {
                foreach ($step['components'] as $comp) {
                    if (is_array($comp) && isset($comp['type']) && is_string($comp['type']) && $comp['type'] !== '') {
                        $componentTypes[$comp['type']] = true;
                    }
                }
            }
        }
    }

    foreach ($content as $topKey => $_val) {
        if (is_string($topKey) && str_starts_with($topKey, 'on_') && is_array($_val)) {
            $events[$topKey] = true;
        }
    }

    $groupsRaw = is_array($content['editor_data'] ?? null) ? ($content['editor_data']['groups'] ?? []) : [];
    $groupsCount = is_array($groupsRaw) ? count($groupsRaw) : 0;
    if (is_array($groupsRaw)) {
        foreach ($groupsRaw as $g) {
            if (is_array($g) && isset($g['event']) && is_string($g['event']) && $g['event'] !== '') {
                $events[$g['event']] = true;
            }
        }
    }

    return [
        'scenario_mode' => $mode,
        'steps_count' => $stepsCount,
        'groups_count' => $groupsCount,
        'step_ids' => array_values($stepIds),
        'component_types' => array_keys($componentTypes),
        'events' => array_keys($events),
    ];
}

/**
 * Извлечение типизированных ссылок на игровые таблицы внутри JSON сценария.
 * Не затрагивает строковые step `id` / group `id`.
 *
 * @return array<int, array{path:string, target:string, id:int}>
 */
function scenario_extract_references(mixed $content): array
{
    if (!is_array($content)) {
        return [];
    }
    $out = [];
    $walk = static function (mixed $node, string $path, string $parentKey = '') use (&$walk, &$out): void {
        if (!is_array($node)) {
            return;
        }
        $fieldTargets = [
            'item_id' => 'tw_items_list',
            'quest_id' => 'tw_quests_list',
            'need_quest_id' => 'tw_quests_list',
            'completed_quest_id' => 'tw_quests_list',
            'active_quest_id' => 'tw_quests_list',
            'bot_id' => 'tw_bots_info',
            'mob_id' => 'tw_bots_info',
            'world_id' => 'tw_worlds',
            'target_world_id' => 'tw_worlds',
        ];
        $nestedItemParents = ['item', 'items', 'rewards', 'give_items', 'required_items', 'need_items', 'drops'];
        $nestedQuestParents = ['quests'];
        $nestedBotParents = ['bots', 'npcs'];

        foreach ($node as $key => $value) {
            $childPath = $path === '' ? (string)$key : (is_int($key) ? "{$path}[{$key}]" : "{$path}.{$key}");

            if (is_string($key) && isset($fieldTargets[$key])) {
                if (is_int($value) || (is_string($value) && preg_match('/^-?\d+$/', $value) === 1)) {
                    $id = (int)$value;
                    $target = $fieldTargets[$key];
                    if ($target === 'tw_worlds' ? $id >= 0 : $id > 0) {
                        $out[] = ['path' => $childPath, 'target' => $target, 'id' => $id];
                    }
                }
                continue;
            }

            if ($key === 'id') {
                $target = null;
                if (in_array($parentKey, $nestedItemParents, true)) {
                    $target = 'tw_items_list';
                } elseif (in_array($parentKey, $nestedQuestParents, true)) {
                    $target = 'tw_quests_list';
                } elseif (in_array($parentKey, $nestedBotParents, true)) {
                    $target = 'tw_bots_info';
                }
                if ($target !== null && (is_int($value) || (is_string($value) && preg_match('/^-?\d+$/', $value) === 1))) {
                    $id = (int)$value;
                    if ($id > 0) {
                        $out[] = ['path' => $childPath, 'target' => $target, 'id' => $id];
                    }
                }
                continue;
            }

            if (is_array($value)) {
                $nextParent = is_string($key) ? $key : $parentKey;
                $walk($value, $childPath, $nextParent);
            }
        }
    };
    $walk($content, '', '');
    return $out;
}

/**
 * Подмена временных гостевых ID (2000000000..2000999999) на реальные ID после
 * применения операций БД в том же запросе на изменение.
 */
function scenario_remap_references(mixed $content, array $idMap): mixed
{
    if (!is_array($content) || !$idMap) {
        return $content;
    }
    $entityKeys = [
        'item_id', 'quest_id', 'need_quest_id', 'completed_quest_id', 'active_quest_id',
        'bot_id', 'mob_id', 'world_id', 'target_world_id',
    ];
    $nestedTypedParents = ['item', 'items', 'rewards', 'give_items', 'required_items', 'need_items', 'drops', 'quests', 'bots', 'npcs'];

    $walk = static function (mixed $node, string $parentKey = '') use (&$walk, $idMap, $entityKeys, $nestedTypedParents): mixed {
        if (!is_array($node)) {
            return $node;
        }
        $copy = [];
        foreach ($node as $key => $value) {
            $isEntityKey = is_string($key) && in_array($key, $entityKeys, true);
            $isNestedId = ($key === 'id') && in_array($parentKey, $nestedTypedParents, true);
            if (($isEntityKey || $isNestedId) && (is_int($value) || (is_string($value) && preg_match('/^-?\d+$/', $value) === 1))) {
                $intVal = (int)$value;
                $copy[$key] = array_key_exists($intVal, $idMap)
                    ? (is_string($value) ? (string)$idMap[$intVal] : (int)$idMap[$intVal])
                    : $value;
                continue;
            }
            if (is_array($value)) {
                $nextParent = is_string($key) ? $key : $parentKey;
                $copy[$key] = $walk($value, $nextParent);
                continue;
            }
            $copy[$key] = $value;
        }
        return $copy;
    };
    return $walk($content, '');
}

/**
 * Канонический перечень типов компонентов сценария (из editor-core/registry.js).
 * Сервер регистрирует каждый компонент один раз, а доступность решает по двум осям:
 * вид сценария (kind) и вид участников (form) — см. scenario_kind.h. Перечень совпадает с
 * componentSchemas редактора один в один, а раскладка по режимам — с scenarioModeSchemas.
 * Префикс имени — область существования: без префикса — везде, group_ — только в группе,
 * dungeon_ — только в подземелье.
 */
function scenario_known_component_types(): array
{
    return [
        // no prefix: created in every kind and every form
        'random_variable',
        'set_variable',
        'branch_variable',
        'check',
        'spawn_mobs',
        'mob_condition',
        'mob_control',
        'mob_attack',
        'branch_random',
        'use_chat_code',
        'message',
        'wait',
        'follow_camera',
        'dynamic_condition',
        'condition_movement',
        'teleport',
        'character_restrictions',
        'emote',
        'quest_action',
        'defeat_mobs',
        'restore_resources',
        'door_control',
        'item_condition',
        'pick_item_task',
        'shootmarkers',
        'world_objective',
        'scenario_complete',
        'activate_point',
        'choice',
        'rank_ending',
        'actor_create',
        'actor_action',
        'actor_remove',
        // group_: the group form only
        'group_set_flags',
        'group_set_lives',
        'group_set_spawn',
        // dungeon_: the dungeon only
        'dungeon_complete',
    ];
}

/**
 * Старые имена компонентов и компонент, который их заменил.
 * Сервер поддерживает основные старые имена как алиасы; редактор нормализует их при загрузке.
 *
 * @return array<string, string> старое имя => актуальное имя
 */
function scenario_component_aliases(): array
{
    return [
        // the names from before the name said where a component lives (server: ComponentRegistry::Aliases)
        'universal_door_control' => 'door_control',
        'dungeon_door_control' => 'door_control',
        'dungeon_activate_point' => 'activate_point',
        'universal_condition_item' => 'item_condition',
        'universal_pick_item_task' => 'pick_item_task',
        'universal_shootmarkers' => 'shootmarkers',
        'world_complete' => 'scenario_complete',
        'set_group_flags' => 'group_set_flags',
        'set_group_lives' => 'group_set_lives',
        'world_group_lives' => 'group_set_lives',
        'set_group_spawn' => 'group_set_spawn',
        'moving_disable' => 'character_restrictions',
        'quest_condition' => 'dynamic_condition',
        // older editor names
        'check_has_item' => 'item_condition',
        'reset_quest' => 'quest_action',
        'accept_quest' => 'quest_action',
        'check_quest_accepted' => 'dynamic_condition',
        'check_quest_finished' => 'dynamic_condition',
        'check_quest_step_finished' => 'dynamic_condition',
        'universal_teleport' => 'teleport',
        'universal_use_chat' => 'use_chat_code',
        'dungeon_use_chat_code' => 'use_chat_code',
    ];
}

/** Устаревшие имена (предупреждение с заменой, без ошибки). */
function scenario_legacy_component_types(): array
{
    return array_keys(scenario_component_aliases());
}

function scenario_trigger_id_filters(): array
{
    return [
        'CharacterDeath' => null,
        'CharacterDamage' => null,
        'CharacterSpawn' => null,
        'PlayerGotItem' => 'item_id',
        'PlayerLostItem' => 'item_id',
        'PlayerCraftItem' => 'item_id',
        'PlayerEquipItem' => 'item_id',
        'PlayerUnequipItem' => 'item_id',
        'PlayerEnchantItem' => 'item_id',
        'PlayerQuestChangeState' => 'quest_id',
        'PlayerProfessionLevelUp' => null,
        'BossSpawn' => null,
        'BossDeath' => null,
    ];
}

/**
 * Внутренний кэш распарсенных JSON-сценариев в пределах процесса, привязанный к (path, mtime, size, inode).
 * Исключает повторное чтение/SHA-256/json_decode при связке list -> read -> analyze/references.
 *
 * @return array<string, mixed>|null
 */
function scenario_file_cache_access(?string $action = null, ?string $path = null, ?string $filename = null): ?array
{
    static $cache = [];
    if ($action === 'clear') {
        $cache = [];
        return null;
    }
    if ($path === null || $filename === null) {
        return null;
    }
    clearstatcache(true, $path);
    $st = @stat($path);
    if (!is_array($st)) {
        unset($cache[$path]);
        return null;
    }
    $size = (int)$st['size'];
    $mtime = (int)$st['mtime'];
    $ino = (int)$st['ino'];
    $sig = $mtime . ':' . $size . ':' . $ino;
    if (isset($cache[$path]) && $cache[$path]['sig'] === $sig) {
        return $cache[$path];
    }

    $raw = $size <= SCENARIO_MAX_BYTES ? @file_get_contents($path) : false;
    $sha = is_string($raw) ? hash('sha256', $raw) : (string)(@hash_file('sha256', $path) ?: '');
    $decoded = is_string($raw) ? json_decode($raw, true) : null;
    $parseError = is_string($raw) && json_last_error() !== JSON_ERROR_NONE ? json_last_error_msg() : null;
    $valid = is_array($decoded) && $parseError === null;
    $entry = [
        'sig' => $sig,
        'filename' => $filename,
        'bytes' => is_string($raw) ? strlen($raw) : $size,
        'size' => $size,
        'mtime' => $mtime,
        'sha256' => $sha,
        'raw_ok' => is_string($raw),
        'valid_json' => $valid,
        'parse_error' => $parseError,
        'content' => $valid ? $decoded : null,
        'summary' => $valid ? scenario_extract_summary($decoded) : null,
        'references' => $valid ? scenario_extract_references($decoded) : [],
    ];
    if (count($cache) >= 256) {
        array_shift($cache);
    }
    return $cache[$path] = $entry;
}

/**
 * Список всех сценариев (.json) в каталоге scenarios/.
 *
 * @return array<int, array<string, mixed>>
 */
function scenario_list_files(string $search = '', ?string $baseDir = null): array
{
    $dir = scenario_dir($baseDir);
    $dirReal = realpath($dir);
    if ($dirReal === false || !is_dir($dirReal)) {
        return [];
    }
    $entries = @scandir($dirReal);
    if (!is_array($entries)) {
        return [];
    }

    $needle = trim($search);
    $needleLower = $needle !== '' ? mb_strtolower($needle, 'UTF-8') : '';
    $items = [];

    foreach ($entries as $name) {
        if ($name === '.' || $name === '..' || str_starts_with($name, '.')) {
            continue;
        }
        $check = scenario_validate_filename($name);
        if (!$check['ok']) {
            continue;
        }
        $full = $dirReal . DIRECTORY_SEPARATOR . $name;
        if (is_link($full) || !is_file($full) || !is_readable($full)) {
            continue;
        }
        $entry = scenario_file_cache_access('get', $full, $name);
        if ($entry === null) {
            continue;
        }
        $size = (int)$entry['size'];
        $mtime = (int)$entry['mtime'];
        $sha = (string)$entry['sha256'];
        $parseError = $entry['parse_error'];
        $summary = $entry['summary'];

        if ($needleLower !== '') {
            $hay = mb_strtolower(implode(' ', array_filter([
                $name,
                $summary['scenario_mode'] ?? '',
                implode(' ', $summary['step_ids'] ?? []),
                implode(' ', $summary['component_types'] ?? []),
                implode(' ', $summary['events'] ?? []),
            ])), 'UTF-8');
            if (!str_contains($hay, $needleLower)) {
                continue;
            }
        }

        $items[] = [
            'filename' => $name,
            'bytes' => $size,
            'sha256' => $sha,
            'updated_at' => $mtime > 0 ? gmdate('Y-m-d\TH:i:s\Z', $mtime) : null,
            'valid_json' => (bool)$entry['valid_json'],
            'parse_error' => $parseError,
            'summary' => $summary,
        ];
    }

    usort($items, static fn(array $a, array $b): int => strcmp((string)$a['filename'], (string)$b['filename']));
    return $items;
}

/**
 * Безопасное чтение одного файла сценария с хешем, сводкой и ссылками.
 *
 * @return array<string, mixed>
 */
function scenario_read_file(mixed $rawFilename, ?string $baseDir = null): array
{
    $resolved = scenario_resolve_path($rawFilename, $baseDir, true);
    if (!$resolved['ok']) {
        return $resolved;
    }
    $path = (string)$resolved['path'];
    $size = (int)(@filesize($path) ?: 0);
    if ($size > SCENARIO_MAX_BYTES) {
        return [
            'ok' => false,
            'code' => 'scenario_too_large',
            'error' => "Файл сценария «{$resolved['filename']}» превышает лимит " . SCENARIO_MAX_BYTES . ' байт.',
        ];
    }
    $entry = scenario_file_cache_access('get', $path, (string)$resolved['filename']);
    if ($entry === null || !$entry['raw_ok']) {
        return [
            'ok' => false,
            'code' => 'scenario_read_failed',
            'error' => "Не удалось прочитать файл сценария «{$resolved['filename']}».",
        ];
    }
    if (!$entry['valid_json'] || !is_array($entry['content'])) {
        return [
            'ok' => false,
            'code' => 'invalid_scenario_json',
            'error' => "Файл сценария «{$resolved['filename']}» содержит некорректный JSON: " . (string)($entry['parse_error'] ?? 'invalid JSON'),
        ];
    }
    $mtime = (int)$entry['mtime'];
    return [
        'ok' => true,
        'filename' => (string)$resolved['filename'],
        'bytes' => (int)$entry['bytes'],
        'sha256' => (string)$entry['sha256'],
        'updated_at' => $mtime > 0 ? gmdate('Y-m-d\TH:i:s\Z', $mtime) : null,
        'content' => $entry['content'],
        'summary' => $entry['summary'],
        'references' => $entry['references'],
    ];
}

/**
 * Приведение контента сценария (массив или JSON-строка) к декодированному объекту.
 *
 * @return array{ok:bool, content?:array<string, mixed>, encoded?:string, code?:string, error?:string}
 */
function scenario_normalize_content(mixed $rawContent): array
{
    if (is_string($rawContent)) {
        if (preg_match('//u', $rawContent) !== 1) {
            return ['ok' => false, 'code' => 'invalid_encoding', 'error' => 'Содержимое сценария должно быть в UTF-8.'];
        }
        $decoded = json_decode($rawContent, true);
        if (json_last_error() !== JSON_ERROR_NONE || !is_array($decoded)) {
            return ['ok' => false, 'code' => 'invalid_json', 'error' => 'Некорректный JSON сценария: ' . json_last_error_msg()];
        }
        $content = $decoded;
    } elseif (is_array($rawContent)) {
        $content = $rawContent;
    } else {
        return ['ok' => false, 'code' => 'invalid_scenario_structure', 'error' => 'Содержимое сценария должно быть JSON-объектом.'];
    }

    if (array_is_list($content) && $content !== []) {
        return ['ok' => false, 'code' => 'invalid_scenario_structure', 'error' => 'Корень сценария должен быть JSON-объектом, а не массивом.'];
    }

    $encoded = json_encode($content, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT);
    if (!is_string($encoded)) {
        return ['ok' => false, 'code' => 'invalid_json', 'error' => 'Не удалось сериализовать JSON сценария.'];
    }
    if (strlen($encoded) > SCENARIO_MAX_BYTES) {
        return ['ok' => false, 'code' => 'scenario_too_large', 'error' => 'Сценарий превышает максимальный размер (' . SCENARIO_MAX_BYTES . ' байт).'];
    }
    return ['ok' => true, 'content' => $content, 'encoded' => $encoded];
}

/**
 * Структурная и ссылочная проверка содержимого сценария.
 *
 * @param array<int, string>   $tempKnown  tempId => resourceKey
 * @param array<string, true>  $deletedMap "resource:id" => true
 * @return array{errors:array<int, array<string, mixed>>, warnings:array<int, array<string, mixed>>, summary:array<string, mixed>, references:array<int, array<string, mixed>>}
 */
/**
 * Синтаксическая проверка выражения сценария — зеркало editor-core/scenario-expr.js
 * и серверного ScenarioExpr (имена, функции, операторы, ${переменные}).
 * Возвращает null для корректного выражения или текст ошибки с позицией.
 * Значение не вычисляется: значения имён известны только игровому серверу.
 */
function scenario_expression_error(mixed $text, bool $allowEventValue = false): ?string
{
    if (!is_string($text) || trim($text) === '') {
        return 'Пустое выражение';
    }
    if (strlen($text) > 4096) {
        return 'Выражение слишком длинное';
    }
    $names = ['players', 'alive', 'avg_level', 'max_level', 'step_time'];
    if ($allowEventValue) {
        $names[] = 'event_value';
    }
    $operators = [
        ['||', 1], ['&&', 2], ['==', 3], ['!=', 3], ['<=', 4], ['>=', 4], ['<', 4], ['>', 4],
        ['+', 5], ['-', 5], ['*', 6], ['/', 6], ['%', 6],
    ];
    $len = strlen($text);
    $pos = 0;
    $fail = static function (string $message, int $at): never {
        throw new UnexpectedValueException("{$message} (позиция {$at})");
    };
    $skip = static function () use ($text, $len, &$pos): void {
        while ($pos < $len && strpbrk($text[$pos], " \t\r\n\f\v") !== false) {
            $pos++;
        }
    };
    $consume = static function (string $token) use ($text, &$pos, $skip): bool {
        $skip();
        if (substr_compare($text, $token, $pos, strlen($token)) !== 0) {
            return false;
        }
        $pos += strlen($token);
        return true;
    };
    $match = static function (string $pattern) use ($text, &$pos): ?string {
        if (preg_match($pattern, $text, $m, 0, $pos) !== 1) {
            return null;
        }
        $pos += strlen($m[0]);
        return $m[0];
    };
    $expression = null;
    $primary = static function (int $depth) use (&$expression, $consume, $match, $fail, $text, &$pos, $names): void {
        if ($consume('-') || $consume('!')) {
            $expression(7, $depth + 1);
            return;
        }
        if ($consume('(')) {
            $expression(1, $depth + 1);
            if (!$consume(')')) {
                $fail("Ожидается ')'", $pos);
            }
            return;
        }
        if ($consume('${')) {
            if ($match('/\G[a-zA-Z0-9_.]+/') === null || ($text[$pos] ?? '') !== '}') {
                $fail('Неверная переменная', $pos);
            }
            $pos++;
            return;
        }
        if ($consume('@')) {
            if ($match('/\G[a-zA-Z0-9_]+/') === null) {
                $fail('Неверный тег', $pos);
            }
            return;
        }
        if ($match('/\G[0-9]+/') !== null) {
            return;
        }
        $start = $pos;
        $name = $match('/\G[a-zA-Z_][a-zA-Z0-9_]*/');
        if ($name === null) {
            $fail('Ожидается значение', $pos);
        }
        if (!$consume('(')) {
            if (!in_array($name, $names, true)) {
                $fail('Неизвестное имя', $start);
            }
            return;
        }
        if ($name === 'hp') {
            if (!$consume('@')) {
                $fail('Ожидается @тег', $pos);
            }
            if ($match('/\G[a-zA-Z0-9_]+/') === null) {
                $fail('Неверный тег', $pos);
            }
            if (!$consume(')')) {
                $fail("Ожидается ')'", $pos);
            }
            return;
        }
        if (!in_array($name, ['min', 'max', 'clamp', 'rand'], true)) {
            $fail('Неизвестная функция', $start);
        }
        $args = 0;
        if (!$consume(')')) {
            do {
                $expression(1, $depth + 1);
                $args++;
            } while ($consume(','));
            if (!$consume(')')) {
                $fail("Ожидается ')'", $pos);
            }
        }
        if ($args < 2 || ($name === 'clamp' && $args !== 3) || ($name === 'rand' && $args !== 2)) {
            $fail('Неверное число аргументов', $start);
        }
    };
    $expression = static function (int $minimum, int $depth) use (&$expression, $primary, $skip, $fail, $text, &$pos, $operators): void {
        if ($depth > 128) {
            $fail('Слишком глубокая вложенность', $pos);
        }
        $primary($depth);
        for (;;) {
            $skip();
            $found = null;
            foreach ($operators as $operator) {
                if (substr_compare($text, $operator[0], $pos, strlen($operator[0])) === 0) {
                    $found = $operator;
                    break;
                }
            }
            if ($found === null || $found[1] < $minimum) {
                return;
            }
            $pos += strlen($found[0]);
            $expression($found[1] + 1, $depth + 1);
        }
    };
    try {
        $expression(1, 0);
        $skip();
        if ($pos !== $len) {
            $fail('Лишний текст', $pos);
        }
    } catch (UnexpectedValueException $error) {
        return $error->getMessage();
    }
    return null;
}

/**
 * Зеркало конструкторов actor_create / actor_action / actor_remove игрового сервера
 * (impl/components/actors.h). Если конструктор бросает исключение, сервер пропускает
 * компонент целиком, поэтому всё найденное здесь — ошибки. Необязательные ключи сервер
 * читает через j.value(): значение другого типа (в том числе null) — тоже исключение.
 * Намеренно чуть строже: true вместо числа и дробный bot_id сервер молча приведёт,
 * но редактор их не создаёт, и это всегда опечатка.
 *
 * @param callable(mixed): bool $isNumber целое int32 или строка-выражение
 * @return list<array{field:string, code:string, message:string}> поле — относительно компонента
 */
function scenario_actor_component_errors(array $comp, callable $isNumber): array
{
    $errors = [];
    $add = static function (string $field, string $code, string $message) use (&$errors): void {
        $errors[$field] ??= ['field' => $field, 'code' => $code, 'message' => $message];
    };
    // json_decode(..., true): объект и список — PHP-массивы, пустые неразличимы
    $isObject = static fn(mixed $value): bool => is_array($value) && ($value === [] || !array_is_list($value));
    $isNum = static fn(mixed $value): bool => is_int($value) || is_float($value);
    $typed = static function (array $data, string $key, string $kind, string $prefix = '') use ($add, $isObject, $isNum, $isNumber): void {
        if (!array_key_exists($key, $data)) {
            return;
        }
        $value = $data[$key];
        [$ok, $code, $message] = match ($kind) {
            'string' => [is_string($value), 'invalid_field_type', 'Ожидается строка.'],
            'bool' => [is_bool($value), 'invalid_field_type', 'Ожидается true или false.'],
            'number' => [$isNum($value), 'invalid_field_type', 'Ожидается число.'],
            'expr' => [$isNumber($value), 'invalid_integer', 'Укажите целое число или выражение.'],
            'vec2' => [$isObject($value) && $isNum($value['x'] ?? null) && $isNum($value['y'] ?? null),
                'invalid_field_type', 'Ожидается объект с числами x и y.'],
        };
        if (!$ok) {
            $add($prefix . $key, $code, $message);
        }
    };
    // ParseRef: target, position, target_tag
    $ref = static function (array $data) use ($add, $typed): void {
        $typed($data, 'target', 'string');
        $typed($data, 'position', 'vec2');
        $typed($data, 'target_tag', 'string');
        if (($data['target'] ?? null) === 'actor' && ($data['target_tag'] ?? '') === '') {
            $add('target_tag', 'missing_required_field', 'Для target: actor укажите target_tag.');
        }
    };
    // ParseBehavior: роль есть при ключе behavior или fight: true
    $behaviour = static function (array $data) use ($add, $typed, $isObject, $ref): void {
        $mode = array_key_exists('behavior', $data) ? $data['behavior'] : 'idle';
        if ($mode !== 'fight') {
            $typed($data, 'fight', 'bool');
        }
        if (!array_key_exists('behavior', $data) && ($data['fight'] ?? false) !== true) {
            return;
        }
        if (!in_array($mode, ['idle', 'patrol', 'follow', 'fight'], true)) {
            $add('behavior', 'invalid_enum_value', 'Роль актёра: idle, patrol или follow.');
            return;
        }
        $typed($data, 'run', 'bool');
        if ($mode === 'patrol') {
            $points = $data['points'] ?? null;
            if (!is_array($points) || $points === [] || !array_is_list($points)) {
                $add('points', 'missing_required_field', 'Патрулю нужна хотя бы одна точка.');
            } else {
                foreach ($points as $i => $point) {
                    if (!$isObject($point)) {
                        $add("points[{$i}]", 'invalid_field_type', 'Точка патруля должна быть объектом.');
                        continue;
                    }
                    $typed($point, 'position', 'vec2', "points[{$i}].");
                    $typed($point, 'wait', 'number', "points[{$i}].");
                }
            }
            $typed($data, 'loop', 'bool');
        } elseif ($mode === 'follow') {
            $ref($data);
            $typed($data, 'distance', 'number');
            $typed($data, 'catch_up', 'number');
        }
        if ($mode === 'fight' || ($data['fight'] ?? false) === true) {
            $typed($data, 'fight_tag', 'string');
            $typed($data, 'radius', 'number');
        }
    };
    // lines talk и dialog: возвращает число реплик с текстом (остальные сервер пропускает)
    $lines = static function (array $list, string $key, array $fields) use ($add, $typed, $isObject): int {
        $spoken = 0;
        foreach ($list as $i => $line) {
            if (!$isObject($line)) {
                $add("{$key}[{$i}]", 'invalid_field_type', 'Реплика должна быть объектом.');
                continue;
            }
            foreach ($fields as $field => $kind) {
                $typed($line, $field, $kind, "{$key}[{$i}].");
            }
            if ($key === 'dialog' && !in_array($line['speaker'] ?? 'actor', ['actor', 'player', 'author'], true)) {
                $add("{$key}[{$i}].speaker", 'invalid_enum_value', 'speaker: actor, player или author.');
            }
            if (is_string($line['text'] ?? null) && $line['text'] !== '') {
                $spoken++;
            }
        }
        return $spoken;
    };
    $dialog = static function (array $data) use ($add, $lines): int {
        if (!array_key_exists('dialog', $data)) {
            return 0;
        }
        if (!is_array($data['dialog']) || !array_is_list($data['dialog'])) {
            $add('dialog', 'invalid_field_type', 'dialog должен быть списком реплик.');
            return 0;
        }
        return $lines($data['dialog'], 'dialog', ['speaker' => 'string', 'tag' => 'string', 'text' => 'string']);
    };

    $type = $comp['type'] ?? '';
    if (!is_string($comp['tag'] ?? null) || $comp['tag'] === '') {
        $add('tag', 'missing_required_field', 'Укажите тег актёра.');
    }
    $typed($comp, 'follow_camera', 'bool');

    if ($type === 'actor_create') {
        $bot = $comp['bot_id'] ?? null;
        if (!$isNum($bot) || $bot < 1 || floor($bot) != $bot) {
            $add('bot_id', 'missing_required_field', 'Укажите бота: bot_id > 0.');
        }
        $typed($comp, 'position', 'vec2');
        $dialog($comp);
        $typed($comp, 'power', 'expr');
        $behaviour($comp);
    } elseif ($type === 'actor_action') {
        $action = array_key_exists('action', $comp) ? $comp['action'] : 'move_to';
        if (!in_array($action, ['move_to', 'wait_move', 'teleport', 'look_at', 'say', 'talk', 'emote',
            'emoticon', 'dialog', 'hammer_dialog', 'behavior'], true)) {
            $add('action', 'invalid_enum_value', 'Неизвестное действие актёра.');
        }
        // конструктор читает эти ключи при любом действии
        $ref($comp);
        foreach (['distance', 'emote_type', 'duration', 'emoticon_type', 'interval'] as $key) {
            $typed($comp, $key, 'number');
        }
        $typed($comp, 'run', 'bool');
        $typed($comp, 'wait', 'bool');
        $typed($comp, 'text', 'string');
        $typed($comp, 'power', 'expr');
        $dialogLines = $dialog($comp);
        $talkLines = is_array($comp['lines'] ?? null) && array_is_list($comp['lines'])
            ? $lines($comp['lines'], 'lines', ['tag' => 'string', 'text' => 'string', 'emoticon' => 'number'])
            : 0;
        if ($action === 'move_to' && array_key_exists('on_move_timeout', $comp) &&
            !in_array($comp['on_move_timeout'], ['teleport', 'stop'], true)) {
            $add('on_move_timeout', 'invalid_enum_value', 'Укажите действие при истечении времени движения.');
        }
        if ($action === 'say' && ($comp['text'] ?? '') === '') {
            $add('text', 'missing_required_field', 'Для say нужен text.');
        }
        if ($action === 'dialog' && $dialogLines === 0) {
            $add('dialog', 'missing_required_field', 'Для dialog нужна хотя бы одна реплика с текстом.');
        }
        if ($action === 'talk' && $talkLines === 0) {
            $add('lines', 'missing_required_field', 'Для talk нужна хотя бы одна реплика с текстом.');
        }
        if ($action === 'behavior') {
            if (!array_key_exists('behavior', $comp) && ($comp['fight'] ?? false) !== true) {
                $add('behavior', 'missing_required_field', 'Для action: behavior укажите behavior или fight.');
            }
            $behaviour($comp);
        }
    }
    $typed($comp, 'camera_smooth', 'bool');
    return array_values($errors);
}

function scenario_validate_content(
    mixed $rawContent,
    ?mysqli $db = null,
    array $tempKnown = [],
    array $deletedMap = []
): array {
    $errors = [];
    $warnings = [];
    $norm = scenario_normalize_content($rawContent);
    if (!$norm['ok']) {
        $errors[] = [
            'code' => $norm['code'] ?? 'invalid_scenario_structure',
            'field' => 'content',
            'message' => (string)$norm['error'],
        ];
        return ['errors' => $errors, 'warnings' => $warnings, 'summary' => [], 'references' => []];
    }

    $content = $norm['content'];
    $allowedModes = ['default', 'dungeon', 'universal', 'world'];
    if (array_key_exists('scenario_mode', $content) && $content['scenario_mode'] !== null && $content['scenario_mode'] !== '') {
        if (!is_string($content['scenario_mode']) || !in_array($content['scenario_mode'], $allowedModes, true)) {
            $errors[] = [
                'code' => 'invalid_enum_value',
                'field' => 'content.scenario_mode',
                'message' => 'Недопустимый scenario_mode; допустимо: ' . implode(', ', $allowedModes),
                'allowed' => $allowedModes,
            ];
        }
    }

    $knownTypes = array_flip(scenario_known_component_types());
    $legacyTypes = array_flip(scenario_legacy_component_types());
    $componentAliases = scenario_component_aliases();
    $triggerIdFilters = scenario_trigger_id_filters();

    $validateStepGroup = static function (array $steps, string $scopePrefix, mixed $triggers = null) use (
        $knownTypes,
        $legacyTypes,
        $componentAliases,
        $triggerIdFilters,
        &$errors,
        &$warnings
    ): void {
        $stepIds = [];
        $linkChecks = [];

        // Строки разбираются тем же синтаксисом, что и в редакторе и на игровом сервере.
        $isExpression = static fn(mixed $value, bool $event = false): bool =>
            is_string($value) && scenario_expression_error($value, $event) === null;
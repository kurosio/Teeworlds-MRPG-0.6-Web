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

require_once __DIR__ . '/scenario-cutscenes.php';

/**
 * Верхний размер одного файла сценария (8 МиБ). Практический смысл: сценарий с
 * сотнями компонентов, катсцен, текста и актёров должен помещаться целиком, а
 * не упираться в прежний 1 МиБ.
 */
const SCENARIO_MAX_BYTES = 8388608;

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
 * Канонический перечень типов компонентов сценария (из editor-core/forms/registry.js).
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
        'mob_distance',
        'mob_control',
        'mob_attack',
        'branch_random',
        'use_chat_code',
        'message',
        'sound',
        'cinematic',
        'wait',
        'follow_camera',
        'camera',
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
 * Постоянный индекс метаданных сценариев (`var/cache/scenario-index.json`).
 *
 * Список сценариев раньше стоил одного чтения файла, SHA-256 и json_decode на
 * каждый сценарий в каждом запросе. С потолком в 8 МиБ на файл это десятки
 * мегабайт работы ради колонки «размер» в списке. Индекс помнит подпись файла
 * (mtime:size:inode) и его сводку, поэтому список стоит один stat на файл, а
 * разбирается только то, что действительно изменилось.
 *
 * Индекс — ускоритель, а не источник правды: он необязателен, при недоступном
 * каталоге всё работает как раньше, а испорченный файл индекса пересобирается.
 */
const SCENARIO_INDEX_VERSION = 1;

/**
 * Каталог служебного кэша (рядом с `var/` репозитория) и путь к индексу.
 *
 * @return array{root:?string, path:?string}
 */
function scenario_cache_paths(): array
{
    static $paths = null;
    if ($paths !== null) {
        return $paths;
    }
    $root = dirname(__DIR__, 2) . DIRECTORY_SEPARATOR . 'var' . DIRECTORY_SEPARATOR . 'cache';
    clearstatcache(true, $root);
    $ok = true;
    if (is_link($root) || (file_exists($root) && !is_dir($root))) {
        $ok = false;
    } elseif (!is_dir($root) && !@mkdir($root, 0775, true) && !is_dir($root)) {
        $ok = false;
    }
    return $paths = $ok
        ? ['root' => $root, 'path' => $root . DIRECTORY_SEPARATOR . 'scenario-index.json']
        : ['root' => null, 'path' => null];
}

/** Состояние индекса в пределах запроса (загружается при первом обращении). */
function &scenario_index_state(): array
{
    static $state = null;
    if ($state === null) {
        $state = [
            'v' => SCENARIO_INDEX_VERSION,
            'files' => [],
            'seen' => [],
            'dirty' => false,
            'parsed' => 0,
            'reused' => 0,
        ];
        $path = scenario_cache_paths()['path'];
        if ($path !== null && is_file($path)) {
            $raw = @file_get_contents($path);
            $decoded = is_string($raw) ? json_decode($raw, true) : null;
            if (is_array($decoded) && (int)($decoded['v'] ?? 0) === SCENARIO_INDEX_VERSION && is_array($decoded['files'] ?? null)) {
                $state['files'] = $decoded['files'];
            }
        }
    }
    return $state;
}

/**
 * Начать новый обход каталога: список увиденных файлов относится к текущему
 * проходу, иначе удалённый файл остался бы «увиденным» с прошлого запроса.
 */
function scenario_index_begin_scan(): void
{
    $state = &scenario_index_state();
    $state['seen'] = [];
}

/**
 * Метаданные файла из индекса, если подпись совпадает (файл не менялся).
 *
 * @return array<string, mixed>|null
 */
function scenario_index_lookup(string $name, string $sig): ?array
{
    $state = &scenario_index_state();
    $state['seen'][$name] = true;
    $entry = $state['files'][$name] ?? null;
    if (!is_array($entry) || ($entry['sig'] ?? '') !== $sig) {
        return null;
    }
    $state['reused']++;
    return $entry;
}

/** Запомнить метаданные разобранного файла. */
function scenario_index_store(string $name, string $sig, array $entry): void
{
    $state = &scenario_index_state();
    $state['seen'][$name] = true;
    $state['parsed']++;
    $state['files'][$name] = [
        'sig' => $sig,
        'bytes' => (int)($entry['bytes'] ?? 0),
        'sha256' => (string)($entry['sha256'] ?? ''),
        'valid_json' => (bool)($entry['valid_json'] ?? false),
        'parse_error' => $entry['parse_error'] ?? null,
        'summary' => $entry['summary'] ?? null,
    ];
    $state['dirty'] = true;
}

/** Сбросить запись файла после записи или удаления. */
function scenario_index_forget(string $name): void
{
    $state = &scenario_index_state();
    if (isset($state['files'][$name])) {
        unset($state['files'][$name]);
        $state['dirty'] = true;
    }
}

/**
 * Полный сброс индекса: вызывается там же, где сбрасывается кэш разбора, —
 * после пакета файловых операций. Так устаревшая запись не переживёт запись
 * файла в ту же секунду и с тем же размером.
 */
function scenario_index_reset(): void
{
    $state = &scenario_index_state();
    $state['files'] = [];
    $state['seen'] = [];
    $state['dirty'] = true;
}

/**
 * Записать индекс, если он менялся: выкинуть исчезнувшие файлы и заменить файл
 * атомарно. Ошибка записи не должна ломать чтение — всё под @.
 */
function scenario_index_commit(): void
{
    $state = &scenario_index_state();
    // Файл могли удалить, и тогда разбирать заново нечего: запись об исчезнувшем
    // файле убирается даже без нового разбора.
    $stale = array_diff(array_keys($state['files']), array_keys($state['seen']));
    if (!$state['dirty'] && $stale === []) {
        return;
    }
    $state['dirty'] = false;
    foreach ($stale as $name) {
        unset($state['files'][$name]);
    }
    $path = scenario_cache_paths()['path'];
    if ($path === null) {
        return;
    }
    $json = json_encode(['v' => SCENARIO_INDEX_VERSION, 'files' => $state['files']], JSON_UNESCAPED_UNICODE | JSON_UNESCAPED_SLASHES);
    if (!is_string($json)) {
        return;
    }
    $tmp = $path . '.' . getmypid() . '.tmp';
    if (@file_put_contents($tmp, $json) !== strlen($json) || !@rename($tmp, $path)) {
        @unlink($tmp);
    }
}

/**
 * Счётчики индекса за текущий запрос: сколько файлов реально разобрано и
 * сколько взято из индекса. Нужны тестам и диагностике.
 *
 * @return array{parsed:int, reused:int, indexed:int, enabled:bool}
 */
function scenario_index_stats(): array
{
    $state = &scenario_index_state();
    return [
        'parsed' => (int)$state['parsed'],
        'reused' => (int)$state['reused'],
        'indexed' => count($state['files']),
        'enabled' => scenario_cache_paths()['path'] !== null,
    ];
}

/**
 * Внутренний кэш распарсенных JSON-сценариев в пределах процесса, привязанный к (path, mtime, size, inode).
 * Исключает повторное чтение/SHA-256/json_decode при связке list -> read -> analyze/references.
 *
 * @return array<string, mixed>|null
 */
function scenario_file_cache_access(?string $action = null, ?string $path = null, ?string $filename = null, bool $withReferences = true): ?array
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
        if ($withReferences && $cache[$path]['references'] === null) {
            $cache[$path]['references'] = scenario_extract_references($cache[$path]['content']);
        }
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
        'references' => $withReferences ? scenario_extract_references($decoded) : null,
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
    $items = iterator_to_array(scenario_iterate_files($search, $baseDir), false);
    usort($items, static fn(array $a, array $b): int => strcmp($a['filename'], $b['filename']));
    return $items;
}

/** Stream file metadata and optionally the decoded document from the same cache entry. */
function scenario_iterate_files(string $search = '', ?string $baseDir = null, bool $includeContent = false, bool $withReferences = true): Generator
{
    $dir = scenario_dir($baseDir);
    $dirReal = realpath($dir);
    if ($dirReal === false || !is_dir($dirReal)) {
        return;
    }
    $entries = @scandir($dirReal);
    if (!is_array($entries)) {
        return;
    }

    $needle = trim($search);
    $needleLower = $needle !== '' ? mb_strtolower($needle, 'UTF-8') : '';
    scenario_index_begin_scan();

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
        if ($includeContent) {
            // Нужен сам документ: читаем и разбираем файл, как и раньше.
            $entry = scenario_file_cache_access('get', $full, $name, $withReferences);
            if ($entry === null) {
                continue;
            }
            $size = (int)$entry['size'];
            $mtime = (int)$entry['mtime'];
        } else {
            // Для списка достаточно метаданных: подпись файла берётся из stat,
            // а разбор нужен только изменившимся файлам.
            clearstatcache(true, $full);
            $st = @stat($full);
            if (!is_array($st)) {
                continue;
            }
            $size = (int)$st['size'];
            $mtime = (int)$st['mtime'];
            $sig = $mtime . ':' . $size . ':' . (int)$st['ino'];
            $entry = scenario_index_lookup($name, $sig);
            if ($entry === null) {
                $parsed = scenario_file_cache_access('get', $full, $name, false);
                if ($parsed === null) {
                    continue;
                }
                scenario_index_store($name, $sig, $parsed);
                $entry = $parsed;
            }
        }
        $sha = (string)($entry['sha256'] ?? '');
        $parseError = $entry['parse_error'] ?? null;
        $summary = $entry['summary'] ?? null;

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

        $item = [
            'filename' => $name,
            'bytes' => $size,
            'sha256' => $sha,
            'updated_at' => $mtime > 0 ? gmdate('Y-m-d\TH:i:s\Z', $mtime) : null,
            'valid_json' => (bool)$entry['valid_json'],
            'parse_error' => $parseError,
            'summary' => $summary,
        ];
        if ($includeContent) {
            $item['content'] = $entry['content'];
            if ($withReferences) $item['references'] = $entry['references'];
        }
        yield $item;
    }
    // Обход закончился: сохраняем накопленные метаданные одним файлом.
    scenario_index_commit();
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
function scenario_normalize_content(mixed $rawContent, int $maxBytes = SCENARIO_MAX_BYTES): array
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
    if (strlen($encoded) > $maxBytes) {
        return ['ok' => false, 'code' => 'scenario_too_large', 'error' => 'Сценарий превышает максимальный размер (' . $maxBytes . ' байт).'];
    }
    return ['ok' => true, 'content' => $content, 'encoded' => $encoded];
}

/**
 * Есть ли у компонента заданная ссылка на шаг — как HasConfiguredStepTarget() сервера:
 * непустое поле *_step_id либо вложенный step_id (варианты, ранги, дистанции).
 */
function scenario_component_has_step_target(mixed $component, bool $nested = false): bool
{
    if (!is_array($component)) {
        return false;
    }
    foreach ($component as $key => $value) {
        if (is_string($value) && $value !== ''
            && ($key === 'step_id' || (!$nested && str_ends_with((string)$key, '_step_id')))) {
            return true;
        }
        if (is_array($value) && scenario_component_has_step_target($value, true)) {
            return true;
        }
    }
    return false;
}

/**
 * Синтаксическая проверка выражения сценария — зеркало editor-core/scenario/scenario-expr.js
 * и серверного ScenarioExpr (имена, функции, операторы, ${переменные}).
 * Возвращает null для корректного выражения или текст ошибки с позицией.
 * Значение не вычисляется: значения имён известны только игровому серверу.
 */
function scenario_expression_error(mixed $text, bool $allowEventValue = false, bool $allowMobAttackDamage = false): ?string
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
    if ($allowMobAttackDamage) {
        array_push($names, 'target_hp', 'target_max_hp', 'target_hp_pct');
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
        if (!in_array($name, ['min', 'max', 'clamp', 'rand', 'pct'], true)) {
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
        if ($args < 2 || (in_array($name, ['clamp', 'rand', 'pct'], true) && $args !== ($name === 'clamp' ? 3 : 2))) {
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

/**
 * Структурная и ссылочная проверка содержимого сценария.
 *
 * @param array<int, string>   $tempKnown  tempId => resourceKey
 * @param array<string, true>  $deletedMap "resource:id" => true
 * @return array{errors:array<int, array<string, mixed>>, warnings:array<int, array<string, mixed>>, summary:array<string, mixed>, references:array<int, array<string, mixed>>}
 */
function scenario_validate_content(
    mixed $rawContent,
    ?mysqli $db = null,
    array $tempKnown = [],
    array $deletedMap = [],
    int $maxBytes = SCENARIO_MAX_BYTES
): array {
    $errors = [];
    $warnings = [];
    $norm = scenario_normalize_content($rawContent, $maxBytes);
    if (!$norm['ok']) {
        $errors[] = [
            'code' => $norm['code'] ?? 'invalid_scenario_structure',
            'field' => 'content',
            'message' => (string)$norm['error'],
        ];
        return ['errors' => $errors, 'warnings' => $warnings, 'summary' => [], 'references' => []];
    }

    $content = $norm['content'];
    [$errors, $warnings] = scenario_cutscene_document_issues($content);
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
        $phaseCalls = [];

        // Строки разбираются тем же синтаксисом, что и в редакторе и на игровом сервере.
        $isExpression = static fn(mixed $value, bool $event = false, bool $damage = false): bool =>
            is_string($value) && scenario_expression_error($value, $event, $damage) === null;
        $isNumber = static fn(mixed $value, bool $event = false, bool $damage = false): bool =>
            (is_int($value) && $value >= -2147483648 && $value <= 2147483647) || $isExpression($value, $event, $damage);
        // Тот же предел, что и EditorCore.schemas.limits.timeoutSeconds.
        $maxTimeout = 999999;
        $isTimeout = static fn(mixed $value): bool =>
            (is_int($value) && $value >= 0 && $value <= $maxTimeout) || $isExpression($value);
        $variablePattern = '/^[A-Za-z_][A-Za-z0-9_]{0,47}$/';

        foreach ($steps as $idx => $step) {
            $stepPath = "{$scopePrefix}[{$idx}]";
            if (!is_array($step)) {
                $errors[] = [
                    'code' => 'invalid_field_type',
                    'field' => $stepPath,
                    'message' => 'Каждый шаг в steps должен быть JSON-объектом.',
                ];
                continue;
            }
            $sid = $step['id'] ?? (is_string($idx) ? $idx : null);
            if (!is_string($sid) || trim($sid) === '') {
                $errors[] = [
                    'code' => 'missing_required_field',
                    'field' => "{$stepPath}.id",
                    'message' => 'Каждый шаг сценария должен иметь непустой строковый id.',
                ];
            } elseif ($sid === '::end') {
                $errors[] = ['code' => 'reserved_step_id', 'field' => "{$stepPath}.id",
                    'message' => 'Имя ::end зарезервировано для завершения сценария.'];
            } elseif (isset($stepIds[$sid])) {
                $errors[] = [
                    'code' => 'duplicate_step_id',
                    'field' => "{$stepPath}.id",
                    'message' => "Повторяющийся id шага сценария: «{$sid}».",
                ];
            } else {
                $stepIds[$sid] = true;
            }

            foreach (['msg_info', 'completion_logic'] as $field) {
                if (array_key_exists($field, $step) && !is_string($step[$field])) {
                    $errors[] = ['code' => 'invalid_field_type', 'field' => "{$stepPath}.{$field}",
                        'message' => "Поле {$field} должно быть строкой."];
                }
            }
            if (array_key_exists('timeout', $step) && !$isTimeout($step['timeout'])) {
                $errors[] = ['code'=>'invalid_number', 'field'=>"{$stepPath}.timeout", 'message'=>"Укажите секунды от 0 до {$maxTimeout} или выражение."];
            }
            if (array_key_exists('timeout_step_id', $step)) {
                if (!is_string($step['timeout_step_id'])) {
                    $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$stepPath}.timeout_step_id", 'message'=>'ID шага должен быть строкой.'];
                } elseif ($step['timeout_step_id'] !== '') {
                    $linkChecks[] = ['field'=>"{$stepPath}.timeout_step_id", 'target'=>$step['timeout_step_id']];
                }
            }
            if (array_key_exists('call_step_id', $step)) {
                if (!is_string($step['call_step_id'])) {
                    $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$stepPath}.call_step_id", 'message'=>'ID вызываемого шага должен быть строкой.'];
                } elseif ($step['call_step_id'] !== '') {
                    $linkChecks[] = ['field'=>"{$stepPath}.call_step_id", 'target'=>$step['call_step_id']];
                    if ($step['call_step_id'] === '::end') {
                        $warnings[] = ['code'=>'phase_call_no_effect', 'field'=>"{$stepPath}.call_step_id",
                            'message'=>'::end нельзя вызвать как фазу: сервер пропустит вызов и перейдёт к следующему шагу.'];
                    } elseif (is_string($sid)) {
                        $phaseCalls[$sid] = ['field'=>"{$stepPath}.call_step_id", 'target'=>$step['call_step_id']];
                    }
                }
            }
            if (array_key_exists('delay', $step) && !is_int($step['delay'])) {
                $errors[] = ['code' => 'invalid_integer', 'field' => "{$stepPath}.delay",
                    'message' => 'Поле delay должно быть целым числом тиков.'];
            }
            if (is_int($step['delay'] ?? null) && ($step['delay'] < -2147483648 || $step['delay'] > 2147483647)) {
                $errors[] = ['code' => 'out_of_range', 'field' => "{$stepPath}.delay",
                    'message' => 'Задержка выходит за пределы 32-битного целого числа.'];
            }
            if (($step['completion_logic'] ?? null) === 'any_of' && empty($step['components'])) {
                $errors[] = ['code' => 'missing_required_field', 'field' => "{$stepPath}.components",
                    'message' => 'Для any_of нужен хотя бы один компонент.'];
            }
            // Неизвестную логику, неизвестный компонент и несколько ветвящихся компонентов в
            // параллельном шаге сервер считает ошибкой и не запускает сценарий целиком.
            $logic = $step['completion_logic'] ?? 'all_of';
            $allowedLogic = ['all_of', 'any_of', 'sequential'];
            if (is_string($logic) && !in_array($logic, $allowedLogic, true)) {
                $errors[] = [
                    'code' => 'unknown_completion_logic',
                    'field' => "{$stepPath}.completion_logic",
                    'message' => "Недопустимое значение completion_logic: «{$logic}».",
                    'allowed' => $allowedLogic,
                ];
            }
            if ($logic === 'all_of' && is_array($step['components'] ?? null)
                && count(array_filter($step['components'], 'scenario_component_has_step_target')) > 1) {
                $errors[] = [
                    'code' => 'parallel_branch_conflict',
                    'field' => "{$stepPath}.components",
                    'message' => 'В шаге all_of ссылки на шаги может задавать только один компонент: используйте sequential, any_of или таймаут шага.',
                ];
            }

            $components = $step['components'] ?? null;
            if ($components !== null) {
                if (!is_array($components)) {
                    $errors[] = [
                        'code' => 'invalid_field_type',
                        'field' => "{$stepPath}.components",
                        'message' => 'Поле components в шаге должно быть массивом.',
                    ];
                } else {
                    $mobAttackTags = [];
                    foreach ($components as $cIdx => $comp) {
                        $cPath = "{$stepPath}.components[{$cIdx}]";
                        if (!is_array($comp)) {
                            $errors[] = [
                                'code' => 'invalid_field_type',
                                'field' => $cPath,
                                'message' => 'Каждый компонент шага должен быть JSON-объектом.',
                            ];
                            continue;
                        }
                        $cType = $comp['type'] ?? '';
                        if (!is_string($cType) || trim($cType) === '') {
                            $errors[] = [
                                'code' => 'missing_required_field',
                                'field' => "{$cPath}.type",
                                'message' => 'Каждый компонент должен указывать строковый type.',
                            ];
                        } elseif (isset($legacyTypes[$cType])) {
                            $replacement = $componentAliases[$cType];
                            $warnings[] = [
                                'code' => 'legacy_component_type',
                                'field' => "{$cPath}.type",
                                'message' => "Компонент «{$cType}» устарел: используйте «{$replacement}» (редактор переименует его при загрузке).",
                                'allowed' => [$replacement],
                                'replacement' => $replacement,
                            ];
                        } elseif (!isset($knownTypes[$cType])) {
                            $errors[] = [
                                'code' => 'unknown_component_type',
                                'field' => "{$cPath}.type",
                                'message' => "Неизвестный тип компонента «{$cType}»: сервер не запустит такой сценарий.",
                            ];
                        }

                        if (in_array($cType, ['actor_create', 'actor_action', 'actor_remove'], true)) {
                            foreach (scenario_actor_component_errors($comp, $isNumber) as $error) {
                                $errors[] = ['field' => "{$cPath}.{$error['field']}"] + $error;
                            }
                            $tag = $comp['tag'] ?? null;
                            if (is_string($tag) && $tag !== '' && preg_match('/^[A-Za-z0-9_]{1,48}$/D', $tag) !== 1) {
                                $warnings[] = ['code' => 'invalid_actor_tag', 'field' => "{$cPath}.tag",
                                    'message' => 'Редактор принимает тег актёра из 1–48 латинских букв, цифр и _.'];
                            }
                        }
                        if ($cType === 'character_restrictions' || $cType === 'moving_disable') {
                            $movementKey = array_key_exists('state', $comp) && !array_key_exists('movement_disabled', $comp)
                                ? 'state' : 'movement_disabled';
                            foreach ([$movementKey, 'incoming_damage_disabled', 'outgoing_damage_disabled', 'fire_disabled'] as $key) {
                                if (array_key_exists($key, $comp) && !is_bool($comp[$key])) {
                                    $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.{$key}", 'message'=>'Укажите логическое значение.'];
                                }
                            }
                        }
                        if ($cType === 'world_objective') {
                            $goal = $comp['mode'] ?? null;
                            if (!in_array($goal, ['defend','escort','boss'], true)) {
                                $errors[] = ['code'=>'invalid_enum_value', 'field'=>"{$cPath}.mode", 'message'=>'Выберите режим цели.'];
                            }
                            if ($goal !== 'escort' && (!is_string($comp['tag'] ?? null) || trim($comp['tag']) === '')) {
                                $errors[] = ['code'=>'missing_required_field', 'field'=>"{$cPath}.tag", 'message'=>'Укажите тег мобов.'];
                            }
                            $points = [];
                            foreach ($goal === 'escort' ? ['position','destination'] : ['position'] as $key) {
                                $point = $comp[$key] ?? null;
                                foreach (['x','y'] as $axis) {
                                    $v = $point[$axis] ?? null;
                                    if ((!is_int($v) && !is_float($v)) || !is_finite($v) || abs($v) > 99999) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.{$key}", 'message'=>'Укажите координаты на карте.'];
                                        continue 2;
                                    }
                                }
                                $points[] = [(float)$point['x'], (float)$point['y']];
                            }
                            if (count($points) === 2 && $points[0] === $points[1]) {
                                $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.destination", 'message'=>'Конечная точка должна отличаться от начальной.'];
                            }
                            $ranges = $goal === 'boss' ? ['hp_target'=>[0,99]] : ['duration'=>[1,86400], 'radius'=>[1,99999]];
                            foreach ($ranges as $key => [$min, $max]) {
                                $v = array_key_exists($key, $comp) ? $comp[$key] : 0;
                                if (!is_int($v) || $v < $min || $v > $max) {
                                    $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.{$key}", 'message'=>"Укажите целое число от {$min} до {$max}."];
                                }
                            }
                        }
                        if ($cType === 'spawn_mobs') {
                            if (array_key_exists('on_spawn', $comp)) {
                                $onSpawn = $comp['on_spawn'];
                                if (!is_array($onSpawn) || ($onSpawn !== [] && array_is_list($onSpawn))) {
                                    $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.on_spawn",
                                        'message'=>'Поле on_spawn должно быть объектом.'];
                                } else {
                                    if (array_key_exists('invulnerable', $onSpawn) && !is_bool($onSpawn['invulnerable'])) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.on_spawn.invulnerable",
                                            'message'=>'Укажите логическое значение для on_spawn.invulnerable.'];
                                    }
                                    if (array_key_exists('behavior', $onSpawn)) {
                                        $beh = $onSpawn['behavior'];
                                        $validBeh = is_string($beh) || (is_array($beh) && array_is_list($beh) && count(array_filter($beh, fn($v) => !is_string($v))) === 0);
                                        if (!$validBeh) {
                                            $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.on_spawn.behavior",
                                                'message'=>'Укажите строку или массив строк для on_spawn.behavior.'];
                                        }
                                    }
                                }
                            }
                            if (is_array($comp['mobs'] ?? null)) {
                                foreach ($comp['mobs'] as $mIdx => $mob) {
                                    if (!is_array($mob)) continue;
                                    foreach (['position', 'offset'] as $ptKey) {
                                        if (!array_key_exists($ptKey, $mob)) continue;
                                        $pt = $mob[$ptKey];
                                        if (!is_array($pt) || array_is_list($pt)) {
                                            $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.mobs[{$mIdx}].{$ptKey}",
                                                'message'=>"Поле {$ptKey} должно быть объектом {x, y}."];
                                            continue;
                                        }
                                        foreach (['x', 'y'] as $axis) {
                                            $v = $pt[$axis] ?? null;
                                            if ((!is_int($v) && !is_float($v)) || !is_finite($v) || abs($v) > 99999) {
                                                $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.mobs[{$mIdx}].{$ptKey}",
                                                    'message'=>'Укажите координаты на карте.'];
                                                break;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                        if ($cType === 'mob_condition') {
                            $active = 0;
                            foreach (['all_dead', 'any_alive', 'not_spawned', 'spawned'] as $key) {
                                if (!array_key_exists($key, $comp)) continue;
                                if (!is_bool($comp[$key])) {
                                    $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.{$key}", 'message'=>'Укажите логическое значение.'];
                                }
                                $active += (int)!empty($comp[$key]);
                            }
                            $ranges = ['hp_below_percent'=>[0, 100], 'hp_above_percent'=>[0, 100], 'count_alive_below'=>[1, 2147483647]];
                            foreach ($ranges as $key => [$min, $max]) {
                                if (!array_key_exists($key, $comp)) continue;
                                ++$active;
                                $value = $comp[$key];
                                if (!is_int($value) || $value < $min || $value > $max) {
                                    $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.{$key}",
                                        'message'=>"Укажите целое число от {$min} до {$max}."];
                                }
                            }
                            if ($active !== 1) {
                                $errors[] = ['code'=>'missing_required_field', 'field'=>"{$cPath}.condition",
                                    'message'=>'Выберите ровно одно условие для мобов.'];
                            }
                        }
                        if ($cType === 'mob_control' && array_key_exists('invulnerable', $comp) && !is_bool($comp['invulnerable'])) {
                            $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.invulnerable",
                                'message'=>'Укажите логическое значение для invulnerable (true/false без кавычек): сервер читает его как JSON boolean, строка "true" ломает сценарий в игре.'];
                        }
                        if ($cType === 'mob_control' && array_key_exists('hp_percent', $comp)) {
                            $hpPercent = $comp['hp_percent'];
                            if (is_int($hpPercent)) {
                                if ($hpPercent < 0 || $hpPercent > 100) {
                                    $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.hp_percent",
                                        'message'=>'Здоровье в процентах должно быть целым числом от 0 до 100.'];
                                }
                            } elseif (!$isExpression($hpPercent)) {
                                $errors[] = ['code'=>'invalid_expression', 'field'=>"{$cPath}.hp_percent",
                                    'message'=>'Укажите целое число от 0 до 100 или допустимое числовое выражение.'];
                            }
                        }
                        if ($cType === 'mob_attack') {
                            $attackTag = is_string($comp['tag'] ?? null) ? trim($comp['tag']) : '';
                            if ($attackTag !== '') {
                                if (isset($mobAttackTags[$attackTag])) {
                                    $warnings[] = ['code'=>'pin_conflict', 'field'=>$cPath,
                                        'message'=>'Две и более атаки одного тега в шаге: сервер ведёт счётчик пинов, поэтому это допустимо; проверьте, что рисунок телеграмм читается.'];
                                } else {
                                    $mobAttackTags[$attackTag] = $cIdx;
                                }
                            }
                        }
                        if ($cType === 'mob_attack' && array_key_exists('target_range', $comp)) {
                            $targetRange = $comp['target_range'];
                            if (is_int($targetRange)) {
                                if ($targetRange < 0 || $targetRange > 99999) {
                                    $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.target_range",
                                        'message'=>'Дальность поиска цели должна быть целым числом от 0 до 99999 (0 — без ограничения).'];
                                }
                            } elseif (!$isExpression($targetRange)) {
                                $errors[] = ['code'=>'invalid_expression', 'field'=>"{$cPath}.target_range",
                                    'message'=>'Укажите целую дальность или допустимое числовое выражение (0 — без ограничения).'];
                            }
                        }
                        if ($cType === 'mob_distance') {
                            $tag = $comp['tag'] ?? null;
                            if (!is_string($tag) || trim($tag) === '') {
                                $errors[] = ['code'=>'missing_required_field', 'field'=>"{$cPath}.tag",
                                    'message'=>'Укажите тег атакующей группы мобов.'];
                            }
                            $targetMode = $comp['target_mode'] ?? 'participants';
                            if (!is_string($targetMode) || !in_array($targetMode, ['participants', 'mob_tag'], true)) {
                                $errors[] = ['code'=>'invalid_value', 'field'=>"{$cPath}.target_mode",
                                    'message'=>'Выберите участников или группу мобов в качестве цели.'];
                            } elseif ($targetMode === 'mob_tag') {
                                $targetTag = $comp['target_tag'] ?? null;
                                if (!is_string($targetTag) || trim($targetTag) === '') {
                                    $errors[] = ['code'=>'missing_required_field', 'field'=>"{$cPath}.target_tag",
                                        'message'=>'Укажите тег группы мобов-целей.'];
                                } elseif (is_string($tag) && trim($tag) !== '' && trim($tag) === trim($targetTag)) {
                                    $errors[] = ['code'=>'invalid_value', 'field'=>"{$cPath}.target_tag",
                                        'message'=>'Группа источника и группа цели должны иметь разные теги.'];
                                }
                            } elseif (isset($comp['target_tag']) && $comp['target_tag'] !== '') {
                                $errors[] = ['code'=>'invalid_value', 'field'=>"{$cPath}.target_tag",
                                    'message'=>'target_tag используется только для режима mob_tag.'];
                            }

                            $branches = $comp['ranges'] ?? null;
                            if (!is_array($branches) || !array_is_list($branches) || count($branches) < 1 || count($branches) > 8) {
                                $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.ranges",
                                    'message'=>'Укажите от 1 до 8 веток расстояния.'];
                            } else {
                                $previousRadius = 0;
                                foreach ($branches as $rIdx => $range) {
                                    $rPath = "{$cPath}.ranges[{$rIdx}]";
                                    if (!is_array($range) || array_is_list($range)) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>$rPath,
                                            'message'=>'Каждая ветка расстояния должна быть объектом.'];
                                        continue;
                                    }
                                    $radius = $range['radius'] ?? null;
                                    if (!is_int($radius) || $radius < 1 || $radius > 99999) {
                                        $errors[] = ['code'=>'out_of_range', 'field'=>"{$rPath}.radius",
                                            'message'=>'Радиус должен быть целым числом от 1 до 99999.'];
                                        $previousRadius = null;
                                    } else {
                                        if ($previousRadius !== null && $radius <= $previousRadius) {
                                            $errors[] = ['code'=>'distance_range_order', 'field'=>"{$rPath}.radius",
                                                'message'=>'Радиусы должны строго возрастать: каждая следующая ветка покрывает больший диапазон.'];
                                        }
                                        $previousRadius = $radius;
                                    }
                                    if (!is_string($range['step_id'] ?? null) || trim($range['step_id']) === '') {
                                        $errors[] = ['code'=>'missing_required_field', 'field'=>"{$rPath}.step_id",
                                            'message'=>'Для каждой ветки укажите целевой шаг.'];
                                    } else {
                                        $linkChecks[] = ['field'=>"{$rPath}.step_id", 'target'=>trim($range['step_id'])];
                                    }
                                    if (array_key_exists('label', $range) && !is_string($range['label'])) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$rPath}.label",
                                            'message'=>'Название ветки должно быть строкой.'];
                                    }
                                }
                            }
                        }
                        if ($cType === 'choice') {
                            // The same rule as the engine: 2–4 options, each with label,
                            // variable, value and step_id.
                            $options = $comp['options'] ?? null;
                            if (!is_array($options) || $options === []) {
                                $errors[] = ['code'=>'missing_required_field', 'field'=>"{$cPath}.options",
                                    'message'=>'У choice нужен непустой массив options.'];
                            } elseif (count($options) < 2 || count($options) > 4) {
                                $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.options",
                                    'message'=>'Выберите от 2 до 4 вариантов.'];
                            } else {
                                $hasUnconditional = false;
                                foreach ($options as $oIdx => $option) {
                                    $oPath = "{$cPath}.options[{$oIdx}]";
                                    if (!is_array($option)) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>$oPath,
                                            'message'=>'Каждый вариант choice должен быть объектом.'];
                                        continue;
                                    }
                                    if (!array_key_exists('when', $option) || $option['when'] === '') {
                                        $hasUnconditional = true;
                                    } elseif (!$isExpression($option['when'])) {
                                        $errors[] = ['code'=>'invalid_expression', 'field'=>"{$oPath}.when",
                                            'message'=>'Укажите выражение условия или оставьте поле пустым.'];
                                    }
                                    foreach (['label', 'variable'] as $key) {
                                        if (empty($option[$key]) || !is_string($option[$key])) {
                                            $errors[] = ['code'=>'missing_required_field', 'field'=>"{$oPath}.{$key}",
                                                'message'=>"Вариант choice нуждается в {$key}."];
                                        }
                                    }
                                    if (empty($option['step_id']) || !is_string($option['step_id'])) {
                                        $errors[] = ['code'=>'missing_required_field', 'field'=>"{$oPath}.step_id",
                                            'message'=>'Вариант choice нуждается в step_id.'];
                                    } else {
                                        $linkChecks[] = ['field'=>"{$oPath}.step_id", 'target'=>$option['step_id']];
                                    }
                                }
                                if (!$hasUnconditional) {
                                    $errors[] = ['code'=>'missing_unconditional_option', 'field'=>"{$cPath}.options",
                                        'message'=>'Оставьте хотя бы один вариант без условия.'];
                                }
                            }
                            if (array_key_exists('entire_group', $comp) && !is_bool($comp['entire_group'])) {
                                $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.entire_group", 'message'=>'Укажите логическое значение.'];
                            }
                            if (array_key_exists('hidden', $comp) && !is_bool($comp['hidden'])) {
                                $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.hidden", 'message'=>'Укажите логическое значение.'];
                            }
                        }
                        if ($cType === 'rank_ending') {
                            $ranks = $comp['ranks'] ?? null;
                            if (!is_array($ranks) || $ranks === []) {
                                $errors[] = ['code'=>'missing_required_field', 'field'=>"{$cPath}.ranks",
                                    'message'=>'У rank_ending нужен непустой массив ranks.'];
                            } else {
                                $previousMinScore = null;
                                foreach ($ranks as $rIdx => $rank) {
                                    $rPath = "{$cPath}.ranks[{$rIdx}]";
                                    if (!is_array($rank)) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>$rPath,
                                            'message'=>'Каждый ранг rank_ending должен быть объектом.'];
                                        continue;
                                    }
                                    if (!is_int($rank['min_score'] ?? null)) {
                                        $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$rPath}.min_score",
                                            'message'=>'min_score должен быть целым числом.'];
                                        $previousMinScore = null;
                                    } else {
                                        if ($previousMinScore !== null && $rank['min_score'] < $previousMinScore) {
                                            $warnings[] = ['code'=>'rank_threshold_order', 'field'=>"{$rPath}.min_score",
                                                'message'=>'Сервер выбирает последний подходящий ранг. Расположите пороги по возрастанию, если нужен наивысший достигнутый порог.'];
                                        }
                                        $previousMinScore = $rank['min_score'];
                                    }
                                    if (empty($rank['step_id']) || !is_string($rank['step_id'])) {
                                        $errors[] = ['code'=>'missing_required_field', 'field'=>"{$rPath}.step_id",
                                            'message'=>'Ранг rank_ending нуждается в step_id.'];
                                    } else {
                                        $linkChecks[] = ['field'=>"{$rPath}.step_id", 'target'=>$rank['step_id']];
                                    }
                                }
                            }
                            $scoreVariable = $comp['score_variable'] ?? 'score';
                            if (!is_string($scoreVariable) || !preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,47}$/D', $scoreVariable)) {
                                $errors[] = ['code'=>'invalid_variable', 'field'=>"{$cPath}.score_variable",
                                    'message'=>'Имя переменной оценки должно начинаться с буквы или _ и содержать до 48 знаков A–Z, a–z, 0–9, _.'];
                            }
                            $resultVariable = $comp['result_variable'] ?? '';
                            if ($resultVariable !== '' && (!is_string($resultVariable) ||
                                !preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,47}$/D', $resultVariable))) {
                                $errors[] = ['code'=>'invalid_variable', 'field'=>"{$cPath}.result_variable",
                                    'message'=>'Имя переменной результата должно начинаться с буквы или _ и содержать до 48 знаков A–Z, a–z, 0–9, _.'];
                            }
                            if (array_key_exists('default_step_id', $comp) && $comp['default_step_id'] !== '') {
                                if (!is_string($comp['default_step_id'])) {
                                    $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.default_step_id", 'message'=>'ID шага должен быть строкой.'];
                                } else {
                                    $linkChecks[] = ['field'=>"{$cPath}.default_step_id", 'target'=>$comp['default_step_id']];
                                }
                            }
                        }
                        $writesVariable = in_array($cType, ['set_variable','random_variable'], true);
                        $timedObjective = in_array($cType, ['use_chat_code','activate_point','pick_item_task','shootmarkers','world_objective','defeat_mobs','choice'], true);

                        if ($timedObjective && isset($comp['fail_step_id']) && $comp['fail_step_id'] !== '' && (!$isNumber($comp['timeout'] ?? 0) || (is_int($comp['timeout'] ?? 0) && ($comp['timeout'] ?? 0) <= 0))) {
                            $errors[] = ['code'=>'missing_timeout', 'field'=>"{$cPath}.timeout", 'message'=>'Укажите время для перехода по тайм-ауту.'];
                        }
                        if (array_key_exists('timeout', $comp) && !$isTimeout($comp['timeout'])) {
                            $errors[] = ['code'=>'invalid_integer', 'field'=>"{$cPath}.timeout", 'message'=>"Укажите целое число секунд от 0 до {$maxTimeout} или выражение."];
                        }
                        if ($cType === 'random_variable' && is_int($comp['minimum'] ?? 0) && is_int($comp['maximum'] ?? 0)
                            && ($comp['minimum'] ?? 0) > ($comp['maximum'] ?? 0)) {
                            $errors[] = ['code'=>'out_of_range', 'field'=>"{$cPath}.maximum", 'message'=>'Максимум меньше минимума.'];
                        }
                        if ($cType === 'mob_attack') {
                            $shape = $comp['shape'] ?? 'circle';
                            if (!in_array($shape, ['circle', 'ring', 'rect', 'line', 'cone'], true)) {
                                $errors[] = ['code' => 'invalid_enum_value', 'field' => "{$cPath}.shape", 'message' => 'Форма атаки: circle, ring, rect, line или cone.'];
                            }
                            $anchor = $comp['anchor'] ?? 'mob';
                            if (!in_array($anchor, ['mob', 'player', 'position', 'random'], true)) {
                                $errors[] = ['code' => 'invalid_enum_value', 'field' => "{$cPath}.anchor", 'message' => 'Центр атаки: mob, player, position или random.'];
                            }
                            $effect = $comp['effect'] ?? 'explosion';
                            if (!in_array($effect, ['hammer', 'explosion', 'blast'], true)) {
                                $errors[] = ['code' => 'invalid_enum_value', 'field' => "{$cPath}.effect", 'message' => 'Эффект атаки: hammer, explosion или blast.'];
                            }
                            if (($comp['tag'] ?? '') === '') {
                                $errors[] = ['code' => 'missing_required_field', 'field' => "{$cPath}.tag", 'message' => 'Атаке мобов нужен тег группы (tag).'];
                            }
                            $attackRadius = $comp['radius'] ?? null;
                            if ($anchor === 'mob' && $shape === 'circle' && is_int($attackRadius) && $attackRadius > 0 && $attackRadius < 60) {
                                $warnings[] = ['code' => 'attack_too_small', 'field' => "{$cPath}.radius",
                                    'message' => 'Очень маленький радиус атаки от моба: удар будет срабатывать только вплотную. Сервер не создаст раунд без участника в радиусе.'];
                            }
                        }
                        foreach (['variable', 'source_variable', 'execution_time_variable', 'route_variable', 'route_source'] as $key) {
                            if (in_array($key, ['variable', 'source_variable'], true) && !$writesVariable) continue;
                            $required = ($key === 'variable' && $writesVariable) ||
                                ($key === 'route_variable' && ($cType === 'branch_variable' || !empty($comp['less_step_id']) ||
                                    !empty($comp['equal_step_id']) || !empty($comp['greater_step_id']) || !empty($comp['route_source'])));
                            if (!$required && (!array_key_exists($key, $comp) || $comp[$key] === '')) continue;
                            if (!is_string($comp[$key] ?? null) || !preg_match('/^[A-Za-z_][A-Za-z0-9_]{0,47}$/D', $comp[$key])) {
                                $errors[] = ['code'=>'invalid_variable', 'field'=>"{$cPath}.{$key}",
                                    'message'=>'Имя переменной должно начинаться с буквы или _ и содержать до 48 знаков A–Z, a–z, 0–9, _.'];
                            }
                        }
                        if ($cType === 'set_variable' && array_key_exists('operation', $comp) &&
                            !in_array($comp['operation'], ['set', 'add', 'sub', 'min', 'max'], true)) {
                            $errors[] = ['code'=>'invalid_enum_value', 'field'=>"{$cPath}.operation", 'message'=>'Неизвестная операция.'];
                        }
                        if (array_key_exists('route_value', $comp) && (!is_int($comp['route_value']) || !$isNumber($comp['route_value']))) {
                            $errors[] = ['code'=>'invalid_integer', 'field'=>"{$cPath}.route_value", 'message'=>'Нужно целое 32-битное число.'];
                        }
                        $expressionFields = match ($cType) {
                            'set_variable' => ['value'],
                            'random_variable' => ['minimum', 'maximum'],
                            'branch_random' => ['chance_percent'],
                            'wait' => ['duration'],
                            'mob_attack' => ['damage'],
                            'defeat_mobs' => ['kill_target', 'duration'],
                            default => [],
                        };
                        foreach ($expressionFields as $key) {
                            if (array_key_exists($key, $comp) && !$isNumber($comp[$key], false, $cType === 'mob_attack' && $key === 'damage')) {
                                $errors[] = ['code'=>'invalid_integer', 'field'=>"{$cPath}.{$key}", 'message'=>'Укажите целое число или выражение.'];
                            }
                        }
                        if ($cType === 'check' && !$isExpression($comp['expr'] ?? null)) {
                            $errors[] = ['code'=>'invalid_expression', 'field'=>"{$cPath}.expr", 'message'=>'Укажите выражение условия.'];
                        }
                        if (array_key_exists('entire_group', $comp) && !is_bool($comp['entire_group'])) {
                            $errors[] = ['code' => 'invalid_field_type', 'field' => "{$cPath}.entire_group",
                                'message' => 'Поле entire_group должно быть логическим значением.'];
                        }

                        foreach (['delay', 'execution_time'] as $tickCol) {
                            if (array_key_exists($tickCol, $comp) && $comp[$tickCol] !== null) {
                                if (!is_int($comp[$tickCol]) && !(is_numeric($comp[$tickCol]) && (float)$comp[$tickCol] === floor((float)$comp[$tickCol]))) {
                                    $errors[] = [
                                        'code' => 'invalid_integer',
                                        'field' => "{$cPath}.{$tickCol}",
                                        'message' => "Поле {$tickCol} должно быть целым числом тиков.",
                                    ];
                                } elseif ((int)$comp[$tickCol] < 0) {
                                    $errors[] = [
                                        'code' => 'out_of_range',
                                        'field' => "{$cPath}.{$tickCol}",
                                        'message' => "Поле {$tickCol} не может быть отрицательным.",
                                    ];
                                }
                            }
                        }

                        foreach (['next_step_id', 'true_step_id', 'false_step_id', 'pass_step_id', 'fail_step_id', 'less_step_id', 'equal_step_id', 'greater_step_id', 'out_of_range_step_id', 'no_target_step_id'] as $linkKey) {
                            if (array_key_exists($linkKey, $comp) && !is_string($comp[$linkKey])) {
                                $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$cPath}.{$linkKey}", 'message'=>'ID шага должен быть строкой.'];
                            }
                            if (isset($comp[$linkKey]) && is_string($comp[$linkKey]) && trim($comp[$linkKey]) !== '') {
                                $linkChecks[] = ['field' => "{$cPath}.{$linkKey}", 'target' => trim($comp[$linkKey])];
                            }
                        }
                    }
                }
            }
        }

        if ($triggers !== null) {
            $triggerPath = substr($scopePrefix, 0, -strlen('steps')) . 'triggers';
            if (!is_array($triggers) || !array_is_list($triggers)) {
                $errors[] = ['code'=>'invalid_field_type', 'field'=>$triggerPath, 'message'=>'Триггеры должны быть массивом.'];
            } else {
                foreach ($triggers as $index => $trigger) {
                    $path = "{$triggerPath}[{$index}]";
                    $event = is_array($trigger) ? ($trigger['event'] ?? null) : null;
                    if (!is_string($event) || !array_key_exists($event, $triggerIdFilters)) {
                        $errors[] = ['code'=>'invalid_trigger', 'field'=>"{$path}.event", 'message'=>'Укажите поддерживаемое событие.'];
                        continue;
                    }
                    if (array_key_exists('filter', $trigger) && !is_array($trigger['filter'])) {
                        $errors[] = ['code'=>'invalid_field_type', 'field'=>"{$path}.filter", 'message'=>'Фильтр события должен быть объектом.'];
                    } else {
                        $filter = $trigger['filter'] ?? [];
                        foreach (['item_id', 'quest_id'] as $key) {
                            if (!array_key_exists($key, $filter)) continue;
                            if ($triggerIdFilters[$event] !== $key) {
                                $errors[] = ['code'=>'invalid_trigger', 'field'=>"{$path}.filter.{$key}", 'message'=>'Событие не поддерживает этот фильтр по ID.'];
                            } elseif (!is_int($filter[$key]) || $filter[$key] < 1 || $filter[$key] > 2147483647) {
                                $errors[] = ['code'=>'invalid_integer', 'field'=>"{$path}.filter.{$key}", 'message'=>'Укажите положительный целочисленный ID.'];
                            }
                        }
                    }
                    if (array_key_exists('when', $trigger) && !$isExpression($trigger['when'], true)) {
                        $errors[] = ['code'=>'invalid_expression', 'field'=>"{$path}.when", 'message'=>'Укажите выражение условия.'];
                    }
                    $hasGoto = array_key_exists('goto', $trigger);
                    if ($hasGoto === array_key_exists('do', $trigger)) {
                        $errors[] = ['code'=>'invalid_trigger', 'field'=>$path, 'message'=>'Укажите одно действие триггера.'];
                    } elseif ($hasGoto) {
                        if (!is_string($trigger['goto']) || !isset($stepIds[$trigger['goto']])) {
                            $errors[] = ['code'=>'broken_step_link', 'field'=>"{$path}.goto", 'message'=>'Укажите существующий шаг этого блока.'];
                        }
                    } elseif (!is_array($trigger['do'])) {
                        $errors[] = ['code'=>'invalid_trigger', 'field'=>"{$path}.do", 'message'=>'Укажите действие с переменной.'];
                    } else {
                        if (!is_string($trigger['do']['variable'] ?? null) || preg_match($variablePattern, $trigger['do']['variable']) !== 1) {
                            $errors[] = ['code'=>'invalid_trigger', 'field'=>"{$path}.do.variable", 'message'=>'Укажите имя переменной: латиница, цифры и _, до 48 символов.'];
                        }
                        if (array_key_exists('operation', $trigger['do'])
                            && !in_array($trigger['do']['operation'], ['set', 'add', 'sub', 'min', 'max'], true)) {
                            $errors[] = ['code'=>'invalid_enum_value', 'field'=>"{$path}.do.operation", 'message'=>'Неизвестная операция.'];
                        }
                        if (!$isNumber($trigger['do']['value'] ?? 0, true)) {
                            $errors[] = ['code'=>'invalid_trigger', 'field'=>"{$path}.do.value", 'message'=>'Укажите целое число или выражение.'];
                        }
                    }
                }
            }
        }

        // Сервер не запускает сценарий, если вызовы call_step_id образуют цикл.
        foreach ($phaseCalls as $caller => $call) {
            $seen = [];
            $called = $call['target'];
            while ($called !== null && $called !== (string)$caller && !isset($seen[$called])) {
                $seen[$called] = true;
                $called = $phaseCalls[$called]['target'] ?? null;
            }
            if ($called === (string)$caller) {
                $errors[] = ['code'=>'recursive_phase_call', 'field'=>$call['field'],
                    'message'=>"Вызов фазы из шага «{$caller}» возвращается к нему же — сервер не запустит такой сценарий."];
            }
        }

        foreach ($linkChecks as $link) {
            if ($link['target'] !== '::end' && !isset($stepIds[$link['target']])) {
                $errors[] = [
                    'code' => 'broken_step_link',
                    'field' => $link['field'],
                    'message' => "Ссылка на несуществующий шаг сценария «{$link['target']}».",
                ];
            }
        }
    };

    $steps = $content['steps'] ?? null;
    if ($steps !== null) {
        if (!is_array($steps)) {
            $errors[] = [
                'code' => 'invalid_field_type',
                'field' => 'content.steps',
                'message' => 'Поле steps должно быть массивом (или объектом) шагов сценария.',
            ];
        } else {
            $validateStepGroup($steps, 'content.steps', $content['triggers'] ?? null);
        }
    }

    // group_policy: ровно resolve_after/min_participants/min_ratio; min_ratio — доля 0..1
    // либо процент 0..100 (сервер сам делит процент на 100).
    $validateGroupPolicy = static function (array $block, string $prefix) use (&$errors): void {
        if (!isset($block['group_policy'])) {
            return;
        }
        $policy = $block['group_policy'];
        $field = "{$prefix}.group_policy";
        $valid = is_array($policy) && !array_is_list($policy) && count($policy) === 3
            && isset($policy['resolve_after'], $policy['min_participants'], $policy['min_ratio'])
            && is_int($policy['resolve_after']) && $policy['resolve_after'] >= 1 && $policy['resolve_after'] <= 86400
            && is_int($policy['min_participants']) && $policy['min_participants'] >= 1 && $policy['min_participants'] <= 64
            && (is_int($policy['min_ratio']) || is_float($policy['min_ratio']))
            && $policy['min_ratio'] >= 0 && $policy['min_ratio'] <= 100;
        if (!$valid) {
            $errors[] = ['code' => 'invalid_group_policy', 'field' => $field,
                'message' => 'group_policy: resolve_after 1..86400, min_participants 1..64, min_ratio 0..1 (или 0..100 — проценты).'];
        }
    };
    $validateGroupPolicy($content, 'content');

    foreach ($content as $eventKey => $eventVal) {
        if (!is_string($eventKey) || !str_starts_with($eventKey, 'on_') || !is_array($eventVal)) {
            continue;
        }
        $validateGroupPolicy($eventVal, "content.{$eventKey}");
        if (isset($eventVal['steps'])) {
            if (!is_array($eventVal['steps'])) {
                $errors[] = [
                    'code' => 'invalid_field_type',
                    'field' => "content.{$eventKey}.steps",
                    'message' => "Поле {$eventKey}.steps должно быть массивом шагов.",
                ];
            } else {
                $validateStepGroup($eventVal['steps'], "content.{$eventKey}.steps", $eventVal['triggers'] ?? null);
            }
        }
    }

    $tableToResource = [
        'tw_items_list' => 'items',
        'tw_quests_list' => 'quests',
        'tw_bots_info' => 'bots_info',
        'tw_worlds' => 'worlds',
    ];
    $refs = scenario_extract_references($content);
    $existCache = [];
    $pendingRefs = [];
    foreach ($refs as $ref) {
        $targetTable = $ref['target'];
        $targetRes = $tableToResource[$targetTable] ?? '';
        $id = (int)$ref['id'];

        if ($targetRes !== '' && isset($deletedMap["{$targetRes}:{$id}"])) {
            $errors[] = [
                'code' => 'deleted_reference_target',
                'field' => 'content.' . $ref['path'],
                'message' => "Сценарий ссылается на запись {$targetTable} #{$id}, удаляемую в этом же пакете.",
            ];
            continue;
        }

        if ($id >= 2000000000 && $id <= 2000999999) {
            if (!isset($tempKnown[$id])) {
                $errors[] = [
                    'code' => 'missing_temp_reference',
                    'field' => 'content.' . $ref['path'],
                    'message' => "Временный ID #{$id} отсутствует среди создаваемых записей в этом запросе.",
                ];
            } elseif ($targetRes !== '' && $tempKnown[$id] !== $targetRes) {
                $errors[] = [
                    'code' => 'invalid_reference_target',
                    'field' => 'content.' . $ref['path'],
                    'message' => "Временный ID #{$id} относится к «{$tempKnown[$id]}», а требуется «{$targetRes}».",
                ];
            }
            continue;
        }

        if ($db !== null) {
            $pendingRefs[] = ['table' => $targetTable, 'id' => $id, 'path' => (string)$ref['path']];
        }
    }

    // Пакетная проверка ссылок сценария: 1 SELECT ID FROM tbl WHERE ID IN (...) на таблицу вместо N.
    if ($db !== null && $pendingRefs !== []) {
        $idsByTable = [];
        foreach ($pendingRefs as $pr) {
            $idsByTable[$pr['table']][$pr['id']] = true;
        }
        foreach ($idsByTable as $targetTable => $idSet) {
            $ids = array_keys($idSet);
            $found = [];
            foreach (array_chunk($ids, 200) as $chunk) {
                $ph = implode(', ', array_fill(0, count($chunk), '?'));
                $stmt = $db->prepare("SELECT `ID` FROM `{$targetTable}` WHERE `ID` IN ($ph)");
                if ($stmt) {
                    $stmt->bind_param(str_repeat('i', count($chunk)), ...$chunk);
                    $stmt->execute();
                    $res = $stmt->get_result();
                    while ($res && ($row = $res->fetch_row())) {
                        $found[(int)$row[0]] = true;
                    }
                    $stmt->close();
                } else {
                    foreach ($chunk as $cid) {
                        $found[$cid] = true;
                    }
                }
            }
            foreach ($ids as $cid) {
                $existCache["{$targetTable}:{$cid}"] = isset($found[$cid]);
            }
        }
        foreach ($pendingRefs as $pr) {
            $cacheKey = "{$pr['table']}:{$pr['id']}";
            if (empty($existCache[$cacheKey])) {
                $errors[] = [
                    'code' => 'missing_reference',
                    'field' => 'content.' . $pr['path'],
                    'message' => "Ссылка на несуществующую запись {$pr['table']} #{$pr['id']}.",
                ];
            }
        }
    }

    return [
        'errors' => $errors,
        'warnings' => $warnings,
        'summary' => scenario_extract_summary($content),
        'references' => $refs,
    ];
}

/**
 * Структурированный JSON-diff для двух значений (ограничен по количеству записей,
 * чтобы предпросмотр не раздувался на огромных сценариях).
 *
 * @return array<int, array<string, mixed>>
 */
function scenario_json_diff(mixed $before, mixed $after, string $prefix = '', int $limit = 200): array
{
    $diffs = [];
    $walk = static function (mixed $a, mixed $b, string $path) use (&$walk, &$diffs, $limit): void {
        if (count($diffs) >= $limit) {
            return;
        }
        if ($a === $b) {
            return;
        }
        if (is_array($a) && is_array($b)) {
            $aIsList = array_is_list($a);
            $bIsList = array_is_list($b);
            if ($aIsList && $bIsList) {
                $max = max(count($a), count($b));
                for ($i = 0; $i < $max && count($diffs) < $limit; $i++) {
                    $p = $path === '' ? "[{$i}]" : "{$path}[{$i}]";
                    if (!array_key_exists($i, $a)) {
                        $diffs[] = ['op' => 'add', 'path' => $p, 'after' => $b[$i]];
                    } elseif (!array_key_exists($i, $b)) {
                        $diffs[] = ['op' => 'remove', 'path' => $p, 'before' => $a[$i]];
                    } else {
                        $walk($a[$i], $b[$i], $p);
                    }
                }
                return;
            }
            if (!$aIsList && !$bIsList) {
                $keys = array_unique(array_merge(array_keys($a), array_keys($b)));
                foreach ($keys as $k) {
                    if (count($diffs) >= $limit) {
                        break;
                    }
                    $p = $path === '' ? (string)$k : "{$path}.{$k}";
                    $inA = array_key_exists($k, $a);
                    $inB = array_key_exists($k, $b);
                    if (!$inA) {
                        $diffs[] = ['op' => 'add', 'path' => $p, 'after' => $b[$k]];
                    } elseif (!$inB) {
                        $diffs[] = ['op' => 'remove', 'path' => $p, 'before' => $a[$k]];
                    } else {
                        $walk($a[$k], $b[$k], $p);
                    }
                }
                return;
            }
        }
        $diffs[] = ['op' => 'replace', 'path' => $path !== '' ? $path : '$', 'before' => $a, 'after' => $b];
    };
    $walk($before, $after, $prefix);
    return $diffs;
}

/** @return resource */
function scenario_lock_directory(string $dirReal)
{
    $lockFile = rtrim(sys_get_temp_dir(), '/\\') . DIRECTORY_SEPARATOR . 'mrpg-scenarios-' . sha1($dirReal) . '.lock';
    $lock = @fopen($lockFile, 'c+');
    if ($lock !== false) {
        if (flock($lock, LOCK_EX)) {
            return $lock;
        }
        fclose($lock);
    }
    throw new RuntimeException('Не удалось заблокировать каталог сценариев для записи.');
}

/**
 * Атомарное применение пакета файловых операций (create/update/delete) с блокировкой
 * и резервными копиями для отката при сбое транзакции БД.
 *
 * @param array<int, array<string, mixed>> $ops   Операции resource='scenarios'
 * @param array<int, int>                  $idMap Карта tempId => реальный ID БД
 * @return array{applied:array<int, array<string, mixed>>, history:array<int, array<string, mixed>>, rollback:callable}
 */
function scenario_apply_file_ops(array $ops, array $idMap = [], ?string $baseDir = null): array
{
    if ($ops === []) {
        return ['applied' => [], 'history' => [], 'rollback' => static function (): void {}];
    }

    $dirReal = realpath(scenario_dir($baseDir));
    if ($dirReal === false || !is_dir($dirReal)) {
        throw new RuntimeException('Каталог сценариев не найден.');
    }

    $lockFp = scenario_lock_directory($dirReal);

    $backups = []; // path => ['existed' => bool, 'raw' => ?string]
    $applied = [];
    $history = [];

    $rollback = static function () use (&$backups, $lockFp): void {
        foreach (array_reverse($backups, true) as $path => $state) {
            if ($state['existed']) {
                $tmp = $path . '.rb.' . bin2hex(random_bytes(4));
                if (@file_put_contents($tmp, (string)$state['raw']) !== false) {
                    @rename($tmp, $path);
                } else {
                    @file_put_contents($path, (string)$state['raw']);
                }
            } else {
                if (is_file($path)) {
                    @unlink($path);
                }
            }
        }
        scenario_file_cache_access('clear');
        scenario_index_reset();
        if ($lockFp !== false) {
            flock($lockFp, LOCK_UN);
            fclose($lockFp);
        }
    };

    try {
        foreach ($ops as $op) {
            $type = (string)($op['type'] ?? '');
            $resolved = scenario_resolve_path($op['filename'] ?? '', $dirReal, false);
            if (!$resolved['ok']) {
                throw new RuntimeException((string)$resolved['error']);
            }
            $filename = (string)$resolved['filename'];
            $path = (string)$resolved['path'];

            if (!array_key_exists($path, $backups)) {
                $existed = is_file($path);
                $prevRaw = $existed ? @file_get_contents($path) : null;
                if ($existed && !is_string($prevRaw)) {
                    throw new RuntimeException("Не удалось прочитать текущий файл сценария «{$filename}».");
                }
                $backups[$path] = ['existed' => $existed, 'raw' => $prevRaw];
            }

            $prevRaw = $backups[$path]['raw'];
            $prevDecoded = is_string($prevRaw) ? json_decode($prevRaw, true) : null;
            $prevData = is_array($prevDecoded) ? $prevDecoded : [];

            if ($type === 'delete') {
                if (!is_file($path)) {
                    continue;
                }
                if (!@unlink($path)) {
                    throw new RuntimeException("Не удалось удалить файл сценария «{$filename}».");
                }
                scenario_file_cache_access('clear');
                scenario_index_forget($filename);
                $applied[] = [
                    'type' => 'delete',
                    'resource' => 'scenarios',
                    'filename' => $filename,
                    'id' => null,
                    'data' => [],
                ];
                $history[] = [
                    'type' => 'delete',
                    'resource' => 'scenarios',
                    'filename' => $filename,
                    'id' => 0,
                    'label' => $filename,
                    'before' => $prevData,
                    'after' => [],
                ];
                continue;
            }

            if ($type === 'create' && is_file($path)) {
                throw new RuntimeException("Файл сценария «{$filename}» уже существует.");
            }
            if ($type === 'update' && !is_file($path)) {
                throw new RuntimeException("Файл сценария «{$filename}» не найден.");
            }

            $rawContent = $op['data']['content'] ?? ($op['data'] ?? null);
            $norm = scenario_normalize_content($rawContent);
            if (!$norm['ok']) {
                throw new RuntimeException((string)$norm['error']);
            }
            $finalContent = $idMap ? scenario_remap_references($norm['content'], $idMap) : $norm['content'];
            $json = json_encode($finalContent, JSON_UNESCAPED_UNICODE | JSON_PRETTY_PRINT) . "\n";
            if (!is_string($json) || strlen($json) > SCENARIO_MAX_BYTES) {
                throw new RuntimeException("Сценарий «{$filename}» превышает лимит размера или не сериализуется.");
            }

            $tmpPath = $dirReal . DIRECTORY_SEPARATOR . '.tmp_' . bin2hex(random_bytes(8)) . '.json';
            if (@file_put_contents($tmpPath, $json, LOCK_EX) === false) {
                @unlink($tmpPath);
                throw new RuntimeException("Не удалось записать временный файл сценария «{$filename}».");
            }
            if (!@rename($tmpPath, $path)) {
                @unlink($tmpPath);
                throw new RuntimeException("Не удалось сохранить файл сценария «{$filename}».");
            }
            scenario_file_cache_access('clear');
            scenario_index_forget($filename);

            $applied[] = [
                'type' => $type,
                'resource' => 'scenarios',
                'filename' => $filename,
                'id' => null,
                'sha256' => hash('sha256', $json),
                'data' => ['content' => $finalContent],
            ];
            $history[] = [
                'type' => $type,
                'resource' => 'scenarios',
                'filename' => $filename,
                'id' => 0,
                'label' => $filename,
                'before' => $type === 'update' ? $prevData : [],
                'after' => $finalContent,
            ];
        }

        // Отпускаем lock только после успешного завершения вызывающего кода (или через commit/rollback closure).
        $release = static function () use ($lockFp): void {
            if ($lockFp !== false) {
                flock($lockFp, LOCK_UN);
                fclose($lockFp);
            }
        };

        return [
            'applied' => $applied,
            'history' => $history,
            'commit' => $release,
            'rollback' => $rollback,
        ];
    } catch (Throwable $e) {
        $rollback();
        throw $e;
    }
}

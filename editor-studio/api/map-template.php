<?php
// Map templates for DDNet/Teeworlds .map files.
//
// Templates are server-stored snapshots of a world's map. An administrator
// creates a template in the theme editor; in the theme editor a user applies
// one or more templates to a world's map, choosing where the template's
// layers are inserted (top/bottom or above/below a selected layer).
//
// Endpoint: api/map-template.php (administrator only)
//   GET  ?action=list                      — templates + worlds for the editor
//   GET  ?action=thumb&id=<id>             — the template's thumbnail PNG
//   GET  ?action=map&world=<ID>            — the map's visual structure (layers)
//   POST ?action=create                    — create a template from a world's map
//   POST ?action=preview                   — dry run (no file writes)
//   POST ?action=apply                     — apply a template to a world's map
//   POST ?action=update                    — update name/description/thumbnail
//   POST ?action=delete                    — delete a template
//
// A template carries images, animations (envelopes + points) and every
// importable visual layer, following the same append pattern as the theme
// system (map-theme-lib.php). Gameplay and sound layers are never imported.
declare(strict_types=1);
require_once __DIR__ . '/db-core.php';
require_once __DIR__ . '/map-datafile.php';
require_once __DIR__ . '/map-theme-lib.php';
require_once __DIR__ . '/map-template-lib.php';
require_once __DIR__ . '/map-shared.php';

bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN]);

const MAP_TEMPLATE_STATE_FILE = 'map-template-state.json';

function map_template_data_dir(): string
{
    return __DIR__ . '/../data';
}

function map_template_root(): string
{
    return map_template_data_dir() . '/map-templates';
}

function map_template_state_path(): string
{
    return map_template_data_dir() . '/' . MAP_TEMPLATE_STATE_FILE;
}

function map_template_http_fail(string $code, string $message, int $status): never
{
    respond(['ok' => false, 'code' => $code, 'error' => $message], $status);
}

/**
 * World row + resolved local map file. Returns null when the world has no map
 * file or it is not locally reachable (caller decides it is an error).
 */
function map_template_world_map(int $worldId, bool $requireWritable = false): ?array
{
    $mysqli = db_connect();
    $stmt = $mysqli->prepare('SELECT Path FROM tw_worlds WHERE ID = ? LIMIT 1');
    if ($stmt === false) {
        $mysqli->close();
        return null;
    }
    $stmt->bind_param('i', $worldId);
    $stmt->execute();
    $result = $stmt->get_result();
    $row = $result !== false ? $result->fetch_assoc() : null;
    $stmt->close();
    $mysqli->close();
    $relative = is_array($row) ? trim((string)($row['Path'] ?? '')) : '';
    if ($relative === '') {
        return null;
    }
    $root = map_shared_maps_dir();
    if ($root === null) {
        return null;
    }
    $file = ddnet_map_resolve($root, $relative);
    if ($file === null) {
        $file = ddnet_map_resolve($root, basename(str_replace('\\', '/', $relative)));
    }
    if ($file === null) {
        return null;
    }
    if ($requireWritable && (!is_writable($file) || !is_writable(dirname($file)))) {
        return null;
    }
    return ['worldId' => $worldId, 'path' => $relative, 'file' => $file, 'relative' => $relative];
}

/** Read the target map for preview/apply. Fails with HTTP codes. */
function map_template_target_bytes(int $worldId, bool $requireWritable): string
{
    $info = map_template_world_map($worldId, $requireWritable);
    if ($info === null) {
        if ($requireWritable) {
            map_template_http_fail('map_readonly', 'Оформление доступно только для локальной папки карт с правом записи; удалённый map-api пока доступен только для чтения.', 409);
        }
        map_template_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    }
    $bytes = @file_get_contents($info['file']);
    if (!is_string($bytes) || $bytes === '') {
        map_template_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    }
    if (strlen($bytes) > MAP_TEMPLATE_MAX_BYTES) {
        map_template_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
    }
    return $bytes;
}

/** Load + validate a template; returns its manifest + bytes or fails with 404. */
function map_template_load_or_fail(string $id): array
{
    if (!map_template_valid_id($id)) {
        map_template_http_fail('bad_name', 'Некорректный идентификатор шаблона.', 400);
    }
    $loaded = map_template_load(map_template_root(), $id);
    if ($loaded === null) {
        map_template_http_fail('template_missing', 'Шаблон не найден.', 404);
    }
    $bytes = $loaded['sourceBytes'];
    if (hash('sha256', $bytes) !== (string)($loaded['manifest']['sourceSha256'] ?? '')) {
        map_template_http_fail('template_corrupt', 'Карта шаблона повреждена или изменена.', 400);
    }
    return $loaded;
}

function map_template_do_apply(int $worldId, string $templateId, string $position, ?int $layerOrdinal, string $expectedSha, bool $isDryRun): array
{
    if (preg_match('/^[a-f0-9]{64}$/', $expectedSha) !== 1) {
        map_template_http_fail('map_hash', 'Не передана контрольная сумма текущей карты.', 400);
    }
    $info = map_template_world_map($worldId, !$isDryRun);
    if ($info === null) {
        map_template_http_fail('map_readonly', 'Оформление доступно только для локальной папки карт с правом записи.', 409);
    }
    $lockDir = map_template_data_dir() . '/map-locks';
    $backupDir = map_template_data_dir() . '/map-backups';
    foreach ([$lockDir, $backupDir] as $dir) {
        if (!is_dir($dir) && !@mkdir($dir, 0700, true) && !is_dir($dir)) {
            throw new EditorUserError('Не удалось создать служебную папку оформления карты.');
        }
    }
    if (!is_file($backupDir . '/.htaccess')) {
        @file_put_contents($backupDir . '/.htaccess', "Require all denied\n");
    }
    $file = $info['file'];
    $lock = map_theme_lock($lockDir, $file);
    try {
        clearstatcache(true, $file);
        $currentBytes = @file_get_contents($file);
        if (!is_string($currentBytes) || $currentBytes === '') {
            throw new EditorUserError('Не удалось прочитать файл карты.');
        }
        if (strlen($currentBytes) > MAP_TEMPLATE_MAX_BYTES) {
            map_template_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
        }
        $currentHash = hash('sha256', $currentBytes);
        if (!hash_equals($expectedSha, $currentHash)) {
            map_template_http_fail('map_conflict', 'Карта изменилась после открытия. Обновите данные мира и повторите применение.', 409);
        }

        $loaded = map_template_load_or_fail($templateId);
        $result = map_template_apply_bytes($currentBytes, $loaded['sourceBytes'], $position, $layerOrdinal);

        $newBytes = $result['bytes'];
        $newHash = hash('sha256', $newBytes);
        $changed = $newHash !== $currentHash;

        if (!$isDryRun && $changed) {
            map_theme_backup($backupDir, $worldId, $info['relative'], $currentBytes);
            map_theme_prune_backups($backupDir, $worldId, 10);
            clearstatcache(true, $file);
            $latestHash = @hash_file('sha256', $file);
            if (!is_string($latestHash) || !hash_equals($expectedSha, $latestHash)) {
                map_template_http_fail('map_conflict', 'Карта изменилась во время сохранения. Обновите данные мира и повторите попытку.', 409);
            }
            map_theme_atomic_replace($file, $newBytes);
            clearstatcache(true, $file);
        }

        $state = map_shared_state_read(map_template_state_path());
        if (!$isDryRun && $changed) {
            $prev = is_array($state['worlds'][(string)$worldId] ?? null) ? $state['worlds'][(string)$worldId] : [];
            $state['worlds'][(string)$worldId] = [
                'placements' => $prev['placements'] ?? [],
                'template' => $loaded['manifest']['id'],
                'templateName' => $loaded['manifest']['name'],
                'appliedAt' => gmdate('c'),
                'appliedSha256' => $newHash,
                'position' => $position,
                'insertAt' => $result['info']['insert_at'] ?? null,
            ];
            map_shared_state_write(map_template_state_path(), $state, 'состояние шаблонов');
        }

        if (!$isDryRun && $changed && function_exists('editor_audit')) {
            editor_audit('map.template.apply', '', [
                'world_id' => $worldId,
                'template' => $loaded['manifest']['id'],
                'position' => $position,
                'bytes' => strlen($newBytes),
            ]);
        }

        return [
            'ok' => true,
            'changed' => $changed,
            'sha256' => $newHash,
            'bytes' => strlen($newBytes),
            'info' => $result['info'],
            'template' => ['id' => $loaded['manifest']['id'], 'name' => $loaded['manifest']['name']],
        ];
    } finally {
        map_theme_unlock($lock);
    }
}

/** Visual map structure used by the editor's insertion picker. Never exposes gameplay values. */
function map_template_map_payload(int $worldId): array
{
    $info = map_template_world_map($worldId, false);
    if ($info === null) {
        map_template_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    }
    $bytes = @file_get_contents($info['file']);
    if (!is_string($bytes) || $bytes === '') {
        map_template_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
    }
    if (strlen($bytes) > MAP_TEMPLATE_MAX_BYTES) {
        map_template_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
    }
    try {
        $model = map_theme_model_read($bytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);
        $desc = map_theme_describe_map($model);
    } catch (EditorUserError $e) {
        map_template_http_fail('map_invalid', $e->getMessage(), 400);
    }
    $layers = [];
    foreach ($desc['layers'] as $index => $layer) {
        $imageName = null;
        if ($layer['image'] >= 0 && isset($desc['images'][$layer['image']])) {
            $imageName = (string)$desc['images'][$layer['image']]['name'];
        }
        $layers[] = [
            'ordinal' => $index,
            'kind' => $layer['kind'],
            'name' => $layer['name'],
            'isVisual' => $layer['isVisual'],
            'groupOrdinal' => $layer['groupOrdinal'],
            'groupName' => $layer['groupName'],
            'image' => $imageName,
        ];
    }
    $groups = [];
    foreach ($desc['groups'] as $gIdx => $group) {
        if (isset($desc['gameplay_groups'][$gIdx])) {
            // Groups with gameplay layers are still renderable for the picker
            // (the admin needs to know where to insert around them).
            $groups[] = [
                'ordinal' => $gIdx,
                'name' => $group['name'],
                'startLayer' => $group['startLayer'],
                'numLayers' => $group['numLayers'],
                'gameplay' => true,
            ];
            continue;
        }
        $groups[] = [
            'ordinal' => $gIdx,
            'name' => $group['name'],
            'startLayer' => $group['startLayer'],
            'numLayers' => $group['numLayers'],
            'gameplay' => false,
        ];
    }
    $state = map_shared_state_read(map_template_state_path());
    $worldState = $state['worlds'][(string)$worldId] ?? null;
    return [
        'worldId' => $worldId,
        'path' => $info['path'],
        'layers' => $layers,
        'groups' => $groups,
        'sha256' => hash('sha256', $bytes),
        'state' => is_array($worldState) ? $worldState : null,
    ];
}

// ── Routing ──────────────────────────────────────────────────────────────────

$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$action = (string)($_GET['action'] ?? '');

try {
    if ($method === 'GET') {
        if ($action === 'list' || $action === '') {
            editor_release_session_lock();
            $rawWorld = (string)($_GET['world'] ?? '');
            $worldId = $rawWorld === '' ? null : filter_var($rawWorld, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($rawWorld !== '' && $worldId === false) {
                map_template_http_fail('bad_world', 'Некорректный номер мира.', 400);
            }
            $templates = map_template_list(map_template_root());
            $state = map_shared_state_read(map_template_state_path());
            respond([
                'ok' => true,
                'selectedWorld' => $worldId,
                'templates' => $templates,
                'worlds' => map_shared_worlds_for_ui(),
                'state' => $state['worlds'],
            ]);
        }
        if ($action === 'thumb') {
            editor_release_session_lock();
            $templateId = (string)($_GET['id'] ?? '');
            $loaded = map_template_load_or_fail($templateId);
            if ($loaded['thumbnailPath'] === null) {
                map_template_http_fail('thumb_missing', 'Снимок шаблона не найден.', 404);
            }
            map_shared_send_png($loaded['thumbnailPath'], 'thumb_missing', 'Файл снимка шаблона не найден.', 'map_template_http_fail');
        }
        if ($action === 'map') {
            editor_release_session_lock();
            $worldId = filter_var((string)($_GET['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($worldId === false) {
                map_template_http_fail('bad_world', 'Некорректный номер мира.', 400);
            }
            respond(['ok' => true] + map_template_map_payload((int)$worldId));
        }
        map_template_http_fail('bad_action', 'Неизвестное действие.', 400);
    }

    if ($method !== 'POST') {
        header('Allow: GET, POST');
        map_template_http_fail('method_not_allowed', 'Метод запроса не поддерживается.', 405);
    }
    require_same_origin_json_post();
    editor_release_session_lock();
    $body = editor_read_json_body(16 * 1024 * 1024);
    $action = (string)($body['action'] ?? $action);

    if ($action === 'save-placement') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        $templateId = (string)($body['template'] ?? '');
        $position = (string)($body['position'] ?? '');
        $layer = $body['layer'] ?? null;
        if ($worldId === false || !map_template_valid_id($templateId)) map_template_http_fail('bad_name', 'Некорректный мир или шаблон.', 400);
        if (!in_array($position, ['top', 'bottom', 'above', 'below'], true)) map_template_http_fail('bad_position', 'Некорректное место вставки.', 400);
        if (in_array($position, ['above', 'below'], true)) {
            $layer = filter_var($layer, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($layer === false) map_template_http_fail('bad_position', 'Выберите слой для вставки.', 400);
        } else $layer = null;
        $state = map_shared_state_read(map_template_state_path());
        $key = (string)(int)$worldId;
        $entry = is_array($state['worlds'][$key] ?? null) ? $state['worlds'][$key] : [];
        $placements = is_array($entry['placements'] ?? null) ? $entry['placements'] : [];
        $placements[$templateId] = ['position' => $position, 'layer' => $layer];
        $entry['placements'] = $placements;
        $state['worlds'][$key] = $entry;
        map_shared_state_write(map_template_state_path(), $state, 'позиции шаблонов карты');
        respond(['ok' => true, 'placements' => $placements]);
    }

    if ($action === 'create') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) {
            map_template_http_fail('bad_world', 'Для создания шаблона выберите мир.', 400);
        }
        $info = map_template_world_map((int)$worldId, false);
        if ($info === null) {
            map_template_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
        }
        $bytes = @file_get_contents($info['file']);
        if (!is_string($bytes) || $bytes === '') {
            map_template_http_fail('map_missing', 'Файл карты мира не найден в локальной папке карт.', 404);
        }
        if (strlen($bytes) > MAP_TEMPLATE_MAX_BYTES) {
            map_template_http_fail('map_too_large', 'Карта превышает лимит 48 МиБ.', 413);
        }
        // Source file must be a real DDNet v4 map with layers — templates are
        // visual content.
        try {
            map_theme_model_read($bytes, MAP_TEMPLATE_MAX_BYTES, MAP_THEME_MAX_UNCOMPRESSED);
        } catch (Throwable $e) {
            map_template_http_fail('map_invalid', 'Источник шаблона не является корректной картой: ' . $e->getMessage(), 400);
        }
        $input = [
            'id' => (string)($body['id'] ?? ''),
            'name' => (string)($body['name'] ?? ''),
            'description' => (string)($body['description'] ?? ''),
            'thumbData' => (string)($body['thumbData'] ?? ''),
        ];
        $result = map_template_create(map_template_root(), (int)$worldId, $info['relative'], $bytes, $input);
        if (function_exists('editor_audit')) {
            editor_audit('map.template.save', '', ['world_id' => (int)$worldId, 'template' => $result['manifest']['id'], 'name' => $result['manifest']['name']]);
        }
        respond(['ok' => true, 'template' => $result['manifest']]);
    }

    if ($action === 'update') {
        $templateId = (string)($body['id'] ?? '');
        if (!map_template_valid_id($templateId)) {
            map_template_http_fail('bad_name', 'Некорректный идентификатор шаблона.', 400);
        }
        $input = [];
        if (array_key_exists('name', $body)) {
            $input['name'] = (string)$body['name'];
        }
        if (array_key_exists('description', $body)) {
            $input['description'] = (string)$body['description'];
        }
        if (array_key_exists('image', $body)) {
            $input['image'] = (string)$body['image'];
        }
        $result = map_template_update(map_template_root(), $templateId, $input);
        if (function_exists('editor_audit')) {
            editor_audit('map.template.update', '', ['template' => $templateId]);
        }
        respond(['ok' => true, 'template' => $result['manifest']]);
    }

    if ($action === 'delete') {
        $templateId = (string)($body['id'] ?? '');
        if (!map_template_valid_id($templateId)) {
            map_template_http_fail('bad_name', 'Некорректный идентификатор шаблона.', 400);
        }
        $state = map_shared_state_read(map_template_state_path());
        foreach ($state['worlds'] as $worldId => $entry) {
            if (is_array($entry) && ($entry['template'] ?? null) === $templateId) {
                map_template_http_fail('template_in_use', 'Шаблон применён к карте мира. Сначала отмените применение в редакторе карт.', 409);
            }
        }
        $deleted = map_template_delete(map_template_root(), $templateId);
        if (function_exists('editor_audit')) {
            editor_audit('map.template.delete', '', ['template' => $templateId, 'deleted' => $deleted]);
        }
        respond(['ok' => true, 'deleted' => $deleted]);
    }

    if ($action === 'preview') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) {
            map_template_http_fail('bad_world', 'Некорректный номер мира.', 400);
        }
        $templateId = (string)($body['template'] ?? '');
        $position = (string)($body['position'] ?? 'bottom');
        if ($position !== 'top' && $position !== 'bottom' && $position !== 'above' && $position !== 'below') {
            map_template_http_fail('bad_position', 'Некорректная позиция слоёв.', 400);
        }
        $layerOrdinal = null;
        if ($position === 'above' || $position === 'below') {
            $rawOrdinal = $body['layerOrdinal'] ?? null;
            $layerOrdinal = filter_var($rawOrdinal, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($layerOrdinal === false) {
                map_template_http_fail('bad_position', 'Не выбран слой для позиционирования.', 400);
            }
        }
        $expectedSha = strtolower(trim((string)($body['base_sha256'] ?? '')));
        $result = map_template_do_apply((int)$worldId, $templateId, $position, $layerOrdinal, $expectedSha, true);
        respond(['ok' => true, 'changed' => $result['changed'], 'sha256' => $result['sha256'], 'bytes' => $result['bytes'], 'info' => $result['info'], 'template' => $result['template']]);
    }

    if ($action === 'apply') {
        $worldId = filter_var((string)($body['world'] ?? ''), FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
        if ($worldId === false) {
            map_template_http_fail('bad_world', 'Некорректный номер мира.', 400);
        }
        $templateId = (string)($body['template'] ?? '');
        $position = (string)($body['position'] ?? 'bottom');
        if ($position !== 'top' && $position !== 'bottom' && $position !== 'above' && $position !== 'below') {
            map_template_http_fail('bad_position', 'Некорректная позиция слоёв.', 400);
        }
        $layerOrdinal = null;
        if ($position === 'above' || $position === 'below') {
            $rawOrdinal = $body['layerOrdinal'] ?? null;
            $layerOrdinal = filter_var($rawOrdinal, FILTER_VALIDATE_INT, ['options' => ['min_range' => 0]]);
            if ($layerOrdinal === false) {
                map_template_http_fail('bad_position', 'Не выбран слой для позиционирования.', 400);
            }
        }
        $expectedSha = strtolower(trim((string)($body['base_sha256'] ?? '')));
        respond(map_template_do_apply((int)$worldId, $templateId, $position, $layerOrdinal, $expectedSha, false));
    }

    map_template_http_fail('bad_action', 'Неизвестное действие.', 400);
} catch (EditorUserError $e) {
    editor_internal_error($e, $e->getMessage(), 400);
} catch (Throwable $e) {
    editor_internal_error($e, 'Не удалось выполнить операцию с шаблоном карты. Попробуйте ещё раз; если ошибка повторится — сообщите администратору.', 500);
}

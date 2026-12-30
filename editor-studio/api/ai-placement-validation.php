<?php
// Integration of placement checks into read-only operation validation.

declare(strict_types=1);

require_once __DIR__ . '/placement.php';

/** @return array<string, mixed>|null */
function ai_placement_db_spec(string $resource): ?array
{
    $specs = [
        'bots_npc' => ['kind' => 'npc', 'x' => 'PosX', 'y' => 'PosY'],
        'quest_bots' => ['kind' => 'quest_bot', 'x' => 'PosX', 'y' => 'PosY'],
        'bots_mobs' => ['kind' => 'mob', 'x' => 'PositionX', 'y' => 'PositionY', 'radius' => 'Radius'],
        'warehouses' => ['kind' => 'warehouse', 'x' => 'PosX', 'y' => 'PosY'],
        'aethers' => ['kind' => 'point', 'x' => 'TeleX', 'y' => 'TeleY'],
        'dungeons' => ['kind' => 'point', 'x' => 'DoorX', 'y' => 'DoorY'],
        'quest_boards' => ['kind' => 'quest_board', 'x' => 'PosX', 'y' => 'PosY'],
    ];
    return $specs[$resource] ?? null;
}

function ai_placement_db_touched(string $resource, array $rawData): bool
{
    $spec = ai_placement_db_spec($resource);
    if ($spec === null) {
        return false;
    }
    $fields = [$spec['x'], $spec['y'], 'WorldID'];
    if (isset($spec['radius'])) {
        $fields[] = $spec['radius'];
    }
    foreach ($fields as $field) {
        if (array_key_exists($field, $rawData)) {
            return true;
        }
    }
    return false;
}

/** @return array{errors:array<int,array<string,mixed>>,warnings:array<int,array<string,mixed>>} */
function ai_placement_validation_result(array $result, int $operationIndex, string $resource, string $fieldPrefix = 'data'): array
{
    $errors = [];
    $warnings = [];
    foreach (($result['issues'] ?? []) as $issue) {
        $issue['operationIndex'] = $operationIndex;
        $issue['op_index'] = $operationIndex;
        $issue['resource'] = $resource;
        $issue['path'] = isset($issue['field']) ? $fieldPrefix . '.' . $issue['field'] : $fieldPrefix;
        $issue['message_ru'] ??= $issue['message'] ?? '';
        $issue['hint'] ??= 'Проверьте placement и повторите validate.';
        $issue['placement'] = [
            'verdict' => $result['verdict'],
            'spawn_mode' => $result['spawn_mode'] ?? null,
            'map_sha256' => $result['map']['sha256'] ?? null,
            // Visibility: the front layer / foreground decor the game draws over characters.
            'visibility' => $result['visibility'] ?? null,
            'nearest_standable' => $result['nearest_standable'] ?? null,
            'alternatives' => $result['alternatives'] ?? [],
        ];
        if (($issue['severity'] ?? 'error') === 'error') {
            $errors[] = $issue;
        } else {
            $warnings[] = $issue;
        }
    }
    return ['errors' => $errors, 'warnings' => $warnings];
}

/** @return array{errors:array<int,array<string,mixed>>,warnings:array<int,array<string,mixed>>} */
function ai_placement_validate_db_operation(
    ?mysqli $db,
    string $resource,
    string $operationType,
    array $rawData,
    ?array $existingRow,
    int $operationIndex,
    string $role,
    ?array $guestPages,
    ?callable $loadWorld = null,
    ?int $tempId = null
): array {
    $empty = ['errors' => [], 'warnings' => []];
    $spec = ai_placement_db_spec($resource);
    if ($spec === null || $operationType === 'delete' || !ai_placement_db_touched($resource, $rawData)) {
        return $empty;
    }
    if (!ai_can_read_resource('maps', $role, $guestPages)) {
        $warning = ai_placement_issue('placement_maps_forbidden', 'Проверка placements пропущена: ресурс maps недоступен для этой учётной записи.', 'warn', 'WorldID');
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
    }

    $record = [];
    if ($existingRow !== null) {
        $R = editor_resources()[$resource] ?? null;
        if (is_array($R)) {
            $record = decode_json_cols($existingRow, $R['json'] ?? []);
        } else {
            $record = $existingRow;
        }
    }
    $record = array_merge($record, $rawData);
    $x = ai_placement_numeric_int($record[$spec['x']] ?? null);
    $y = ai_placement_numeric_int($record[$spec['y']] ?? null);
    if ($x === null || $y === null) {
        $warning = ai_placement_issue('placement_coordinates_incomplete', 'Для placements нужно два целочисленных координаты.', 'warn', $spec['x']);
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
    }
    $world = $record['WorldID'] ?? null;
    if ($world === null || $world === '') {
        $warning = ai_placement_issue('placement_world_unknown', 'WorldID не задан; невозможно выбрать карту для placements.', 'warn', 'WorldID');
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
    }
    if (!is_numeric($world) || (int)$world < 0 || is_guest_temp_id((int)$world)) {
        $warning = ai_placement_issue('placement_world_reference_pending', 'WorldID ещё является временной ссылкой; placement будет проверен после разрешения ссылок.', 'warn', 'WorldID');
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
    }
    if ($db === null) {
        $warning = ai_placement_issue('placement_db_unavailable', 'База данных недоступна для загрузки карты; placements не проверены.', 'warn', 'WorldID');
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
    }

    try {
        $ctx = $loadWorld ? $loadWorld((int)$world) : ai_placement_load_context($db, (int)$world, null, $role, $guestPages);
        if (empty($ctx['available'])) {
            $warning = ai_placement_issue('placement_map_unavailable', (string)($ctx['reason'] ?? 'Карта мира недоступна.'), 'warn', 'WorldID', ['suggested_fix' => 'Настройте maps_dir/map-api и повторите validate.']);
            return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
        }
        $input = ['px' => [$x, $y], 'id' => $operationType === 'create'
            ? ($tempId ?? GUEST_TEMP_ID_BASE) : (int)($record['ID'] ?? 0)];
        if (in_array($spec['kind'], ['warehouse', 'quest_board'], true)) {
            $key = $spec['kind'] === 'warehouse' ? 'warehouses' : 'quest_boards_all';
            $rows = $ctx[$key];
            $candidate = ['id' => $input['id'], 'x' => $x, 'y' => $y, 'world_id' => (int)$world];
            foreach ($rows as $offset => $row) {
                if ((int)($row['id'] ?? $row['ID'] ?? 0) === $input['id']) {
                    $rows[$offset] = $candidate;
                    $candidate = null;
                    break;
                }
            }
            if ($candidate !== null) $rows[] = $candidate;
            $ctx[$key] = $rows;
        }
        if (isset($spec['radius'])) {
            $input['radius'] = ai_placement_numeric_int($record[$spec['radius']] ?? 0) ?? 0;
        }
        $result = ai_placement_check_context($ctx, $spec['kind'], $input);
        if (empty($result['ok'])) {
            $warning = ai_placement_issue((string)($result['code'] ?? 'placement_invalid'), (string)($result['message'] ?? 'Некорректная placement'), 'warn', $spec['x']);
            return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
        }
        foreach ($result['issues'] as &$issue) {
            if (in_array($issue['field'] ?? null, [null, 'PosX', 'PositionX'], true)) $issue['field'] = $spec['x'];
        }
        unset($issue);
        return ai_placement_validation_result($result, $operationIndex, $resource);
    } catch (Throwable $e) {
        $warning = ai_placement_issue('placement_map_error', 'Не удалось выполнить placement: ' . $e->getMessage(), 'warn', 'WorldID');
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => $resource])]];
    }
}

/**
 * Find explicit position objects in scenario JSON. Only objects with a real
 * position/px/tile pair are considered; arbitrary x/y fields are not guessed.
 *
 * @return array<int,array<string,mixed>>
 */
function ai_placement_scenario_positions(mixed $node, string $path = 'content', ?int $inheritedWorld = null): array
{
    if (!is_array($node)) {
        return [];
    }
    $world = $inheritedWorld;
    foreach (['world_id', 'WorldID', 'worldId'] as $key) {
        if (isset($node[$key]) && is_numeric($node[$key]) && (int)$node[$key] >= 0 && !is_guest_temp_id((int)$node[$key])) {
            $world = (int)$node[$key];
            break;
        }
    }
    $out = [];
    $position = $node['position'] ?? null;
    $coordinate = null;
    if (is_array($position)) {
        if (isset($position['px']) || isset($position['tile'])) {
            $coordinate = $position;
        } elseif (isset($position['x'], $position['y'])) {
            $coordinate = ['px' => [$position['x'], $position['y']]];
        }
    } elseif (isset($node['px']) || isset($node['tile'])) {
        $coordinate = $node;
    }
    if ($coordinate !== null) {
        $type = strtolower((string)($node['type'] ?? ($node['component'] ?? ($node['component_type'] ?? ''))));
        $kind = 'point';
        if (str_contains($type, 'mob')) {
            $kind = 'mob';
        } elseif (str_contains($type, 'npc')) {
            $kind = 'npc';
        }
        $item = ['path' => $path . '.position', 'kind' => $kind, 'coordinate' => $coordinate, 'world_id' => $world];
        if (isset($node['radius']) && is_numeric($node['radius'])) {
            $item['radius'] = (int)$node['radius'];
        }
        $out[] = $item;
    }
    foreach ($node as $key => $value) {
        if ($key === 'position' || $key === 'px' || $key === 'tile') {
            continue;
        }
        if (is_array($value)) {
            $out = array_merge($out, ai_placement_scenario_positions($value, $path . '.' . $key, $world));
        }
    }
    return $out;
}

/** @return array{errors:array<int,array<string,mixed>>,warnings:array<int,array<string,mixed>>} */
function ai_placement_validate_scenario_operation(
    ?mysqli $db,
    mixed $content,
    int $operationIndex,
    string $role,
    ?array $guestPages,
    ?int $defaultWorld = null,
    ?callable $loadWorld = null
): array {
    $empty = ['errors' => [], 'warnings' => []];
    if (!is_array($content) || !ai_can_read_resource('maps', $role, $guestPages)) {
        return $empty;
    }
    $positions = ai_placement_scenario_positions($content);
    if ($positions === []) {
        return $empty;
    }
    if ($db === null) {
        $warning = ai_placement_issue('placement_db_unavailable', 'База данных недоступна; позиции сценария не проверены.', 'warn', 'content');
        return ['errors' => [], 'warnings' => [array_merge($warning, ['operationIndex' => $operationIndex, 'op_index' => $operationIndex, 'resource' => 'scenarios'])]];
    }
    $contexts = [];
    $errors = [];
    $warnings = [];
    foreach ($positions as $position) {
        $world = $position['world_id'] ?? $defaultWorld;
        if ($world === null) {
            $warning = ai_placement_issue('placement_scenario_world_unknown', 'У позиции сценария не найден WorldID; карта не выбрана.', 'warn', null, ['path' => $position['path']]);
            $warning['operationIndex'] = $operationIndex;
            $warning['op_index'] = $operationIndex;
            $warning['resource'] = 'scenarios';
            $warnings[] = $warning;
            continue;
        }
        try {
            if (!isset($contexts[$world])) {
                $contexts[$world] = $loadWorld ? $loadWorld((int)$world) : ai_placement_load_context($db, (int)$world, null, $role, $guestPages);
            }
            $ctx = $contexts[$world];
            if (empty($ctx['available'])) {
                $warning = ai_placement_issue('placement_map_unavailable', (string)($ctx['reason'] ?? 'Карта сценария недоступна.'), 'warn', null, ['path' => $position['path']]);
                $warning['operationIndex'] = $operationIndex;
                $warning['op_index'] = $operationIndex;
                $warning['resource'] = 'scenarios';
                $warnings[] = $warning;
                continue;
            }
            $coordinate = $position['coordinate'];
            if (isset($position['radius'])) {
                $coordinate['radius'] = $position['radius'];
            }
            $result = ai_placement_check_context($ctx, $position['kind'], $coordinate);
            if (empty($result['ok'])) {
                $warning = ai_placement_issue((string)($result['code'] ?? 'placement_invalid'), (string)($result['message'] ?? 'Некорректная позиция сценария.'), 'warn', null, ['path' => $position['path']]);
                $warning['operationIndex'] = $operationIndex;
                $warning['op_index'] = $operationIndex;
                $warning['resource'] = 'scenarios';
                $warnings[] = $warning;
                continue;
            }
            $checked = ai_placement_validation_result($result, $operationIndex, 'scenarios', $position['path']);
            foreach ($checked['errors'] as $issue) {
                $issue['path'] = $position['path'];
                $errors[] = $issue;
            }
            foreach ($checked['warnings'] as $issue) {
                $issue['path'] = $position['path'];
                $warnings[] = $issue;
            }
        } catch (Throwable $e) {
            $warning = ai_placement_issue('placement_map_error', 'Не удалось проверить позицию сценария: ' . $e->getMessage(), 'warn', null, ['path' => $position['path']]);
            $warning['operationIndex'] = $operationIndex;
            $warning['op_index'] = $operationIndex;
            $warning['resource'] = 'scenarios';
            $warnings[] = $warning;
        }
    }
    return ['errors' => $errors, 'warnings' => $warnings];
}

<?php
// Read-only retrieval over current scenario files and permitted embedded scenarios.

declare(strict_types=1);

function ai_scenario_library_db_rows(mysqli $db, string $source, string $column): Generator
{
    $resource = editor_resources()[$source];
    $table = editor_identifier($resource['table'], 'table');
    $pk = editor_identifier($resource['pk'], 'pk');
    $column = editor_identifier($column, 'column');
    $label = $resource['label'] ? editor_identifier($resource['label'], 'label') : null;
    $labelSql = $label === null ? 'NULL' : "`$label`";
    $worldSql = in_array('WorldID', $resource['columns'], true) ? '`WorldID`' : 'NULL';
    $itemDataSql = $source === 'items' ? 'CASE WHEN LENGTH(`Data`) <= 65536 THEN `Data` END' : 'NULL';
    $maxBytes = SCENARIO_MAX_BYTES;
    $after = -1;
    do {
        $result = $db->query(
            "SELECT `$pk` AS id, $labelSql AS label, $worldSql AS world_id, $itemDataSql AS item_data,"
            . " CASE WHEN LENGTH(`$column`) <= $maxBytes THEN `$column` END AS content"
            . " FROM `$table` WHERE `$pk` > $after AND TRIM(`$column`) NOT IN ('', '{}', '[]', 'null')"
            . " ORDER BY `$pk` LIMIT 40"
        );
        if (!$result) {
            throw new RuntimeException('Scenario library query failed.');
        }
        try {
            $count = 0;
            while ($row = $result->fetch_assoc()) {
                ++$count;
                $after = (int)$row['id'];
                yield $row;
            }
        } finally {
            $result->free();
        }
    } while ($count === 40);
}

function ai_scenario_library(mysqli $db, array $input, string $role, ?array $guestPages = null, ?string $scenariosDir = null): array
{
    $hosts = ai_embedded_scenario_hosts();
    $sources = array_filter(['scenarios', ...array_keys($hosts)], static fn(string $source): bool =>
        ai_can_read_resource($source, $role, $guestPages));
    $source = $input['source'] ?? '';
    if (!is_string($source) || ($source !== '' && !in_array($source, ['scenarios', ...array_keys($hosts)], true))) {
        throw new CrInputError('Неизвестный ресурс сценария.', 400, ['code' => 'unsupported_resource', 'field' => 'source']);
    }
    if ($source !== '') {
        $sources = array_values(array_intersect($sources, [$source]));
    }
    if ($sources === []) {
        throw new CrInputError('Доступ к библиотеке сценариев запрещён.', 403, ['code' => 'resource_forbidden']);
    }
    $worldRaw = $input['world_id'] ?? null;
    $worldId = $worldRaw === null ? null : ai_placement_parse_world_id($worldRaw);
    if ($worldRaw !== null && $worldId === null) {
        throw new CrInputError('Некорректный ID мира.', 400, ['code' => 'invalid_world_id', 'field' => 'world_id']);
    }
    $query = is_string($input['search'] ?? null) ? mb_substr($input['search'], 0, 200) : '';
    $terms = array_slice(array_unique(preg_split('/[^\pL\pN_]+/u', mb_strtolower($query), -1, PREG_SPLIT_NO_EMPTY) ?: []), 0, 12);
    $limit = max(1, min(20, is_numeric($input['limit'] ?? null) ? (int)$input['limit'] : 8));
    $coverage = [];
    $examples = [];
    $usage = [];
    $matches = 0;
    $unavailable = [];

    $rank = static fn(array $a, array $b): int => $b['match_score'] <=> $a['match_score']
        ?: count($b['components']) <=> count($a['components'])
        ?: [$a['source'], $a['id']] <=> [$b['source'], $b['id']];

    $record = static function (string $origin, string|int $id, ?string $label, ?int $world, ?array $content)
        use (&$coverage, &$examples, &$usage, &$matches, $terms, $worldId, $limit, $rank, $hosts): void {
        ++$coverage[$origin]['scanned'];
        $runs = $content === null ? [] : ai_scenario_runs($content);
        if ($runs === []) {
            ++$coverage[$origin]['unusable'];
            return;
        }

        $components = [];
        $scopes = [];
        $stepIds = [];
        $stepCount = 0;
        $triggerCount = 0;
        $cutsceneCount = 0;
        foreach ($runs as $key => $run) {
            if ($origin !== 'scenarios' && ($origin === 'dungeons' ? $key !== '' : !in_array($key, $hosts[$origin]['blocks'], true))) {
                continue;
            }
            $scopes[] = $key === '' ? 'steps' : $key;
            $stepCount += count($run['steps']);
            $triggerCount += count($run['triggers']);
            $block = $key === '' ? $content : $content[$key];
            foreach ((array)($block['groups'] ?? []) as $group) {
                if (($group['cutscene'] ?? false) === true) {
                    ++$cutsceneCount;
                }
            }
            foreach ($run['steps'] as $step) {
                if (is_string($step['id'] ?? null)) {
                    $stepIds[] = $step['id'];
                }
                foreach ((array)($step['components'] ?? []) as $component) {
                    if (is_string($component['type'] ?? null)) {
                        $components[$component['type']] = true;
                    }
                }
            }
        }
        if ($scopes === []) {
            ++$coverage[$origin]['unusable'];
            return;
        }
        ++$coverage[$origin]['usable'];
        foreach (array_keys($components) as $type) {
            $usage[$type] = ($usage[$type] ?? 0) + 1;
        }
        $title = mb_strtolower(implode(' ', [$id, $label, $origin, ...$scopes]));
        $structure = mb_strtolower(implode(' ', [...array_keys($components), ...$stepIds,
            $triggerCount ? 'triggers' : '', $cutsceneCount ? 'cutscene f3' : '']));
        $score = 0;
        foreach ($terms as $term) {
            $score += (str_contains($title, $term) ? 2 : 0) + (str_contains($structure, $term) ? 3 : 0);
        }
        if ($terms !== [] && $score === 0) {
            return;
        }

        ++$matches;
        if ($worldId !== null && $world === $worldId) {
            $score += 6;
        }
        $candidate = [
            'source' => $origin, 'id' => $id, 'label' => $label, 'world_id' => $world,
            'scopes' => $scopes, 'steps' => $stepCount, 'triggers' => $triggerCount, 'f3_groups' => $cutsceneCount,
            'components' => array_keys($components), 'match_score' => $score,
        ];
        if (count($examples) === $limit) {
            if ($rank($candidate, $examples[$limit - 1]) >= 0) {
                return;
            }
            array_pop($examples);
        }
        $examples[] = $candidate;
        usort($examples, $rank);
    };

    foreach ($sources as $origin) {
        $coverage[$origin] = ['scanned' => 0, 'usable' => 0, 'unusable' => 0];
        if ($origin === 'scenarios') {
            foreach (scenario_iterate_files('', $scenariosDir, true, false) as $file) {
                $record($origin, $file['filename'], null, null, $file['content']);
            }
            continue;
        }
        try {
            $table = editor_resources()[$origin]['table'];
            if (!ai_table_exists($db, $table)) {
                $unavailable[] = $origin;
                continue;
            }
            foreach (ai_scenario_library_db_rows($db, $origin, $hosts[$origin]['column']) as $row) {
                $content = is_string($row['content']) ? json_decode($row['content'], true) : null;
                $itemData = is_string($row['item_data']) ? json_decode($row['item_data'], true) : null;
                $world = ai_placement_parse_world_id($row['world_id'] ?? $itemData['use_scenario']['world_id'] ?? null);
                $record($origin, (int)$row['id'], $row['label'], $world, is_array($content) ? $content : null);
            }
        } catch (RuntimeException) {
            $unavailable[] = $origin;
        }
    }
    ksort($usage);
    arsort($usage, SORT_NUMERIC);
    return [
        'ok' => true, 'mode' => 'library', 'search' => $query, 'coverage' => $coverage,
        'unavailable_sources' => $unavailable, 'matches' => $matches, 'examples' => $examples, 'component_usage' => (object)$usage,
    ];
}

<?php
// Single source for engine compatibility rules and owner project policy.
// The JSON file is generated/checked by tools/sync-server-schema.mjs; project
// policy is deliberately kept separate so a server sync cannot silently change it.

declare(strict_types=1);

/** @return array<string, mixed> */
function ai_game_rules_fallback(): array
{
    return [
        'schema_version' => 1,
        'engine' => [
            'source_commit' => 'd7ea1bed99',
            'tile_size_px' => 32,
            'tile_center_offset_px' => 16,
            'max_name_length' => 16,
            'entity_offset' => 191,
            'collision_flags' => ['solid' => 1, 'death' => 2, 'nohook' => 4, 'safe' => 8, 'disallow_move' => 16, 'water' => 32],
            'spawn_block_mask' => ['solid' => 1, 'death' => 2, 'nohook' => 4, 'value' => 7],
            'warehouse_radius_px' => 320,
            'quest_board_radius_px' => 200,
            'mob_random_attempts' => 16,
            'field_limits' => [],
        ],
        'project' => ['rules' => []],
        'rule_levels' => [],
    ];
}

/**
 * Load rules without making the API depend on a particular config backend.
 * Project rule levels have checked-in warn defaults; an optional config-backend override is supported without weakening engine checks.
 *
 * @return array<string, mixed>
 */
function ai_game_rules_load(?array $levelOverrides = null): array
{
    static $cache = null;
    if ($cache !== null && $levelOverrides === null) {
        return $cache;
    }

    $rules = ai_game_rules_fallback();
    $file = dirname(__DIR__) . '/data/game-rules.json';
    if (is_file($file)) {
        $raw = @file_get_contents($file);
        $decoded = is_string($raw) ? json_decode($raw, true) : null;
        if (is_array($decoded) && (int)($decoded['schema_version'] ?? 0) === 1) {
            // Engine and project are merged by key, not by replacing the whole
            // document. This keeps a partial sync safe and reviewable.
            $rules['engine'] = array_replace($rules['engine'], $decoded['engine'] ?? []);
            $rules['project'] = array_replace($rules['project'], $decoded['project'] ?? []);
            $rules['rule_levels'] = array_replace($rules['rule_levels'], $decoded['rule_levels'] ?? []);
            $rules['schema_version'] = 1;
        }
    }

    if ($levelOverrides === null && function_exists('load_cfg')) {
        try {
            $cfg = load_cfg(false);
            $saved = $cfg['game_rule_levels'] ?? null;
            if (is_array($saved)) {
                $rules['rule_levels'] = array_replace($rules['rule_levels'], $saved);
            }
        } catch (Throwable) {
            // Rules remain usable with their checked-in defaults if config is
            // temporarily unavailable during a dry run.
        }
    }
    if (is_array($levelOverrides)) {
        $rules['rule_levels'] = array_replace($rules['rule_levels'], $levelOverrides);
    }

    foreach (($rules['project']['rules'] ?? []) as &$rule) {
        $id = (string)($rule['id'] ?? '');
        $level = strtolower((string)($rules['rule_levels'][$id] ?? ($rule['level'] ?? 'warn')));
        if (in_array($level, ['error', 'warn', 'info', 'off'], true)) {
            $rule['level'] = $level;
        }
    }
    unset($rule);

    if ($levelOverrides === null) {
        $cache = $rules;
    }
    return $rules;
}

/** @return array<string, mixed> */
function ai_game_rules_engine(): array
{
    return ai_game_rules_load()['engine'];
}

/** @return array<int, array<string, mixed>> */
function ai_game_rules_project_rules(): array
{
    return array_values(ai_game_rules_load()['project']['rules'] ?? []);
}

function ai_game_rules_text_length(string $value, bool $characters): int
{
    if ($characters) {
        return function_exists('mb_strlen') ? mb_strlen($value, 'UTF-8') : strlen($value);
    }
    return strlen($value);
}

function ai_game_rules_truncate_characters(string $value, int $max): string
{
    if ($max < 0) {
        return '';
    }
    if (function_exists('mb_substr')) {
        return mb_substr($value, 0, $max, 'UTF-8');
    }
    return substr($value, 0, $max);
}

/** Return the exact prefix used by CItemDescription::InitUniqueName. */
function ai_game_rules_item_storage_prefix(array $record): string
{
    $group = (string)($record['Group'] ?? '');
    $type = (string)($record['Type'] ?? '');
    if ($group === 'Equipment' && $type === 'Default') {
        return 'M';
    }
    $prefixes = [
        'Equip armor (tank)' => 'T', 'Equip helmet (tank)' => 'T',
        'Equip armor (dps)' => 'D', 'Equip helmet (dps)' => 'D',
        'Equip armor (healer)' => 'H', 'Equip helmet (healer)' => 'H',
        'Equip hammer' => 'W', 'Equip gun' => 'W', 'Equip shotgun' => 'W',
        'Equip grenade' => 'W', 'Equip rifle' => 'W', 'Equip laser' => 'W',
        'Equip pickaxe' => 'J', 'Equip fishrod' => 'J',
        'Equip gloves' => 'J', 'Equip rake' => 'J',
    ];
    return $prefixes[$type] ?? '';
}

function ai_game_rules_item_storage_name(array $record, string $name): string
{
    $prefix = ai_game_rules_item_storage_prefix($record);
    return $prefix === '' ? $name : $prefix . ': ' . $name;
}

/** Truncate a suggested value without splitting a UTF-8 code point. */
function ai_game_rules_truncate_utf8_bytes(string $value, int $max): string
{
    if ($max <= 0) {
        return '';
    }
    if (strlen($value) <= $max) {
        return $value;
    }
    $cut = substr($value, 0, $max);
    while ($cut !== '' && preg_match('//u', $cut) !== 1) {
        $cut = substr($cut, 0, -1);
    }
    return $cut;
}

/**
 * Validate fixed server buffers and owner policy for one DB record.
 * Errors and warnings use the same structured shape as placement errors.
 *
 * @return array{errors:array<int,array<string,mixed>>,warnings:array<int,array<string,mixed>>}
 */
function ai_game_rules_validate_record(string $resource, array $record): array
{
    $rules = ai_game_rules_load();
    $errors = [];
    $warnings = [];
    $add = static function (array $rule, string $message, int $actual, int $max, string $unit, ?string $fix = null) use (&$errors, &$warnings, $resource): void {
        $level = (string)($rule['level'] ?? 'warn');
        if ($level === 'off') {
            return;
        }
        $issue = [
            'code' => (string)($rule['code'] ?? 'game_rule_violation'),
            'rule_id' => (string)($rule['id'] ?? ''),
            'layer' => (string)($rule['layer'] ?? ('project' === ($rule['project'] ?? false) ? 'project' : 'engine')),
            'resource' => $resource,
            'field' => (string)($rule['field'] ?? ''),
            'message' => $message,
            'message_ru' => $message,
            'hint' => (string)($rule['hint'] ?? 'Use the limit reported by this rule; no value was rewritten automatically.'),
            'actual_length' => $actual,
            'max_length' => $max,
            'length_unit' => $unit,
        ];
        if ($fix !== null) {
            $issue['suggested_fix'] = $fix;
        }
        if ($level === 'error') {
            $errors[] = $issue;
        } else {
            $issue['severity'] = $level;
            $warnings[] = $issue;
        }
    };

    foreach (($rules['engine']['field_limits'] ?? []) as $rule) {
        $rule['layer'] = 'engine';
        $rule['level'] = 'error'; // engine compatibility cannot be downgraded by Settings
        if (($rule['resource'] ?? '') !== $resource || !array_key_exists((string)$rule['field'], $record)) {
            continue;
        }
        $field = (string)$rule['field'];
        $value = $record[$field];
        if (!is_string($value) && !is_numeric($value)) {
            continue;
        }
        $value = (string)$value;
        if (($rule['kind'] ?? '') === 'buffer_bytes') {
            $storageValue = $value;
            $prefix = '';
            if ($resource === 'items' && $field === 'Name') {
                $prefix = ai_game_rules_item_storage_prefix($record);
                $storageValue = ai_game_rules_item_storage_name($record, $value);
            }
            $bufferSize = max(1, (int)($rule['buffer_size'] ?? 1));
            $actual = strlen($storageValue);
            $max = $bufferSize - 1; // str_copy reserves one byte for NUL
            if ($actual > $max) {
                // suggested_fix is the value for the editor field, not the
                // server's prefixed storage representation.
                $suggested = ai_game_rules_truncate_utf8_bytes($value, max(0, $max - strlen($prefix) - ($prefix !== '' ? 2 : 0)));
                $add($rule, "Серверное поле {$field} вмещает не более {$max} байт (буфер {$bufferSize} байт).", $actual, $max, 'bytes', $suggested);
            }
        }
    }

    foreach (($rules['project']['rules'] ?? []) as $rule) {
        $rule['layer'] = 'project';
        if (($rule['resource'] ?? '') !== $resource || !array_key_exists((string)$rule['field'], $record)) {
            continue;
        }
        $field = (string)$rule['field'];
        $value = $record[$field];
        if (!is_string($value) && !is_numeric($value)) {
            continue;
        }
        $value = (string)$value;
        if (!empty($rule['trim_edges']) && trim($value) !== $value) {
            $trimmedRule = $rule;
            $trimmedRule['code'] = 'project_name_edge_whitespace';
            $trimmedRule['hint'] = 'Удалите пробелы по краям; значение не изменено автоматически.';
            $add($trimmedRule, "Проектное правило {$field}: уберите пробелы по краям названия.", ai_game_rules_text_length($value, true), (int)($rule['max'] ?? 0), 'characters', trim($value));
        }
        $max = (int)($rule['max'] ?? 0);
        $actual = ai_game_rules_text_length($value, true);
        if ($max > 0 && $actual > $max) {
            $add($rule, "Проектное ограничение {$field}: не более {$max} символов, получено {$actual}.", $actual, $max, 'characters', ai_game_rules_truncate_characters($value, $max));
        }
    }

    // SQL and the server currently spell one debuff differently. This is a
    // warning about a server-side mismatch, never an automatic rename in Web.
    if ($resource === 'bots_mobs' && array_key_exists('Debuffs', $record)) {
        $raw = $record['Debuffs'];
        $values = is_array($raw) ? $raw : explode(',', (string)$raw);
        $values = array_map('trim', array_map('strval', $values));
        $mismatch = $rules['engine']['debuff_mismatch'] ?? null;
        if (is_array($mismatch) && in_array((string)($mismatch['sql_value'] ?? 'Slowdown'), $values, true)) {
            $warnings[] = [
                'code' => 'server_debuff_mismatch',
                'rule_id' => 'server_debuff_slowness',
                'layer' => 'engine',
                'resource' => $resource,
                'field' => 'Debuffs',
                'message' => 'SQL использует Slowdown, а серверный эффект называется Slowness. Требуется исправление на сервере.',
                'message_ru' => 'SQL использует Slowdown, а серверный эффект называется Slowness. Требуется исправление на сервере.',
                'hint' => 'Web не переименовывает значение автоматически; примените серверный fix и синхронизируйте rules.',
                'suggested_fix' => 'Выполнить серверный fix Slowness; не менять SQL-значение из Web.',
                'auto_rename' => false,
                'severity' => 'warn',
            ];
        }
    }

    return ['errors' => $errors, 'warnings' => $warnings];
}

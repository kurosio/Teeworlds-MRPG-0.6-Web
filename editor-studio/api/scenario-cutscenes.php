<?php
declare(strict_types=1);

function scenario_sound_directory(): string
{
    $sounds = getenv('MRPG_SOUNDS_DIR');
    if ($sounds !== false && $sounds !== '') {
        return rtrim($sounds, '/');
    }
    $configured = getenv('MRPG_SERVER_ROOT');
    return ($configured ?: dirname(__DIR__, 3) . '/Teeworlds-MRPG-0.6') . '/server_data/sounds';
}

function scenario_sound_manifest(): array
{
    static $sounds;
    if ($sounds !== null) {
        return $sounds;
    }
    $sounds = [];
    $manifest = scenario_sound_directory() . '/sound.manifest';
    foreach (is_readable($manifest) ? file($manifest, FILE_IGNORE_NEW_LINES | FILE_SKIP_EMPTY_LINES) : [] as $line) {
        if (preg_match('~^\s*(SOUND_[A-Z0-9_]+)\s*=\s*((?:[a-zA-Z0-9_-]+/)*[a-zA-Z0-9_-]+\.opus)\s*(?:#.*)?$~D', $line, $match)) {
            $sounds[$match[1]] = $match[2];
        }
    }
    return $sounds;
}

/** True when the game server checkout (with sound.manifest) is reachable from this deployment. */
function scenario_sound_manifest_available(): bool
{
    static $available;
    if ($available !== null) {
        return $available;
    }
    return $available = is_readable(scenario_sound_directory() . '/sound.manifest');
}

function scenario_cutscene_document_issues(array $content): array
{
    [$errors, $warnings] = scenario_cutscene_issues($content, 'content');
    foreach ($content as $key => $block) {
        if (is_string($key) && str_starts_with($key, 'on_') && is_array($block)) {
            [$blockErrors, $blockWarnings] = scenario_cutscene_issues($block, "content.$key");
            array_push($errors, ...$blockErrors);
            array_push($warnings, ...$blockWarnings);
        }
    }
    return [$errors, $warnings];
}

function scenario_cutscene_issues(array $block, string $prefix): array
{
    $errors = [];
    $warnings = [];
    $steps = is_array($block['steps'] ?? null) ? array_values($block['steps']) : [];
    $groups = $block['groups'] ?? [];
    $add = static function (string $code, string $field, string $message, ?string $stepId = null, bool $warning = false) use (&$errors, &$warnings): void {
        $issue = ['code' => $code, 'field' => $field, 'message' => $message, 'step_id' => $stepId];
        if ($warning) {
            $warnings[] = $issue;
        } else {
            $errors[] = $issue;
        }
    };
    $number = static fn(mixed $v): bool => (is_int($v) || is_float($v)) && is_finite((float)$v);
    $seconds = static fn(mixed $v): bool => $number($v) && $v >= 0 && $v <= 86400;
    $ids = [];
    $actorTags = [];
    $editorGroups = $block['editor_data']['groups'] ?? [];
    $editorCutscenes = array_filter(is_array($editorGroups) ? $editorGroups : [], static fn($group): bool =>
        is_array($group) && ($group['cutscene'] ?? false) === true && is_string($group['id'] ?? null));
    $active = array_key_exists('groups', $block) || $editorCutscenes !== [];
    foreach ($steps as $idx => $step) {
        if (!is_array($step) || !is_string($step['id'] ?? null)) {
            continue;
        }
        $ids[$step['id']] = $idx;
        $active = $active || array_key_exists('delay_s', $step);
        foreach (is_array($step['components'] ?? null) ? $step['components'] : [] as $c) {
            if (!is_array($c)) {
                continue;
            }
            $type = $c['type'] ?? '';
            $active = $active || array_key_exists('at', $c) || array_key_exists('execution_time_s', $c) || in_array($type, ['sound', 'cinematic', 'camera'], true) || isset($c['actor_tag']) ||
                ($type === 'choice' && (array_key_exists('mode', $c) || array_key_exists('tie_break', $c)));
            if ($type === 'actor_create' && is_string($c['tag'] ?? null)) {
                $actorTags[$c['tag']] = true;
            }
        }
    }
    if (!$active) {
        return [$errors, $warnings];
    }

    $membership = [];
    $groupIds = [];
    $skipTargets = [];
    $cutsceneIds = [];
    if (!is_array($groups) || !array_is_list($groups)) {
        $add('groups_type', "$prefix.groups", 'Группы должны быть массивом.');
        $groups = [];
    }
    foreach ($groups as $idx => $group) {
        $path = "$prefix.groups.$idx";
        if (!is_array($group) || !is_string($group['id'] ?? null) || $group['id'] === '' || isset($groupIds[$group['id']]) ||
            !is_array($group['steps'] ?? null) || !array_is_list($group['steps']) || $group['steps'] === []) {
            $add('group_fields', $path, 'Группе нужны уникальный id и список шагов.');
            continue;
        }
        $groupIds[$group['id']] = true;
        $positions = [];
        foreach ($group['steps'] as $member) {
            if (!is_string($member) || !isset($ids[$member]) || isset($membership[$member])) {
                $add('group_membership', "$path.steps", 'Каждый шаг должен существовать и входить максимум в одну группу.', is_string($member) ? $member : null);
            } else {
                $membership[$member] = $idx;
                $positions[] = $ids[$member];
            }
        }
        if (array_key_exists('cutscene', $group) && !is_bool($group['cutscene'])) {
            $add('group_cutscene_type', "$path.cutscene", 'Признак кат-сцены должен быть логическим значением.');
        }
        if (($group['cutscene'] ?? false) === true) {
            $cutsceneIds[$group['id']] = true;
            if (count($positions) === count($group['steps'])) {
                $last = max($positions);
                if ($last - min($positions) + 1 !== count($positions)) {
                    $add('group_cutscene_order', "$path.steps", 'Шаги кат-сцены должны идти подряд.');
                } else {
                    $skipTargets[$idx] = $steps[$last + 1]['id'] ?? '::end';
                }
            }
            continue;
        }

    }

    foreach ($editorCutscenes as $index => $group) {
        if (!isset($cutsceneIds[$group['id']])) {
            $add('cutscene_missing_runtime_group', "$prefix.editor_data.groups.$index.cutscene",
                'Для голосования F3 добавьте эту кат-сцену в runtime-массив groups этого блока.', null, true);
        }
    }

    $edges = [];
    $naturalEdges = [];
    $total = 0.0;
    $orderedIds = array_map('strval', array_keys($ids));
    $removed = [];
    foreach ($orderedIds as $pos => $id) {
        $idx = $ids[$id];
        $step = $steps[$idx];
        $path = "$prefix.steps.$idx";
        $links = [];
        $hasDefault = true;
        foreach (['call_step_id', 'timeout_step_id'] as $key) {
            if (is_string($step[$key] ?? null) && $step[$key] !== '') {
                $links[] = $step[$key];
            }
        }
        $delay = $step['delay_s'] ?? (is_numeric($step['delay'] ?? null) ? $step['delay'] / 50 : 0);
        if (array_key_exists('delay_s', $step) && (!$seconds($step['delay_s']) || array_key_exists('delay', $step))) {
            $add('cutscene_delay', "$path.delay_s", 'Задайте паузу в секундах или в тиках.', $id);
            $delay = 0;
        }
        $timed = 0.0;
        $messages = [];
        foreach (is_array($step['components'] ?? null) ? $step['components'] : [] as $ci => $component) {
            if (!is_array($component)) {
                continue;
            }
            $cp = "$path.components.$ci";
            $type = $component['type'] ?? '';
            foreach (['at', 'execution_time_s'] as $key) {
                if (array_key_exists($key, $component) && !$seconds($component[$key])) {
                    $add('cutscene_seconds', "$cp.$key", 'Введите число секунд от 0 до 86400.', $id);
                }
            }
            if (array_key_exists('execution_time_s', $component) && (array_key_exists('execution_time', $component) ||
                array_key_exists('execution_time_variable', $component))) {
                $add('cutscene_execution_time', "$cp.execution_time_s", 'Задайте длительность в секундах или в тиках.', $id);
            }
            $offset = $seconds($component['at'] ?? 0) ? (float)($component['at'] ?? 0) : 0;
            $duration = $component['execution_time_s'] ?? (is_numeric($component['execution_time'] ?? null) ? $component['execution_time'] / 50 : 0);
            $duration = $number($duration) ? $duration : 0;
            if ($type === 'wait' && $number($component['duration'] ?? null)) {
                $duration = max($duration, $component['duration']);
            }
            $timed = ($step['completion_logic'] ?? '') === 'sequential' ? max($timed, $offset) + $duration : max($timed, $offset + $duration);
            if ($type === 'camera') {
                $mode = $component['mode'] ?? 'track';
                $keys = $component['keys'] ?? null;
                if (!in_array($mode, ['track', 'legacy'], true) || !$seconds($component['restore_seconds'] ?? 0.5)) {
                    $add('camera_fields', $cp, 'Проверьте режим камеры и время возврата.', $id);
                }
                if ($mode !== 'legacy' || $keys !== null) {
                    if (!is_array($keys) || !array_is_list($keys) || count($keys) < 1 || count($keys) > 128) {
                        $add('camera_keys', "$cp.keys", 'Добавьте от 1 до 128 ключей камеры.', $id);
                    } else {
                        $last = -1;
                        foreach ($keys as $keyIndex => $key) {
                            if (!is_array($key) || !$seconds($key['t'] ?? null) || $key['t'] <= $last ||
                                !is_array($key['pos'] ?? null) || !$number($key['pos']['x'] ?? null) ||
                                !$number($key['pos']['y'] ?? null) ||
                                !in_array($key['ease'] ?? 'linear', ['linear', 'ease_in', 'ease_out', 'ease_in_out'], true)) {
                                $add('camera_key', "$cp.keys.$keyIndex", 'Укажите точку, интерполяцию и время позже предыдущего ключа.', $id);
                                continue;
                            }
                            $last = $key['t'];
                        }
                        $timed = max($timed, $offset + $last);
                    }
                }
            }
            if ($type === 'choice') {
                $mode = $component['mode'] ?? 'first';
                $tie = $component['tie_break'] ?? 'first';
                if (!in_array($mode, ['first', 'all', 'vote'], true) || !in_array($tie, ['first', 'random', 'fail_step'], true)) {
                    $add('choice_vote_mode', $cp, 'Проверьте режим выбора и правило ничьей.', $id);
                }
                if ($mode === 'vote' && (!is_int($component['timeout'] ?? null) || $component['timeout'] < 5)) {
                    $add('choice_vote_timeout', "$cp.timeout", 'Для голосования нужен таймаут от 5 секунд.', $id);
                }
                if ($mode === 'vote' && $tie === 'fail_step' && (!is_string($component['fail_step_id'] ?? null) ||
                    ($component['fail_step_id'] !== '::end' && !isset($ids[$component['fail_step_id']])))) {
                    $add('choice_vote_tie_route', "$cp.fail_step_id", 'Укажите шаг для ничьей.', $id);
                }
            }
            if ($type === 'sound') {
                $sound = $component['id'] ?? null;
                // Without the game checkout the manifest is empty and every id would look unknown;
                // only enforce membership when the manifest is actually readable (production).
                if (scenario_sound_manifest_available() && (!is_string($sound) || !isset(scenario_sound_manifest()[$sound]))) {
                    $add('sound_manifest', "$cp.id", 'Выберите звук из sound.manifest.', $id);
                }
                if (!in_array($component['mode'] ?? 'player', ['player', 'global'], true)) {
                    $add('sound_mode', "$cp.mode", 'Выберите режим player или global.', $id);
                }
                if (array_key_exists('position', $component) &&
                    (!is_array($component['position']) || !$number($component['position']['x'] ?? null) ||
                        !$number($component['position']['y'] ?? null))) {
                    $add('sound_position', "$cp.position", 'Укажите координаты звукового эффекта.', $id);
                }
            }
            if ($type === 'cinematic' && array_key_exists('on', $component) && !is_bool($component['on'])) {
                $add('cinematic_on', "$cp.on", 'Укажите состояние cinematic как true или false.', $id);
            }
            if ($type === 'message') {
                $tick = (int)round($offset * 50);
                if (isset($messages[$tick]) && ($step['completion_logic'] ?? '') !== 'sequential') {
                    $add('overlapping_messages', $cp, 'Сообщения начинаются в один тик.', $id, true);
                }
                $messages[$tick] = true;
                $speaker = $component['actor_tag'] ?? '';
                if ($speaker !== '' && (!is_string($speaker) || !isset($actorTags[$speaker]))) {
                    $add('cutscene_actor_tag', "$cp.actor_tag", 'Тег актёра не найден в сценарии.', $id);
                }
                if ($speaker === '' && in_array(($component['mode'] ?? 'chat'), ['chat', 'say'], true) && isset($membership[$id])) {
                    $add('message_without_actor', $cp, 'У реплики в кат-сцене не указан актёр.', $id, true);
                }
            }
            $tag = $component['tag'] ?? null;
            if ($type === 'actor_remove' && is_string($tag)) {
                $removed[$tag] = true;
            } elseif ($type === 'actor_create' && is_string($tag)) {
                unset($removed[$tag]);
            }
            $followTag = $component['follow_tag'] ?? null;
            if (is_string($followTag) && $followTag !== '') {
                if (isset($removed[$followTag])) {
                    $add('follow_removed_actor', "$cp.follow_tag", 'Камера следует за удалённым актёром.', $id);
                } elseif (!isset($actorTags[$followTag])) {
                    $add('cutscene_actor_tag', "$cp.follow_tag", 'Тег актёра не найден в сценарии.', $id);
                }
            }
            $visit = static function (array $value) use (&$visit, &$links): void {
                foreach ($value as $key => $target) {
                    if (is_string($key) && ($key === 'step_id' || str_ends_with($key, '_step_id')) && is_string($target) && $target !== '') {
                        $links[] = $target;
                    } elseif (is_array($target)) {
                        $visit($target);
                    }
                }
            };
            $visit($component);
            if (in_array($type, ['scenario_complete', 'world_complete', 'dungeon_complete'], true)) {
                $links[] = '::end';
                $hasDefault = false;
            }
            if (is_string($component['next_step_id'] ?? null) && $component['next_step_id'] !== '') {
                $hasDefault = false;
            }
        }
        $total += max($timed, $number($delay) ? $delay : 0);
        if ($hasDefault) {
            $links[] = $orderedIds[$pos + 1] ?? '::end';
        }
        $naturalEdges[$id] = $links;
        if (isset($membership[$id])) {
            $target = $skipTargets[$membership[$id]] ?? null;
            if (is_string($target)) {
                $links[] = $target;
            }
        }
        $edges[$id] = array_unique($links);
    }
    $enablesRestrictions = static fn(array $component): bool =>
        ($component['movement_disabled'] ?? $component['state'] ?? true) === true
        || ($component['incoming_damage_disabled'] ?? false) === true
        || ($component['outgoing_damage_disabled'] ?? false) === true
        || ($component['fire_disabled'] ?? false) === true;
    foreach ($groups as $groupIndex => $group) {
        if (!is_array($group['steps'] ?? null) || ($group['cutscene'] ?? false) !== true) {
            continue;
        }
        $outgoing = false;
        $canRestrictPlayers = false;
        foreach ($group['steps'] as $id) {
            if (!is_string($id)) continue;
            $components = $steps[$ids[$id] ?? -1]['components'] ?? [];
            foreach (is_array($components) ? $components : [] as $component) {
                if (($component['type'] ?? '') === 'character_restrictions' && $enablesRestrictions($component)) {
                    $canRestrictPlayers = true;
                    break;
                }
            }
            foreach ($naturalEdges[$id] ?? [] as $target) {
                if ($target === '::end' || (isset($ids[$target]) && !in_array($target, $group['steps'], true))) {
                    $outgoing = true;
                }
            }
        }
        $target = $skipTargets[$groupIndex] ?? null;
        if ($canRestrictPlayers && is_string($target)) {
            $first = $steps[$ids[$target] ?? -1]['components'][0] ?? null;
            if (($first['type'] ?? '') !== 'character_restrictions' || $enablesRestrictions($first) || ($first['at'] ?? 0) > 0) {
                $id = $group['steps'][0] ?? null;
                $add('cutscene_skip_restrictions', "$prefix.groups.$groupIndex", $target === '::end'
                    ? 'Пропуск завершает сценарий со включёнными ограничениями. Добавьте шаг для их снятия сразу после группы.'
                    : "Начните шаг «{$target}» со снятия ограничений игроков. При пропуске оставшиеся компоненты кат-сцены не выполняются.",
                    is_string($id) ? $id : null, true);
            }
        }
        if (!$outgoing) {
            $id = $group['steps'][0] ?? null;
            $add('cutscene_group_no_exit', "$prefix.groups", 'У группы нет обычного выхода.', is_string($id) ? $id : null);
        }
    }
    if ($total > 600) {
        $add('cutscene_duration', "$prefix.steps", 'Расчётное время превышает 10 минут.', null, true);
    }
    if ($orderedIds !== []) {
        $stack = [$orderedIds[0]];
        foreach (is_array($block['triggers'] ?? null) ? $block['triggers'] : [] as $trigger) {
            if (is_string($trigger['goto'] ?? null)) {
                $stack[] = $trigger['goto'];
            }
        }
        $seen = [];
        while ($stack !== []) {
            $id = array_pop($stack);
            if (!isset($seen[$id])) {
                $seen[$id] = true;
                foreach ($edges[$id] ?? [] as $target) {
                    $stack[] = $target;
                }
            }
        }
        if (!isset($seen['::end'])) {
            $add('cutscene_no_exit', "$prefix.steps", 'У сценария нет достижимого выхода.', $orderedIds[0]);
        }
        foreach ($orderedIds as $id) {
            if (!isset($seen[$id])) {
                $add('cutscene_unreachable', "$prefix.steps.{$ids[$id]}", 'Шаг недостижим из начала сценария.', (string)$id, true);
            }
        }
    }
    return [$errors, $warnings];
}

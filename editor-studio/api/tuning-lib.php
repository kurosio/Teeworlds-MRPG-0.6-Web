<?php
declare(strict_types=1);

require_once __DIR__.'/balance-model.php';
require_once __DIR__.'/balance-pricing.php';

function tuning_rows(mysqli $db): array
{
    $rows = [];
    // A single statement reads both tables at the same revision, in server hash order.
    $hash = 'SHA2(JSON_ARRAY(ID,Name,Value,Type,Units,Min,Max,EnumValues,Section,Title,Note,Source),256)';
    $result = $db->query("SELECT e.*, 'economy' AS resource, $hash AS RowHash FROM tw_economy e
        UNION ALL SELECT b.*, 'balance', $hash FROM tw_balance b ORDER BY resource DESC, Name");
    while ($row = $result->fetch_assoc()) {
        $rows[$row['Name']] = $row;
    }
    if (count($rows) !== 53) throw new RuntimeException('Нужна миграция upgrade_tuning.sql');
    $missing = array_values(array_diff(tuning_required_keys(), array_keys($rows)));
    if ($missing) {
        throw new RuntimeException('Нужна миграция upgrade_tuning.sql: нет настроек ' . implode(', ', $missing));
    }
    return $rows;
}

function tuning_values(array $rows): array
{
    return array_map(fn($r) => json_decode($r['Value'], true, 16, JSON_THROW_ON_ERROR), $rows);
}

function tuning_change(array $row, array $data, float $limit, bool $admin): void
{
    if (array_keys($data) === ['Value']) {
        tuning_validate($row,$data['Value'],$limit,$admin);
        return;
    }
    if (!$admin || !$data || array_diff(array_keys($data),['Min','Max']) || in_array($row['Type'],['enum','bool'],true)) {
        throw new CrInputError('Структура доступна только администратору',403);
    }
    $new = array_replace($row,$data);
    if (!is_numeric($new['Min']) || !is_numeric($new['Max']) || $new['Min'] < $row['Min'] ||
        $new['Max'] > $row['Max'] || $new['Min'] > $new['Max']) {
        throw new CrInputError($row['Name'].' — допустимо только сузить границы');
    }
    tuning_validate($new,$row['Value'],$limit);
}

function tuning_validate(array $row, mixed $raw, float $limit = 15, bool $structure = false): void
{
    $name = $row['Name'];
    $bad = static function (string $cell): never {
        throw new InvalidArgumentException("$cell — неверный тип, диапазон или величина изменения");
    };
    if (!is_string($raw) || strlen($raw) > 8192) $bad($name);
    try {
        $value = json_decode($raw, true, 16, JSON_THROW_ON_ERROR);
        $old = json_decode($row['Value'], true, 16, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        $bad($name);
    }
    if ($row['Type'] === 'enum') {
        $enumValues = json_decode((string)$row['EnumValues'], true);
        if (!is_array($enumValues) || !in_array($value, $enumValues, true)) $bad($name);
        return;
    }
    if ($structure && $name === 'mobs.profiles' && is_array($value)) {
        foreach (array_diff_key($value,$old) as $profile=>$pair) {
            // AI runtimes often serialize whole numbers as 100.0; normalize them
            // to storage integers instead of rejecting the whole profile.
            if (is_array($pair)) {
                foreach ([0,1] as $i) {
                    if (isset($pair[$i]) && is_float($pair[$i]) && floor($pair[$i]) === $pair[$i]) $pair[$i] = (int)$pair[$i];
                }
                $value[$profile] = $pair;
            }
            if (!preg_match('/^[a-z][a-z0-9_]{0,39}$/D',(string)$profile)
                || !is_array($pair) || array_keys($pair) !== [0,1] || !is_int($pair[0]) || !is_int($pair[1])) {
                $bad("$name.$profile");
            }
            $old[$profile] = $pair;
        }
    }
    $walk = function ($before, $after, string $path) use (&$walk, $bad, $row, $limit) {
        if (is_array($before)) {
            if (!is_array($after)) $bad($path);
            foreach ($before as $k => $cell) {
                if (!array_key_exists($k, $after)) $bad("$path.$k");
                $walk($cell, $after[$k], "$path.$k");
            }
            foreach (array_diff_key($after, $before) as $k => $_) $bad("$path.$k");
            return;
        }
        // JSON clients may send true/false for bool settings instead of 1/0.
        if ($row['Type'] === 'bool' && is_bool($after)) $after = (int)$after;
        if (!is_int($after) && (!is_float($after) || $row['Name'] !== 'targets.gold_band')) $bad($path);
        if ($row['Type'] === 'bool' && !in_array($after, [0, 1], true)) $bad($path);
        if (!is_finite($after) || $after < $row['Min'] || $after > $row['Max']) $bad($path);
        // A pure percentage of a small integer (adds 1 -> 2 is +100%) would freeze
        // the setting forever; allow at least one storage unit of movement.
        $allowed = abs($before) * $limit / 100 + 1e-10;
        if (is_int($before) && is_int($after)) $allowed = max($allowed, 1.);
        if ($row['Type'] !== 'bool' && abs($after - $before) > $allowed) $bad($path);
    };
    if ($row['Type'] === 'curve') {
        if (!is_array($value) || count($value) !== count($old)) $bad($name);
        foreach ($old as $i => [$x,$y]) {
            $point = $value[$i] ?? null;
            // Malformed points (scalars, missing Y) are a validation error, not a TypeError.
            if (!is_array($point) || count($point) !== 2 || !is_numeric($point[0] ?? null)
                || (float)$point[0] !== (float)$x) $bad("$name.$i");
            $walk($y, $point[1] ?? null, "$name.$i");
        }
    } else {
        $walk($old, $value, $name);
    }
    if ($name === 'targets.gold_band' && $value['min'] > $value['max']) $bad("$name.min");
}

function tuning_settings_hash(array $rows): string
{
    return hash('sha256', 'combat-v2:' . implode('',array_column($rows,'RowHash')));
}

function tuning_fingerprint(mysqli $db, array $rows, bool $refresh = false): array
{
    $hash = tuning_settings_hash($rows);
    if (!$refresh) {
        $snapshot = $db->query('SELECT Digest,Payload FROM tw_balance_fingerprint ORDER BY ID DESC LIMIT 1')->fetch_assoc();
        return ['hash'=>$hash, 'stale'=>($snapshot['Digest'] ?? '') !== $hash,
            'cells'=>$snapshot ? json_decode($snapshot['Payload'], true, 16, JSON_THROW_ON_ERROR) : []];
    }
    $cells = tuning_simulate(tuning_values($rows));
    $payload = json_encode($cells, JSON_THROW_ON_ERROR);
    if (strlen($payload) > 2097152 || count($cells) !== 432) throw new RuntimeException('Неверный размер отчёта');
    $db->begin_transaction();
    try {
        $db->query("SELECT ID FROM tw_balance WHERE Name='mobs.mode' FOR UPDATE");
        $stmt = $db->prepare('INSERT INTO tw_balance_fingerprint (Digest,Payload) VALUES (?,?)');
        $stmt->bind_param('ss', $hash, $payload);
        $stmt->execute();
        $db->query('DELETE FROM tw_balance_fingerprint WHERE ID < (SELECT oldest FROM (SELECT ID AS oldest FROM tw_balance_fingerprint ORDER BY ID DESC LIMIT 1 OFFSET 2) AS keep_three)');
        $db->commit();
    } catch (Throwable $e) {
        $db->rollback();
        throw $e;
    }
    return ['hash'=>$hash, 'stale'=>false, 'cells'=>$cells];
}

function tuning_prices(mysqli $db, array $settings): array
{
    $weights = tuning_attribute_weights($db);
    $recipes = tuning_price_recipes($db);
    $items = $db->query('SELECT ID, Type, AT1, AT2, ATValue1, ATValue2, InitialPrice FROM tw_items_list ORDER BY ID');
    $prices = [];
    while ($item = $items->fetch_assoc()) {
        $value = tuning_item_value($item, $weights);
        if (!$value['ecu'] && !$value['issues']) continue;
        $prices[] = ['id'=>(int)$item['ID'], 'issues'=>$value['issues']]
            + tuning_price_metrics($settings, (float)$item['InitialPrice'], $value['ecu'], $item, $recipes);
    }
    usort($prices, fn($a,$b)=>$a['expected'] <=> $b['expected']);
    return $prices;
}

function tuning_drop_share(mysqli $db, array $row, float $gold, ?array $prices = null, array $itemChanges = []): float
{
    $slots = tuning_drop_slots($row);
    $expected = 0.;
    $stmt = $prices === null && $slots ? $db->prepare('SELECT InitialPrice FROM tw_items_list WHERE ID=?') : null;
    foreach ($slots as $slot) {
        $id = $slot['item_id'];
        if (array_key_exists($id, $itemChanges)) {
            if ($itemChanges[$id] === null) $prices[$id] = 0.;
            elseif (array_key_exists('InitialPrice', $itemChanges[$id])) $prices[$id] = (float)$itemChanges[$id]['InitialPrice'];
        }
        if ($stmt && !isset($prices[$id])) {
            $stmt->bind_param('i',$id);
            $stmt->execute();
            $prices[$id] = (float)($stmt->get_result()->fetch_assoc()['InitialPrice'] ?? 0);
        }
        $expected += max(0., (float)($prices[$id] ?? 0)) * $slot['quantity'] * $slot['chance_pct'] / 100;
    }
    return 100 * $expected / max(1., $expected + (is_finite($gold) ? $gold : 1.));
}

function tuning_loot_gold(array $settings, array $mob, float $modeledGold): float
{
    if (($settings['mobs.mode'] ?? 'off') === 'targets') return $modeledGold;
    return max(1., round(($settings['rewards.gold_k'] / 100) * sqrt(max(1, (int)($mob['Power'] ?? 10)))
        * (1 + max(1, (int)($mob['Level'] ?? 1)) / max(1, $settings['rewards.gold_level_div'] ?? 20))));
}

function tuning_loot(mysqli $db, array $settings, array $args): array
{
    $draft = $args['draft'] ?? [];
    if (!is_array($draft) || (!isset($args['id']) && !$draft)) throw new InvalidArgumentException('Укажите id моба или draft');
    foreach (['it_drop_count'=>false, 'it_drop_chance'=>true] as $field => $chance) {
        if (array_key_exists($field,$draft)) {
            require_once __DIR__.'/ai-schema.php';
            $error = ai_validate_pipe_vector($draft[$field],$chance);
            if ($error !== null) throw new InvalidArgumentException("$field: $error");
            $draft[$field] = trim($draft[$field]);
        }
    }
    $row = isset($args['id']) ? crud_fetch_row($db, editor_resources()['bots_mobs'],
        tuning_request_int($args['id'], 'id', 1, 2147483647)) : [];
    if ($row === null) throw new InvalidArgumentException('Моб не найден');
    $result = ['evidence'=>'independent_base_rolls_per_eligible_kill',
        'limits'=>'Base chances only. Player and guild bonuses, currency auto-award, kill eligibility and pickup behavior are excluded. InitialPrice is a value proxy, not guaranteed gold.'];
    if ($row) $result['before'] = tuning_content($db,$settings,'bots_mobs',$row,false);
    if ($draft) $result['after'] = tuning_content($db,$settings,'bots_mobs',array_replace($row,$draft),false);
    if (array_key_exists('target_kills', $args) || array_key_exists('target_probability_pct', $args)) {
        $kills = tuning_request_int($args['target_kills'] ?? null, 'target_kills', 1, 1000000);
        $target = $args['target_probability_pct'] ?? 90;
        if (!is_numeric($target) || !is_finite((float)$target) || $target <= 0 || $target > 100) {
            throw new InvalidArgumentException('target_probability_pct должен быть больше 0 и не больше 100');
        }
        foreach (['before','after'] as $side) {
            if (!isset($result[$side])) continue;
            foreach ($result[$side]['metrics']['loot']['items'] as &$item) {
                $p = $item['chance_per_kill_pct'] / 100;
                $item['probability_by_goal_pct'] = -100 * expm1($kills * log1p(-$p));
                $item['meets_goal'] = $target == 100 ? $p >= 1 : $kills * log1p(-$p) <= log1p(-$target / 100);
            }
            unset($item);
        }
        $result['goal'] = ['kills'=>$kills,'probability_pct'=>(float)$target,
            'required_single_slot_chance_pct'=>-100 * expm1(log1p(-$target / 100) / $kills)];
    }
    return $result;
}

function tuning_mob_reference(mysqli $db, array $settings, array $row): array
{
    $scale = $row['Scale'] ?? 100;
    if (is_float($scale) && floor($scale) === $scale) $scale = (int)$scale;
    $profile = ($row['Profile'] ?? '') ?: (!empty($row['Boss']) ? 'boss' : 'trash');
    $profiles = is_array($settings['mobs.profiles'] ?? null) ? array_keys($settings['mobs.profiles']) : [];
    if (!isset($settings['mobs.profiles'][$profile]) || !filter_var($scale, FILTER_VALIDATE_INT) || $scale < 1 || $scale > 1000)
        throw new InvalidArgumentException('Profile или Scale вне диапазона. Доступные профили: ' . implode(', ', $profiles));
    $level = max(1, (int)($row['Level'] ?? 1));
    $context = $row['context'] ?? 'map';
    if (!isset($row['context']) && isset($row['WorldID'])) {
        $world = crud_fetch_row($db, editor_resources()['worlds'], (int)$row['WorldID']);
        $context = ($world['Type'] ?? '') === 'dungeon' ? 'dungeon' : 'map';
    }
    $request = ['profile'=>$profile,'scale'=>(int)$scale,'context'=>$context,
        'level'=>$level,'tier'=>(int)($row['tier'] ?? 1),'depth'=>(int)($row['depth'] ?? 0),
        'party'=>(int)($row['party'] ?? 1),'boss'=>!empty($row['Boss'])];
    if (isset($row['Power'])) {
        $request['mob_power'] = max(1, (int)$row['Power']);
    }
    $cells = tuning_simulate($settings, $request);
    // Reference cell: nominal gear and build. Selecting by value keeps this
    // correct if the sampled gear/build lists ever change order.
    $metrics = null;
    foreach ($cells as $cell) {
        if ($cell['gear'] === 1. && $cell['build'] === 1.) { $metrics = $cell; break; }
    }
    $metrics ??= $cells[6];
    return $metrics;
}

function tuning_content(mysqli $db, array $settings, string $resource, array $row, bool $checkCombat = true, ?array $pricing = null): array
{
    $issues = [];
    $warnings = [];
    $metrics = [];
    if ($resource === 'items' || $resource === 'crafts') {
        $weights = $pricing['weights'] ?? tuning_attribute_weights($db);
        $ecu = 0.;
        $recipes = [];
        if ($resource === 'items') {
            $value = tuning_item_value($row, $weights);
            $ecu = $value['ecu'];
            $issues = $value['issues'];
            $warnings = $value['warnings'];
            $metrics['attributes'] = $value['attributes'];
            if (tuning_equipment_slot((string)($row['Type'] ?? ''))) $recipes = $pricing['recipes'] ?? tuning_price_recipes($db);
        } else {
            $amounts = [];
            $raw = trim((string)($row['RequiredItems'] ?? ''));
            $pairs = $raw === '' ? [] : explode(',', $raw);
            if (count($pairs) > 256) throw new InvalidArgumentException('Слишком много ингредиентов');
            foreach ($pairs as $pair) {
                if (!preg_match('~^\\[(\\d+)/(\\d+)\\]$~D', trim($pair), $match)) {
                    $issues[] = 'Некорректный рецепт. Используйте [ID/Количество],[ID/Количество].';
                    $amounts = [];
                    break;
                }
                $id = tuning_request_int($match[1], 'ItemID', 1, 2147483647);
                $amount = tuning_request_int($match[2], 'amount', 1, 2147483647);
                $amounts[$id] = tuning_request_int(($amounts[$id] ?? 0) + $amount, 'amount', 1, 2147483647);
            }
            $output = tuning_request_int($row['ItemID'] ?? 0, 'ItemID', 0, 2147483647);
            $ids = array_keys($amounts);
            if ($output) $ids[] = $output;
            $items = [];
            if ($ids) {
                // IDs have passed integer validation. Load the whole recipe in one query.
                $rows = $db->query('SELECT * FROM tw_items_list WHERE ID IN (' . implode(',', $ids) . ')');
                while ($item = $rows->fetch_assoc()) $items[(int)$item['ID']] = $item;
                foreach ($ids as $id) {
                    if (!array_key_exists($id, $pricing['items'] ?? [])) continue;
                    $patch = $pricing['items'][$id];
                    $items[$id] = $patch === null ? null : array_replace($items[$id] ?? [], $patch);
                }
            }
            $materialCost = 0.;
            $unpriced = [];
            foreach ($amounts as $id => $amount) {
                $item = $items[$id] ?? null;
                $unitPrice = (int)($item['InitialPrice'] ?? 0);
                if ($unitPrice <= 0) $unpriced[] = $id;
                else $materialCost += $amount * $unitPrice;
                if (!$item) {
                    $issues[] = "Неизвестный ингредиент #$id: цена крафта занижена";
                    continue;
                }
                $value = tuning_item_value($item, $weights);
                foreach ($value['issues'] as $issue) $issues[] = "#$id: $issue";
                $ecu += $value['ecu'] * $amount;
            }
            if ($unpriced) $warnings[] = 'Нет базовой цены материалов: #' . implode(', #', $unpriced);
            $outputPrice = (int)($items[$output]['InitialPrice'] ?? 0);
        }
        $key = $resource === 'items' ? 'InitialPrice' : 'Price';
        $price = tuning_request_int($row[$key] ?? 0, $key, 0, 2147483647);
        $metrics += tuning_price_metrics($settings, $price, $ecu, $resource === 'items' ? $row : [], $recipes);
        if ($metrics['slot'] && !$metrics['tier']) {
            $warnings[] = 'Не определён тир крафта. Использована базовая оценка ECU без коэффициента редкости.';
        }
        if ($resource === 'crafts') {
            $units = tuning_request_int($row['ItemValue'] ?? 1, 'ItemValue', 1, 2147483647);
            $complete = !$unpriced && (!$raw || $amounts);
            $cost = $complete ? ($price + $materialCost) / $units : null;
            $metrics += [
                'units' => $units, 'fee_per_unit' => $price / $units, 'ingredient_ecu_per_unit' => $ecu / $units,
                'material_price_per_unit' => $complete ? $materialCost / $units : null,
                'base_cost_per_unit' => $cost, 'missing_price_ids' => $unpriced,
                'output_initial_price' => $outputPrice > 0 ? $outputPrice : null,
                'price_gap_per_unit' => $cost !== null && $outputPrice > 0 ? $outputPrice - $cost : null,
            ];
        }
        if ($metrics['outside']) {
            $issues[] = 'Цена ' . tuning_fmt_num($price) . ' при ECU ' . tuning_fmt_num((float)$ecu)
                . ($metrics['tier'] ? ' × ' . $metrics['factor'] . ' (' . $metrics['slot'] . ', тир ' . $metrics['tier'] . ')' : '')
                . ', допустимо ' . tuning_fmt_num($metrics['low']) . '–' . tuning_fmt_num($metrics['high']);
        }
    } elseif ($resource === 'bots_mobs') {
        $metrics = tuning_mob_reference($db,$settings,$row);
        $metrics['loot'] = tuning_drop_pacing($row);
        $metrics['loot_gold_per_kill'] = tuning_loot_gold($settings,$row,$metrics['gold']);
        $metrics['loot_gold_basis'] = ($settings['mobs.mode'] ?? 'off') === 'targets' ? 'reference_model' : 'legacy_base_formula';
        $share = tuning_drop_share($db,$row,$metrics['loot_gold_per_kill'],null,$pricing['items'] ?? []);
        $metrics['drop_share'] = $share;
        if ($share > $settings['targets.drop_share']) {
            $warnings[] = sprintf('Оценочная доля стоимости дропа %.1f%% при ориентире %d%%. Проверьте назначение предметов и темп добычи.', $share, $settings['targets.drop_share']);
        }
        $band = $settings['targets.gold_band'];
        if (!is_finite($metrics['threat']) || $metrics['threat'] <= 0 || !is_finite($metrics['gold'])) {
            $issues[] = 'Модель боя дала недопустимую угрозу для этого моба';
        } else {
            $ratio = $metrics['gold'] / $metrics['threat'];
            if ($checkCombat && ($ratio < $band['min'] || $ratio > $band['max'])) $issues[] = sprintf('Золото / угроза %.3f, допустимо %.3f–%.3f', $ratio, $band['min'], $band['max']);
        }
    } elseif ($resource === 'quests') {
        $minutes = (int)($row['minutes'] ?? $row['EstimatedMinutes'] ?? 0);
        $level = (int)($row['level'] ?? $row['RecommendedLevel'] ?? 0);
        if ($minutes <= 0 || $level <= 0) return ['metrics'=>[], 'issues'=>[], 'missing'=>'Для оценки нужны длительность и уровень задания'];
        $hour = (float)($row['Money'] ?? $row['money'] ?? 0) * 60 / $minutes;
        $target = tuning_curve($settings['targets.gold_per_hour_curve'], tuning_request_int($level,'level',1,10000));
        $ideal = $target * $minutes / 60;
        $tolerance = $settings['targets.tolerance'];
        $metrics = compact('hour','target') + ['target_money'=>round($ideal),
            'money_min'=>ceil($target * $minutes * (100-$tolerance) / 6000),
            'money_max'=>floor($target * $minutes * (100+$tolerance) / 6000)];
        if ($metrics['money_min'] > $metrics['money_max']) $warnings[] = 'В заданном диапазоне нет целой награды';
        if (abs($hour / $target - 1) > $tolerance/100 + 1e-12) {
            $issues[] = sprintf('Доход %.0f в час при цели %.0f', $hour, $target);
        }
    } else throw new InvalidArgumentException('Неизвестный тип контента');
    return compact('metrics','issues','warnings');
}

// Compact exact number for user-facing messages: integers without decimals,
// fractions trimmed (120.0 -> "120", 12.50 -> "12.5") instead of raw float tails.
function tuning_fmt_num(float $value): string
{
    if (floor($value) === $value && abs($value) < 1e15) return sprintf('%.0f', $value);
    return rtrim(rtrim(sprintf('%.2f', $value), '0'), '.');
}

function tuning_ai_key(string $name): bool
{
    // Combat targets, reward coefficients and mob profiles only. Targets.gold_band,
    // tolerance, curves, limits and verify.* stay closed: an AI must not move the
    // goalposts it is measured against. party_q/reward_mult are point levers for
    // party scaling and per-context income that the row bounds still constrain.
    return in_array($name,['ctx.ttk','ctx.ttd','ctx.adds','ctx.gear_e','ctx.party_q','ctx.reward_mult','rewards.gold_k','rewards.reward_exponent','mobs.profiles'],true);
}

function tuning_summary(array $report): array
{
    $cells = $report['cells'];
    $axes = [];
    foreach (['level','gear','context','build'] as $axis) {
        $groups = [];
        foreach ($cells as $cell) $groups[(string)$cell[$axis]][] = $cell['deviation'];
        foreach ($groups as $label=>$values) {
            $mean = array_sum($values)/count($values);
            $variance = array_sum(array_map(fn($v)=>($v-$mean)**2,$values))/count($values);
            $axes[$axis][$label] = ['mean'=>$mean,'spread'=>sqrt($variance),'min'=>min($values),'max'=>max($values)];
        }
    }
    usort($cells,fn($a,$b)=>abs($b['deviation']) <=> abs($a['deviation']));
    return ['stale'=>$report['stale'],'hash'=>$report['hash'],'axes'=>$axes,'worst'=>array_slice($cells,0,10)];
}

function tuning_validate_pairs(array $values): void
{
    foreach ([['mobs.min_power','mobs.max_power'],['targets.price_min','targets.price_max'],['gear.readiness_min','gear.readiness_max']] as [$min,$max]) {
        if (isset($values[$min], $values[$max]) && $values[$min] > $values[$max]) {
            throw new CrInputError("$min превышает $max");
        }
    }
    $band = $values['targets.gold_band'] ?? null;
    if (is_array($band) && isset($band['min'], $band['max']) && $band['min'] > $band['max']) {
        throw new CrInputError('targets.gold_band.min превышает targets.gold_band.max');
    }
}

// Match the single-record check without querying the world and item tables per mob.
function tuning_drop_report(mysqli $db, array $settings): array
{
    $prices = array_column($db->query('SELECT ID,InitialPrice FROM tw_items_list')->fetch_all(MYSQLI_ASSOC),'InitialPrice','ID');
    $mobs = $db->query("SELECT m.*, IF(w.Type='dungeon','dungeon','map') AS context
        FROM tw_bots_mobs m LEFT JOIN tw_worlds w ON w.ID=m.WorldID ORDER BY m.Level,m.ID");
    $rows = [];
    while ($mob = $mobs->fetch_assoc()) {
        $level = max(1,(int)$mob['Level']);
        $base = ['id'=>(int)$mob['ID'],'level'=>$level,'reference_level'=>$level,'context'=>$mob['context'],
            'limit'=>$settings['targets.drop_share'],'manual_override'=>(int)$mob['Scale']!==100];
        try {
            $modeled = ($settings['mobs.mode'] ?? 'off') === 'targets'
                ? tuning_mob_reference($db,$settings,$mob)['gold'] : 0.;
            $gold = tuning_loot_gold($settings,$mob,$modeled);
            $share = tuning_drop_share($db,$mob,$gold,$prices);
            $rows[] = $base + ['share'=>$share,'gold_per_kill'=>$gold,'outside'=>$share>$base['limit']];
        } catch (InvalidArgumentException $e) {
            $rows[] = $base + ['share'=>null,'outside'=>true,'error'=>$e->getMessage()];
        }
    }
    return $rows;
}

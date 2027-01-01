<?php
declare(strict_types=1);

// Median gold per ECU for crafted equipment. Missing tiers have no fitted price.
const TUNING_GOLD_PER_ECU = [
    'armor' => [1=>61, 86, 102, 162, 256, 250, 458, 804, 1323, 557, 1177],
    'helmet' => [1=>25, 35, 50, 67, 429, 281],
];

function tuning_equipment_slot(string $type): ?string
{
    return preg_match('/^Equip (armor|helmet) \((tank|dps|healer)\)$/iD', trim($type), $m)
        ? strtolower($m[1]) : null;
}

function tuning_price_recipes(mysqli $db, array $changes = []): array
{
    $recipes = [];
    $result = $db->query("SELECT ID, ItemID, GroupName, RequiredItems FROM tw_crafts_list
        WHERE GroupName LIKE '|Armor|%' OR GroupName LIKE '|Helmet|%'
           OR GroupName LIKE 'Armor:%' OR GroupName LIKE 'Helmet:%'");
    while ($row = $result->fetch_assoc()) {
        if (!array_key_exists($row['ID'], $changes)) $recipes[(int)$row['ItemID']][] = $row;
    }
    foreach ($changes as $row) {
        if ($row && isset($row['ItemID'], $row['GroupName']) && preg_match('/^\|?(Armor|Helmet)[|:]/i', $row['GroupName'])) {
            $recipes[(int)$row['ItemID']][] = $row;
        }
    }
    return $recipes;
}

// Price both sides of a combined item/recipe request against the proposed state.
function tuning_price_context(mysqli $db, array $ops = []): array
{
    $changes = ['items'=>[], 'crafts'=>[]];
    foreach ($ops as $op) {
        $resource = $op['resource'] ?? '';
        if (!isset($changes[$resource])) continue;
        $id = (int)($op['id'] ?? $op['tempId']);
        $current = $resource === 'crafts' && $op['type'] === 'update'
            ? crud_fetch_row($db, editor_resources()[$resource], $id) : [];
        $changes[$resource][$id] = $op['type'] === 'delete' ? null : array_replace($current ?? [], $op['data']);
    }
    return ['weights'=>tuning_attribute_weights($db), 'recipes'=>tuning_price_recipes($db, $changes['crafts']),
        'items'=>$changes['items']];
}

function tuning_craft_tier(array $recipes, int $id, string $slot): ?int
{
    $limit = count(TUNING_GOLD_PER_ECU[$slot]);
    $seen = [];
    // Older databases only store Armor:Tank etc. Follow a unique predecessor
    // in the same group, never infer rarity from item IDs or prices.
    for ($depth = 1; $depth <= $limit; ++$depth) {
        if (isset($seen[$id]) || count($recipes[$id] ?? []) !== 1) return null;
        $seen[$id] = true;
        $recipe = $recipes[$id][0];
        $group = trim($recipe['GroupName']);
        if (preg_match('/^\|(?:Armor|Helmet)\|[^:]+:([1-9]\d?)\s*-\s*\S/i', $group, $m)) {
            $tier = (int)$m[1] + $depth - 1;
            return $tier <= $limit ? $tier : null;
        }
        if (!preg_match('/^(Armor|Helmet):(Tank|Dps|Healer)$/iD', $group, $m) || strtolower($m[1]) !== $slot) return null;
        preg_match_all('~\[(\d+)/[1-9]\d*\]~', (string)($recipe['RequiredItems'] ?? ''), $matches);
        $parent = null;
        foreach ($matches[1] as $ingredient) {
            foreach ($recipes[$ingredient] ?? [] as $candidate) {
                if ($candidate['GroupName'] !== $group) continue;
                if ($parent !== null) return null;
                $parent = (int)$ingredient;
            }
        }
        if ($parent === null) return $depth;
        $id = $parent;
    }
    return null;
}

function tuning_attribute_weights(mysqli $db): array
{
    return array_column($db->query('SELECT ID, Price FROM tw_attributes')->fetch_all(MYSQLI_ASSOC), 'Price', 'ID');
}

function tuning_item_value(array $row, array $weights): array
{
    $ecu = 0.;
    $attributes = $issues = $warnings = [];
    foreach ([1, 2] as $i) {
        $id = tuning_request_int($row["AT$i"] ?? 0, "AT$i", -1, 2147483647);
        $value = tuning_request_int($row["ATValue$i"] ?? 0, "ATValue$i", 0, 2147483647);
        if ($id <= 0 || !$value) {
            if ($id > 0 || $value > 0) $warnings[] = "AT$i: неполная пара атрибута и значения. Сервер её игнорирует.";
            continue;
        }
        if (!isset($weights[$id]) || $weights[$id] <= 0) {
            $issues[] = "AT$i: неизвестный атрибут или отсутствует цена #$id";
            continue;
        }
        if (isset($attributes[$id])) {
            $issues[] = "AT$i: повтор атрибута #$id";
            continue;
        }
        $weight = (int)$weights[$id];
        $attributes[$id] = compact('id','value','weight') + ['ecu'=>$weight * $value];
        $ecu += $weight * $value;
    }
    if ($ecu > 2147483647) $issues[] = 'Сумма атрибутов превышает диапазон игрового сервера';
    return ['ecu'=>$ecu, 'attributes'=>array_values($attributes), 'issues'=>$issues, 'warnings'=>$warnings];
}

function tuning_price_metrics(array $settings, float $price, float $ecu, array $item = [], array $recipes = []): array
{
    $slot = tuning_equipment_slot((string)($item['Type'] ?? ''));
    $tier = $slot ? tuning_craft_tier($recipes, (int)($item['ID'] ?? 0), $slot) : null;
    $factor = TUNING_GOLD_PER_ECU[$slot][$tier] ?? 1;
    $expected = $ecu * $factor;
    $low = ceil($expected * $settings['targets.price_min'] / 100);
    $high = floor($expected * $settings['targets.price_max'] / 100);
    return compact('price','ecu','slot','tier','factor','expected','low','high') + [
        'ratio'=>$expected > 0 ? $price * 100 / $expected : null,
        'outside'=>$expected > 0 && ($price < $low || $price > $high),
    ];
}

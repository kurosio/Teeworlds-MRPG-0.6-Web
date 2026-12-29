<?php
declare(strict_types=1);

// Preview only. The game validates the shared settings and computes live combat in C++.

// Settings the combat preview dereferences. tuning_rows() rejects a database
// whose catalog is missing any of them instead of failing later with warnings.
function tuning_required_keys(): array
{
    return [
        'ctx.ttk', 'ctx.ttd', 'ctx.adds', 'ctx.gear_e', 'ctx.party_q', 'ctx.reward_mult',
        'rewards.gold_k', 'rewards.reward_exponent', 'mobs.profiles',
        'gear.readiness_min', 'gear.readiness_max',
        'dungeon.tier_mult', 'dungeon.tier_reward', 'dungeon.depth_mult',
        'targets.player_power_curve', 'targets.gold_per_hour_curve', 'targets.tolerance',
    ];
}

function tuning_curve(mixed $points, int $level): float
{
    if (!is_array($points) || !$points) throw new InvalidArgumentException('Кривая тюнинга пуста');
    $previousX = null;
    $x = $y = null;
    foreach ($points as $point) {
        if (!is_array($point) || count($point) !== 2 || !is_numeric($point[0]) || !is_numeric($point[1])
            || !is_finite((float)$point[0]) || !is_finite((float)$point[1])) {
            throw new InvalidArgumentException('Кривая тюнинга должна состоять из числовых пар [длина, значение]');
        }
        if ($previousX !== null && (float)$point[0] <= $previousX) {
            throw new InvalidArgumentException('Точки кривой тюнинга должны строго возрастать по оси X');
        }
        $previousX = (float)$point[0];
        if ($x === null) {
            [$x, $y] = [(float)$point[0], (float)$point[1]];
            if ($level <= $x) return $y;
            continue;
        }
        [$next, $value] = [(float)$point[0], (float)$point[1]];
        if ($level <= $next) return $y + ($level - $x) / ($next - $x) * ($value - $y);
        [$x, $y] = [$next, $value];
    }
    return (float)$y;
}

// Accept an integer request field from JSON clients that may send 60.0 or "60"
// (some AI runtimes serialize whole numbers as floats), but never booleans,
// fractions or out-of-range values.
function tuning_request_int(mixed $value, string $key, int $min, int $max): int
{
    if (is_string($value) && preg_match('/^-?\d+$/D', $value)) $value = (int)$value;
    if (is_float($value) && is_finite($value) && floor($value) === $value) $value = (int)$value;
    if (!is_int($value) || $value < $min || $value > $max) {
        throw new InvalidArgumentException("$key — допустимо {$min}–{$max}");
    }
    return $value;
}

function tuning_simulate(array $settings, array $request = []): array
{
    if (strlen(json_encode(['settings' => $settings, 'request' => (object)$request], JSON_THROW_ON_ERROR)) > 131072) {
        throw new InvalidArgumentException('Слишком большой запрос');
    }
    $missing = array_values(array_diff(tuning_required_keys(),
        array_filter(tuning_required_keys(), fn($key) => array_key_exists($key, $settings))));
    if ($missing) throw new InvalidArgumentException('Нет настроек тюнинга: ' . implode(', ', $missing));
    $integer = static function (string $key, int $default, int $min, int $max) use ($request): int {
        return tuning_request_int(array_key_exists($key, $request) ? $request[$key] : $default, $key, $min, $max);
    };
    $profile = array_key_exists('profile', $request) ? $request['profile'] : 'trash';
    if (!is_string($profile) || !isset($settings['mobs.profiles'][$profile])
        || !is_array($settings['mobs.profiles'][$profile]) || count($settings['mobs.profiles'][$profile]) !== 2) {
        throw new InvalidArgumentException('Неизвестный профиль моба');
    }
    [$healthPercent, $damagePercent] = $settings['mobs.profiles'][$profile];
    if (!is_numeric($healthPercent) || !is_numeric($damagePercent)
        || !is_finite((float)$healthPercent) || !is_finite((float)$damagePercent)
        || (float)$healthPercent <= 0 || (float)$damagePercent <= 0) {
        throw new InvalidArgumentException("Профиль $profile должен задавать положительные HP и урон");
    }
    $contexts = ['map', 'scenario', 'dungeon', 'quest'];
    foreach (['ctx.ttk', 'ctx.ttd', 'ctx.adds', 'ctx.gear_e', 'ctx.party_q', 'ctx.reward_mult'] as $map) {
        if (!is_array($settings[$map])) throw new InvalidArgumentException("$map должен быть картой контекстов");
        foreach ($contexts as $context) {
            $cell = $settings[$map][$context] ?? null;
            if (!is_numeric($cell) || !is_finite((float)$cell)
                || (in_array($map, ['ctx.ttk', 'ctx.ttd', 'ctx.adds'], true) && (float)$cell <= 0)) {
                throw new InvalidArgumentException("$map.$context — недопустимое значение");
            }
        }
    }
    foreach (['rewards.gold_k', 'rewards.reward_exponent', 'gear.readiness_min', 'gear.readiness_max',
        'dungeon.depth_mult', 'targets.tolerance'] as $key) {
        if (!is_numeric($settings[$key]) || !is_finite((float)$settings[$key])) {
            throw new InvalidArgumentException("$key — недопустимое значение");
        }
    }
    if ($settings['gear.readiness_min'] > $settings['gear.readiness_max']) {
        throw new InvalidArgumentException('gear.readiness_min превышает gear.readiness_max');
    }
    $boss = $profile === 'boss' || ($request['boss'] ?? false) === true;
    $mobPower = array_key_exists('mob_power', $request) ? $integer('mob_power', 1, 1, 2147483647) : null;
    $adaptivePower = $mobPower === null ? 100
        : (int) min($settings['mobs.max_power'] ?? 10000, max($settings['mobs.min_power'] ?? 1, $mobPower));
    $mobLevel = array_key_exists('mob_level', $request) ? $integer('mob_level', 1, 1, 10000) : null;
    $scale = $integer('scale', 100, 1, 1000);
    $party = $integer('party', 1, 1, 64);
    $tier = $integer('tier', 1, 1, 3);
    $depth = $integer('depth', 0, 0, 100);
    $levels = array_key_exists('level', $request) ? [$integer('level', 1, 1, 10000)] : [1, 5, 10, 20, 30, 45, 60, 80, 100];
    if (array_key_exists('context', $request)) {
        if (!in_array($request['context'], $contexts, true)) throw new InvalidArgumentException('Неизвестный контекст боя');
        $contexts = [$request['context']];
    }
    $depthFactor = 1 + log1p($depth * $settings['dungeon.depth_mult'] / 100);
    $difficulty = tuning_curve($settings['dungeon.tier_mult'], $tier) / 100 * $depthFactor;
    $powerBias = ($adaptivePower - 100) / ($adaptivePower + 100);
    $tierReward = tuning_curve($settings['dungeon.tier_reward'], $tier) / 100;
    if (!is_finite($difficulty) || $difficulty <= 0 || !is_finite($tierReward)) {
        throw new InvalidArgumentException('Кривые подземелья дают недопустимую сложность');
    }
    $limit = $settings['targets.tolerance'] / 100;
    $rows = [];
    foreach ($levels as $level) {
        $power = tuning_curve($settings['targets.player_power_curve'], $level);
        $target = tuning_curve($settings['targets.gold_per_hour_curve'], $level);
        $mobLevelPower = $mobLevel === null ? $power : tuning_curve($settings['targets.player_power_curve'], $mobLevel);
        $fixedPower = $mobPower ?? (int) round(min(2147483647, max(1, $mobLevelPower * 18)));
        if (!is_finite($power) || $power <= 0 || !is_finite($target) || $target <= 0) {
            throw new InvalidArgumentException("Кривые уровня $level должны быть положительными");
        }
        foreach ([.75, 1., 1.3] as $gear) {
            $ready = min($settings['gear.readiness_max'] / 100, max($settings['gear.readiness_min'] / 100, $gear));
            foreach ($contexts as $context) {
                $map = $context === 'map';
                $bias = $map ? 0. : $powerBias;
                $size = $map ? 1 : $party;
                $adds = $boss ? 1 : $settings['ctx.adds'][$context];
                $time = $settings['ctx.ttk'][$context];
                $survival = $settings['ctx.ttd'][$context];
                $factor = ($map ? 1. : $ready ** ($settings['ctx.gear_e'][$context] / 100 - 1))
                    * ($context === 'dungeon' ? $difficulty : 1) * $scale / (100 * $adds);
                $healthSeconds = $time * $factor * $healthPercent / 100 * $size ** ($settings['ctx.party_q'][$context] / 100);
                foreach ([.7, .9, 1., 1.3] as $build) {
                    $attack = $power * $gear * $build * 1.5;
                    $ehp = $power * $gear * (26000 / 600) / $build;
                    $referenceHealth = $map ? ($mobPower === null ? $mobLevelPower * (26000 / 600) : max(1, intdiv($fixedPower, 40)) * 35) : $ehp;
                    $hp = $map ? (float) $fixedPower : $attack * ($boss ? max(60 * $size, $healthSeconds) * (1.2 + .2 * $bias)
                        : $healthSeconds * (1 + .25 * $bias));
                    $referenceDamage = $boss ? $referenceHealth / 10 * ($map ? 1. : .90 + .10 * $bias)
                        : $referenceHealth / $survival * $factor * $damagePercent / 100 * (1 + .15 * $bias)
                            / ($context === 'dungeon' ? sqrt($depthFactor) : 1.);
                    $dps = $referenceDamage;
                    $threat = sqrt($hp * $referenceDamage);
                    $gold = $settings['rewards.gold_k'] / 100 * ($threat / 10) ** ($settings['rewards.reward_exponent'] / 100)
                        * $settings['ctx.reward_mult'][$context] / 100 * ($context === 'dungeon' ? $tierReward : 1);
                    $ttk = $hp * $adds / ($attack * $size);
                    $ttd = $ehp / ($dps * $adds);
                    $hour = $gold * $adds * 3600 / $ttk;
                    if (!is_finite($ttk) || !is_finite($ttd) || !is_finite($hour) || !is_finite($threat)
                        || !is_finite($gold) || !is_finite($hp) || !is_finite($dps)) {
                        throw new InvalidArgumentException('Модель боя дала неконечный результат: проверьте кривые и коэффициенты контекстов');
                    }
                    $rows[] = compact('level', 'gear', 'context', 'build', 'hp', 'dps', 'threat', 'gold', 'ttk', 'ttd', 'target') + [
                        'gold_per_hour' => $hour, 'deviation' => $hour / $target - 1, 'manual_override' => $scale !== 100 || (!$map && $adaptivePower !== 100),
                        'outside' => abs($ttk / ($boss && !$map ? 72 : $time) - 1) > $limit || abs($ttd / ($boss && !$map ? 10 / .90 : $survival) - 1) > $limit,
                    ];
                }
            }
        }
    }
    return $rows;
}

function tuning_snapshot_field(): array
{
    return ['settings_hash'=>['type'=>'string','description'=>'Optional hash from earlier balance evidence. A changed snapshot requires a new baseline.']];
}

function tuning_encounter_fields(): array
{
    $settings = ['type'=>'object','additionalProperties'=>false,'properties'=>[
        'mob_power'=>['type'=>'integer','minimum'=>1,'maximum'=>2147483647],
        'profile'=>['type'=>'string'], 'boss'=>['type'=>'boolean'],
        'scale'=>['type'=>'integer','minimum'=>1,'maximum'=>1000],
        'tier'=>['type'=>'integer','minimum'=>1,'maximum'=>3],
        'depth'=>['type'=>'integer','minimum'=>0,'maximum'=>100],
    ]];
    return [
        'context'=>['type'=>'string','enum'=>['map','scenario','dungeon','quest']],
        'level'=>['type'=>'integer','minimum'=>1,'maximum'=>10000],
        'party'=>['type'=>'integer','minimum'=>1,'maximum'=>64,'description'=>'Compare solo and this party size. Default 4.'],
        'before'=>$settings + ['required'=>['mob_power']], 'after'=>$settings,
    ] + tuning_snapshot_field();
}

/** Compare actual content inputs on identical reference builds. */
function tuning_encounter(array $settings, array $args): array
{
    $fields = tuning_encounter_fields();
    $context = $args['context'] ?? null;
    if (!in_array($context, $fields['context']['enum'], true)) {
        throw new InvalidArgumentException('Укажите контекст боя: map, scenario, dungeon или quest');
    }
    $level = tuning_request_int($args['level'] ?? null, 'level', 1, 10000);
    $party = tuning_request_int($args['party'] ?? 4, 'party', 1, 64);
    $before = $args['before'] ?? null;
    $after = array_key_exists('after', $args) ? $args['after'] : [];
    $allowed = $fields['before']['properties'];
    if (!is_array($before) || !array_key_exists('mob_power', $before) || !is_array($after)
        || array_diff_key($before, $allowed) || array_diff_key($after, $allowed)) {
        throw new InvalidArgumentException('Нужен before.mob_power. В before и after допустимы только mob_power, profile, boss, scale, tier и depth');
    }
    foreach ([$before, $after] as $config) {
        if (array_key_exists('boss', $config) && !is_bool($config['boss'])) {
            throw new InvalidArgumentException('boss должен быть логическим значением');
        }
        foreach ($config as $key => $value) {
            if ($allowed[$key]['type'] === 'integer') {
                tuning_request_int($value, $key, $allowed[$key]['minimum'], $allowed[$key]['maximum']);
            }
        }
    }
    $candidate = array_replace($before, $after);
    $cohorts = [];
    foreach ($context === 'map' || $party === 1 ? [1] : [1, $party] as $size) {
        $reference = ['context'=>$context,'level'=>$level,'party'=>$size];
        $input = static fn(array $config): array => $reference + $config + [
            'profile'=>!empty($config['boss']) ? 'boss' : ($context === 'quest' ? 'quest' : 'trash'),
        ];
        $baseline = tuning_simulate($settings, $input($before));
        $proposal = $after === [] ? $baseline : tuning_simulate($settings, $input($candidate));
        $sample = ['party'=>$size,'builds'=>count($baseline),'metrics'=>[]];
        foreach (['hp','dps','ttk','ttd','gold'] as $metric) {
            $from = array_column($baseline, $metric);
            $to = array_column($proposal, $metric);
            $deltas = array_map(fn($a, $b) => round(100 * ($b / $a - 1), 2), $from, $to);
            $sample['metrics'][$metric] = [
                'before'=>[min($from), max($from)], 'after'=>[min($to), max($to)],
                'change_pct'=>[min($deltas), max($deltas)],
            ];
        }
        $cohorts[] = $sample;
    }
    return [
        'evidence'=>'reference_model', 'context'=>$context, 'level'=>$level,
        'scaling'=>$context === 'map' ? 'fixed_hp_from_power' : 'adaptive_after_player_scaling',
        'before'=>$before, 'after'=>$candidate, 'cohorts'=>$cohorts,
        'limits'=>'Synthetic builds. No player telemetry, overlapping mechanics, healing, avoidance or live damage-cap validation.',
    ];
}

function tuning_drop_slots(array $row): array
{
    $counts = sscanf((string)($row['it_drop_count'] ?? ''), '|%d|%d|%d|%d|%d|');
    $chances = sscanf((string)($row['it_drop_chance'] ?? ''), '|%f|%f|%f|%f|%f|');
    $slots = [];
    for ($i = 0; $i < 5; ++$i) {
        $id = (int)($row["it_drop_$i"] ?? 0);
        $count = (int)($counts[$i] ?? 0);
        if ($id <= 0 || $count <= 0) continue;
        $slots[] = ['slot'=>$i,'item_id'=>$id,'quantity'=>$count,
            'chance_pct'=>max(0., min(100., (float)($chances[$i] ?? 0)))];
    }
    return $slots;
}

function tuning_drop_pacing(array $row): array
{
    $slots = tuning_drop_slots($row);
    $items = [];
    foreach ($slots as $slot) {
        $id = $slot['item_id'];
        $p = $slot['chance_pct'] / 100.;
        $items[$id] ??= ['item_id'=>$id,'log_miss'=>0.,'items_per_kill'=>0.];
        $items[$id]['log_miss'] += log1p(-$p);
        $items[$id]['items_per_kill'] += $slot['quantity'] * $p;
    }
    foreach ($items as &$item) {
        $logMiss = $item['log_miss'];
        $p = -expm1($logMiss);
        unset($item['log_miss']);
        $item += ['chance_per_kill_pct'=>100 * $p,'mean_kills'=>$p > 0 ? 1 / $p : null,
            'p50_kills'=>$p >= 1 ? 1 : ($p > 0 ? ceil(log(.5) / $logMiss) : null),
            'p90_kills'=>$p >= 1 ? 1 : ($p > 0 ? ceil(log(.1) / $logMiss) : null)];
    }
    unset($item);
    return ['slots'=>$slots,'items'=>array_values($items)];
}

function tuning_loot_fields(): array
{
    return [
        'id'=>['type'=>'integer','minimum'=>1,'description'=>'Mob record ID. Omit for a new loot table.'],
        'draft'=>['type'=>'object','description'=>'Proposed mob fields, including the drop slots, counts and percentage vector.'],
        'target_kills'=>['type'=>'integer','minimum'=>1,'maximum'=>1000000,'description'=>'Optional eligible kills by which a player should obtain at least one drop.'],
        'target_probability_pct'=>['type'=>'number','exclusiveMinimum'=>0,'maximum'=>100,'description'=>'Probability of getting at least one drop by target_kills. Default 90%.'],
    ] + tuning_snapshot_field();
}

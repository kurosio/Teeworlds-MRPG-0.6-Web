<?php
declare(strict_types=1);

function tuning_adaptive_power(array $settings, int $power): int
{
    return (int)min($settings['mobs.max_power'] ?? 10000, max($settings['mobs.min_power'] ?? 1, $power));
}

function tuning_effective_power(array $settings, array $input): int
{
    $power = (int)$input['mob_power'];
    return $input['context'] === 'map' ? $power : tuning_adaptive_power($settings, $power);
}

// Match Roster::Add. Average each player's readiness before applying the gear limits.
function tuning_roster(array $settings, mixed $players): array
{
    if (!is_array($players) || !array_is_list($players) || !$players || count($players) > 64) {
        throw new InvalidArgumentException('roster должен содержать от 1 до 64 участников');
    }
    $size = count($players);
    $health = $classes = [];
    $totalDps = $totalReadiness = 0.;
    foreach ($players as $i => $player) {
        if (!is_array($player) || array_diff_key($player, array_flip(['level','hp','dps','class']))) {
            throw new InvalidArgumentException("roster[$i] должен содержать level, hp, dps");
        }
        $level = tuning_request_int($player['level'] ?? null, "roster[$i].level", 1, 10000);
        $hp = tuning_request_int($player['hp'] ?? null, "roster[$i].hp", 1, 2147483647);
        $dps = $player['dps'] ?? null;
        if ((!is_int($dps) && !is_float($dps)) || !is_finite($dps) || $dps < 1 || $dps > 1e12) {
            throw new InvalidArgumentException("roster[$i].dps вне диапазона");
        }
        $class = $player['class'] ?? null;
        if (!in_array($class, [null,'tank','dps','healer'], true)) {
            throw new InvalidArgumentException("roster[$i].class: tank, dps, healer");
        }
        $classes[] = $class;
        $health[] = $hp;
        $totalDps += $dps;
        $totalReadiness += sqrt($dps * $hp) / max(1., tuning_curve($settings['targets.player_power_curve'], $level));
    }
    return compact('size','health','classes','totalDps') + [
        'dps'=>$totalDps / $size, 'hp'=>array_sum($health) / $size, 'readiness'=>$totalReadiness / $size,
    ];
}

// ctx.adds divides the server's per-mob budget. Actual pack size only changes
// total HP and incoming pressure, never an individual mob's stats.
function tuning_pack_cells(array $settings, array $input, int $party, ?array $roster = null): array
{
    $boss = !empty($input['boss']) || $input['profile'] === 'boss';
    $expected = $boss ? 1 : $settings['ctx.adds'][$input['context']];
    $count = (int)($input['active_mobs'] ?? $expected);
    $cells = tuning_simulate($settings, $input + ['party'=>$party], $roster);
    foreach ($cells as &$cell) {
        $cell['active_mobs'] = $count;
        $cell['ttk'] *= $count / $expected;
        $cell['ttd'] *= $expected / $count;
    }
    return $cells;
}

// Replay the server's shared DamageBudget for synchronized base attacks at seconds 0 through 9.
function tuning_damage_window(int $health, int $incoming, bool $boss, ?int $tankHit = null): array
{
    $capacity = max(1., $health * ($boss ? .04 : .03));
    $refill = $health * .03;
    $burst = min($incoming, (int)floor($capacity + 1e-9));
    $available = $capacity - $burst;
    // The server spends the shared budget first, then rounds mitigation per hit.
    $received = static function (int $allowed) use ($tankHit): int {
        if (!$tankHit) return $allowed;
        return $allowed - intdiv($allowed, $tankHit) * intdiv($tankHit, 10) - intdiv($allowed % $tankHit, 10);
    };
    $loss = $received($burst);
    for ($second = 1; $second < 10 && $loss < $health; ++$second) {
        $available = min($capacity, $available + $refill);
        $allowed = min($incoming, (int)floor($available + 1e-9));
        $loss += $received($allowed);
        $available -= $allowed;
    }
    return ['first_burst_after_budget'=>$burst, 'first_burst_received'=>$received($burst), 'shared_refill_per_second'=>$refill,
        'hp_lost_in_10s'=>min($health, $loss)];
}

function tuning_roster_check(array $settings, array $input, array $roster): array
{
    $cell = tuning_pack_cells($settings, $input, $roster['size'], $roster)[0];
    $map = $input['context'] === 'map';
    $boss = !empty($input['boss']) || $input['profile'] === 'boss';
    // CPlayerBot::PrepareTargetFight and DamageAgainst round at different stages.
    $stat = static fn(float $value): int => (int)round(max(1., min(100000000., $value)));
    $hp = $map ? (int)$input['mob_power'] : $stat($cell['hp']);
    $count = $cell['active_mobs'];
    $worst = null;
    $limited = 0;
    foreach ($roster['health'] as $index => $health) {
        $hit = $boss && !$map ? max(1, (int)ceil($health * ($cell['dps'] / $roster['hp']))) : $stat($cell['dps']);
        $incoming = $count * $hit;
        $class = $roster['classes'][$index];
        $window = tuning_damage_window($health, $incoming, $boss, $class === 'tank' ? $hit : null);
        if ($incoming > $window['first_burst_after_budget']) ++$limited;
        $seconds = $health / $incoming;
        $fraction = $window['hp_lost_in_10s'] / $health;
        if ($worst === null || $fraction > $worst['loss_fraction']
            || ($fraction === $worst['loss_fraction'] && $seconds < $worst['raw_ttd_seconds'])) {
            $worst = ['player_index'=>$index,'class'=>$class,'loss_fraction'=>$fraction,'hp'=>$health,'base_hit'=>$hit,
                'raw_ttd_seconds'=>$seconds] + $window;
        }
    }
    return ['hp_per_mob'=>$hp, 'pack_ttk_seconds'=>$hp * $count / $roster['totalDps'],
        'most_exposed'=>$worst, 'players_burst_limited'=>$limited,
        'adaptive_hp_capped'=>!$map && $cell['hp'] > 100000000.];
}

function tuning_encounter_fields(): array
{
    $settings = ['type'=>'object','additionalProperties'=>false,'properties'=>[
        'active_mobs'=>['type'=>'integer','minimum'=>1,'maximum'=>1000,'description'=>'Simultaneous identical attackers. Defaults to ctx.adds or one boss.'],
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
        'roster'=>['type'=>'array','minItems'=>1,'maxItems'=>64,
            'description'=>'Optional measured players. Provide effective sustained DPS, maximum HP and level per participant. Omit party or match roster size.',
            'items'=>['type'=>'object','additionalProperties'=>false,'required'=>['level','hp','dps'],'properties'=>[
                'level'=>['type'=>'integer','minimum'=>1,'maximum'=>10000],
                'class'=>['type'=>'string','enum'=>['tank','dps','healer'],'description'=>'Tank mitigation applies after the shared cap. Supply measured DPS including class bonuses. Healing is not simulated.'],
                'hp'=>['type'=>'integer','minimum'=>1,'maximum'=>2147483647],
                'dps'=>['type'=>'number','minimum'=>1,'maximum'=>1e12],
            ]]],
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
    if (array_diff_key($args, $fields)) throw new InvalidArgumentException('Неизвестный параметр боя');
    $roster = array_key_exists('roster', $args) ? tuning_roster($settings, $args['roster']) : null;
    $party = tuning_request_int(array_key_exists('party', $args) ? $args['party'] : ($roster['size'] ?? 4), 'party', 1, 64);
    if ($roster && $party !== $roster['size']) throw new InvalidArgumentException('party должен совпадать с размером roster');
    $before = $args['before'] ?? null;
    $after = array_key_exists('after', $args) ? $args['after'] : [];
    $allowed = $fields['before']['properties'];
    if (!is_array($before) || !array_key_exists('mob_power', $before) || !is_array($after)
        || array_diff_key($before, $allowed) || array_diff_key($after, $allowed)) {
        throw new InvalidArgumentException('Нужен before.mob_power. В before и after допустимы только mob_power, active_mobs, profile, boss, scale, tier и depth');
    }
    foreach ([$before, $after] as $config) {
        if (array_key_exists('boss', $config) && !is_bool($config['boss'])) {
            throw new InvalidArgumentException('boss должен быть логическим значением');
        }
        if (array_key_exists('profile', $config) && !is_string($config['profile'])) {
            throw new InvalidArgumentException('profile должен быть строкой');
        }
        if ($context === 'quest' && (!empty($config['boss']) || ($config['profile'] ?? 'quest') !== 'quest')) {
            throw new InvalidArgumentException('Для quest сервер использует только профиль quest без boss');
        }
        foreach ($config as $key => $value) {
            if ($allowed[$key]['type'] === 'integer') {
                tuning_request_int($value, $key, $allowed[$key]['minimum'], $allowed[$key]['maximum']);
            }
        }
    }
    $candidate = array_replace($before, $after);
    $input = static fn(array $config): array => ['context'=>$context,'level'=>$level] + $config + [
        'profile'=>!empty($config['boss']) ? 'boss' : ($context === 'quest' ? 'quest' : 'trash'),
    ];
    $fromInput = $input($before);
    $toInput = $input($candidate);
    $cohorts = [];
    foreach ($context === 'map' || $party === 1 ? [1] : [1, $party] as $size) {
        $baseline = tuning_pack_cells($settings, $fromInput, $size);
        $proposal = $after === [] ? $baseline : tuning_pack_cells($settings, $toInput, $size);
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
    $effective = ['before'=>tuning_effective_power($settings, $fromInput),'after'=>tuning_effective_power($settings, $toInput)];
    $warnings = [];
    if ($effective['after'] !== (int)$candidate['mob_power']) $warnings[] = 'power_clamped';
    if ($effective['before'] === $effective['after'] && (int)$before['mob_power'] !== (int)$candidate['mob_power']) {
        $warnings[] = 'power_change_has_no_effect';
    }
    if ($level > max(array_column($settings['targets.player_power_curve'], 0))) $warnings[] = 'reference_level_above_curve';
    if ($toInput['profile'] === 'boss' && ($candidate['boss'] ?? null) === false) $warnings[] = 'boss_profile_still_active';
    return [
        'warnings'=>$warnings,
        'evidence'=>'reference_model', 'context'=>$context, 'level'=>$level,
        'scaling'=>$context === 'map' ? 'fixed_hp_from_power' : 'adaptive_after_player_scaling',
        'before'=>$before, 'after'=>$candidate, 'cohorts'=>$cohorts,
        'effective_power'=>$effective,
        'active_mobs'=>['before'=>$baseline[0]['active_mobs'],'after'=>$proposal[0]['active_mobs']],
        'roster_check'=>$roster ? [
            'party'=>$party,
            'before'=>tuning_roster_check($settings, $fromInput, $roster),
            'after'=>tuning_roster_check($settings, $toInput, $roster),
        ] : null,
        'limits'=>'Cohorts are synthetic. DPS/TTD assume one base hit per second before damage limits. Gold is model-only per mob. Map damage assumes default attributes without equipment. No healing, avoidance, weapon bonuses or overlapping mechanics.',
    ];
}

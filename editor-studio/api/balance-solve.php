<?php
declare(strict_types=1);

require_once __DIR__.'/tuning-lib.php';

function tuning_score(array $deviations): float
{
    // Mean squared deviation plus the variance term again: fitting the average
    // income level is not enough, spread across levels/gear/builds is penalized
    // twice so a candidate cannot win by fixing one slice and breaking others.
    $mean = $m2 = 0.;
    $n = 0;
    foreach ($deviations as $d) {
        $delta = $d - $mean;
        $mean += $delta / ++$n;
        $m2 += $delta * ($d - $mean);
    }
    return $mean * $mean + 2 * max(0., $m2 / $n);
}

function tuning_solve_fields(): array
{
    return [
        'mode'=>['type'=>'string','enum'=>['solve','simulate']],
        'changes'=>['type'=>'object','description'=>'Full proposed values for permitted tuning keys. Required in simulate mode.'],
        'context'=>['type'=>'string','enum'=>['map','scenario','dungeon','quest']],
        'level'=>['type'=>'integer','minimum'=>1,'maximum'=>10000],
    ] + tuning_snapshot_field();
}

function tuning_run_analysis(mysqli $db, array $rows, string $toolName, array $args): array
{
    $hash = tuning_settings_hash($rows);
    if (array_key_exists('settings_hash', $args) && $args['settings_hash'] !== $hash) {
        throw new CrInputError('Настройки баланса изменились. Повторите исходную проверку.', 409,
            ['code'=>'balance_snapshot_changed']);
    }
    if ($toolName === 'tuning_solve') {
        $report = tuning_fingerprint($db,$rows);
        if ($report['stale']) throw new CrInputError('Отчёт устарел. Пересчитайте его.', 409, ['code'=>'stale_report']);
        $result = tuning_solve($rows,$report,$args);
    } else {
        $settings = tuning_values($rows);
        $result = match ($toolName) {
            'tuning_encounter' => tuning_encounter($settings,$args),
            'tuning_loot' => tuning_loot($db,$settings,$args),
            default => throw new InvalidArgumentException('Неизвестный анализ баланса'),
        };
    }
    return $result + ['settings_hash'=>$hash];
}

function tuning_solve(array $rows, array $report, array $args): array
{
    if ($report['stale']) throw new InvalidArgumentException('Отчёт устарел. Пересчитайте его.');
    $mode = $args['mode'] ?? 'solve';
    if (!in_array($mode, ['solve', 'simulate'], true)) throw new InvalidArgumentException('Неизвестный режим подбора');
    $initial = tuning_values($rows);
    // Simulate exactly what the submit gate will accept: verify.max_change is
    // the live per-coordinate limit, so capping simulation lower would let an
    // AI propose values it never actually evaluated.
    $limit = (float)$initial['verify.max_change'];
    $filter = array_intersect_key($args, array_flip(['context','level']));
    // AI clients may send level as 60.0 or "60"; normalize once, fail clearly otherwise.
    if (isset($filter['context']) && !in_array($filter['context'], ['map','scenario','dungeon','quest'], true)) {
        throw new InvalidArgumentException('Неизвестный контекст боя');
    }
    if (isset($filter['level'])) {
        $filter['level'] = tuning_request_int($filter['level'], 'level', 1, 10000);
    }
    $memo = [];
    $baselineMetrics = [];
    $tolerance = $initial['targets.tolerance'] / 100;
    $targets = [];
    foreach (array_keys($initial['ctx.ttk']) as $context) $targets[$context] = tuning_combat_targets($initial,$context);
    $evaluate = static function (array $values, ?string $scope = null) use ($filter, $initial, $tolerance, $targets, &$baselineMetrics, &$memo): array {
        // Search changes one context at a time. Cache just its deviations, not full grids.
        // Every finalist is checked again on all contexts like an explicit simulation.
        $key = $scope === null ? json_encode($values, JSON_THROW_ON_ERROR) : implode('/', [
            $scope, $values['ctx.ttk'][$scope], $values['ctx.ttd'][$scope], $values['ctx.gear_e'][$scope],
            $values['rewards.gold_k'], $values['rewards.reward_exponent'],
        ]);
        if (isset($memo[$key])) return $memo[$key];
        $cells = tuning_simulate($values, $scope === null ? [] : ['context'=>$scope], null, $filter['level'] ?? null);
        $isBaseline = $values === $initial;
        $previous = $positions = [];
        $monotonic = 0;
        $corridor = 0;
        $selected = [];
        $insideRegressions = $outsideCount = $outsideRegressions = 0;
        $outsideDeviation = 0.;
        foreach ($cells as $cell) {
            $context = $cell['context'];
            $inFilter = (!isset($filter['context']) || $filter['context'] === $context)
                && (!isset($filter['level']) || $filter['level'] === $cell['level']);
            $index = $positions[$context] ?? 0;
            $positions[$context] = $index + 1;
            $line = $context . '/' . $cell['gear'] . '/' . $cell['build'];
            $metrics = [];
            foreach (['hp', 'dps'] as $metric) {
                $metrics[$metric] = max(0, ($previous[$line][$metric] ?? 0) - $cell[$metric]);
            }
            $previous[$line] = $cell;
            foreach (['ttk', 'ttd'] as $metric) {
                $metrics[$metric] = max(0, abs($cell[$metric] / $targets[$context][$metric] - 1) - $tolerance);
            }
            $regressions = 0;
            if ($isBaseline) {
                $baselineMetrics[$context][$index] = $metrics;
            } else {
                foreach ($metrics as $metric => $excess) {
                    if ($excess > $baselineMetrics[$context][$index][$metric] + 1e-9) ++$regressions;
                }
            }
            if ($inFilter) {
                $insideRegressions += $regressions;
                $monotonic += (int)($metrics['hp'] > 0) + (int)($metrics['dps'] > 0);
                $corridor += (int)($metrics['ttk'] > 0) + (int)($metrics['ttd'] > 0);
                $selected[] = $cell;
            } else {
                ++$outsideCount;
                $outsideDeviation += abs($cell['deviation']);
                $outsideRegressions += $regressions;
            }
            if ($scope !== null && $regressions > 0) {
                return $memo[$key] = ['regressions'=>$regressions];
            }
        }
        if (!$selected) throw new InvalidArgumentException('Уровень или контекст отсутствует в отчёте');
        if ($scope !== null) return $memo[$key] = ['deviations'=>array_column($selected,'deviation'), 'regressions'=>0];
        // Worst cells by income deviation: the AI iterates hypotheses against
        // concrete gear/build/context slices instead of one aggregate number.
        $worst = $selected;
        usort($worst, fn($a,$b)=>abs($b['deviation']) <=> abs($a['deviation']));
        $worst = array_map(
            fn($c)=>array_intersect_key($c, array_flip(['level','gear','build','context','ttk','ttd','gold_per_hour','target','deviation','outside'])),
            array_slice($worst, 0, 5)
        );
        return $memo[$key] = [
            'score'=>tuning_score(array_column($selected,'deviation')), 'violations'=>$monotonic + $corridor + $outsideRegressions,
            'regressions'=>$insideRegressions + $outsideRegressions,
            'selected_regressions'=>$insideRegressions,
            'outside_slice' => [
                'cells' => $outsideCount,
                'regressions' => $outsideRegressions,
                'mean_absolute_income_deviation' => $outsideCount ? $outsideDeviation / $outsideCount : null,
            ],
            'monotonic_violations'=>$monotonic, 'corridor_violations'=>$corridor,
            'gold_per_hour'=>array_sum(array_column($selected,'gold_per_hour'))/count($selected),
            'worst'=>$worst,
        ];
    };
    $base = $evaluate($initial);
    if ($mode === 'simulate') {
        $values = $initial;
        $changes = $args['changes'] ?? [];
        if (!is_array($changes) || !$changes || count($changes) > $initial['verify.max_ops']) throw new InvalidArgumentException('Неверное число правок');
        foreach ($changes as $key=>$v) {
            if (!tuning_ai_key((string)$key)) throw new InvalidArgumentException("Недоступный ключ $key");
            if (!isset($rows[$key])) throw new InvalidArgumentException("Отсутствует настройка $key");
            tuning_validate($rows[$key],json_encode($v,JSON_THROW_ON_ERROR),$limit);
            $values[$key] = $v;
        }
        return ['report_hash'=>$report['hash'] ?? null, 'slice'=>$filter, 'before'=>$base, 'after'=>$evaluate($values)];
    }
    $coordinates = [['rewards.gold_k',null],['rewards.reward_exponent',null]];
    $contexts = isset($filter['context']) ? [$filter['context']] : ['map','scenario','dungeon','quest'];
    foreach ($contexts as $context) {
        $coordinates[] = ['ctx.ttd',$context];
        if ($context !== 'map') {
            $coordinates[] = ['ctx.ttk',$context];
            $coordinates[] = ['ctx.gear_e',$context];
        }
    }
    $candidates = [];
    $seen = [];
    foreach (['Минимальное изменение'=>10.,'Минимальное отклонение'=>0.,'Компромисс'=>1.] as $label=>$penalty) {
        $values = $initial;
        $cost = $base['score'];
        for ($pass = 0; $pass < 3; ++$pass) {
            foreach ($coordinates as [$name,$cell]) {
                $center = $cell === null ? $values[$name] : $values[$name][$cell];
                foreach ([-1,1] as $sign) {
                    $try = $values;
                    $next = (int)round($center * pow(1.25, $sign / (2 << $pass)));
                    if ($next === $center) $next += $sign;
                    if ($cell === null) $try[$name] = $next;
                    else $try[$name][$cell] = $next;
                    try {
                        tuning_validate($rows[$name], json_encode($try[$name],JSON_THROW_ON_ERROR), $limit);
                    } catch (InvalidArgumentException) {
                        continue;
                    }
                    $changes = array_filter($try, fn($v,$k)=>$v !== $initial[$k], ARRAY_FILTER_USE_BOTH);
                    if (count($changes) > $initial['verify.max_ops']) continue;
                    $deviations = [];
                    foreach ($contexts as $context) {
                        $result = $evaluate($try, $context);
                        if ($result['regressions']) continue 2;
                        array_push($deviations, ...$result['deviations']);
                    }
                    $j = tuning_score($deviations);
                    foreach ($coordinates as [$key,$axis]) {
                        $origin = $axis === null ? $initial[$key] : $initial[$key][$axis];
                        $value = $axis === null ? $try[$key] : $try[$key][$axis];
                        $j += $penalty * (($value - $origin) / max(1, abs($origin)))**2;
                    }
                    if ($j < $cost - 1e-12) {
                        $values = $try;
                        $cost = $j;
                    }
                }
            }
        }
        $changes = array_filter($values, fn($v,$key)=>$v !== $initial[$key], ARRAY_FILTER_USE_BOTH);
        if ($changes) {
            $key = serialize($changes);
            if (!isset($seen[$key])) {
                $best = $evaluate($values);
                if ($best['regressions'] > 0 || $best['score'] >= $base['score']) continue;
                $candidates[] = ['label'=>$label,'changes'=>$changes,'after'=>$best];
                $seen[$key] = true;
            }
        }
    }
    // Explain an empty result instead of leaving the caller to guess: the split
    // counters in "before" show whether the corridor, monotonicity, the change
    // limit or the penalty made every candidate lose.
    $note = $candidates ? null : 'В пределах лимита нет улучшения оценки без новых или усилившихся нарушений TTK/TTD и монотонности.';
    return ['report_hash'=>$report['hash'] ?? null,'slice'=>$filter,'before'=>$base,'candidates'=>$candidates,'note'=>$note];
}

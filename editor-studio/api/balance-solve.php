<?php
declare(strict_types=1);

require_once __DIR__.'/tuning-lib.php';

function tuning_score(array $cells): float
{
    // Mean squared deviation plus the variance term again: fitting the average
    // income level is not enough, spread across levels/gear/builds is penalized
    // twice so a candidate cannot win by fixing one slice and breaking others.
    $sum = $square = 0.;
    foreach ($cells as $cell) {
        $d = $cell['deviation'];
        $sum += $d;
        $square += $d * $d;
    }
    $mean = $sum / count($cells);
    $mse = $square / count($cells);
    return $mse + max(0, $mse - $mean * $mean);
}

function tuning_solve(array $rows, array $report, array $args): array
{
    if ($report['stale']) throw new InvalidArgumentException('Отчёт устарел. Пересчитайте его.');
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
        $filter['level'] = tuning_request_int($filter['level'], 'level', 1, 100);
    }
    $memo = [];
    // $exact=false is for solver candidate trials: a candidate with any
    // violation is rejected regardless of its score, so evaluation stops at
    // the first violation instead of simulating/collecting the whole grid.
    // Base and simulate-mode evaluations stay exact (reported counts and the
    // worst-cell list must be complete) and run first, seeding the memo.
    $evaluate = static function (array $values, bool $exact = true) use ($filter, $initial, &$memo): array {
        $key = json_encode($values, JSON_THROW_ON_ERROR);
        if (isset($memo[$key])) return $memo[$key];
        $cells = tuning_simulate($values);
        $previous = [];
        $monotonic = 0;
        $corridor = 0;
        $selected = [];
        foreach ($cells as $cell) {
            $context = $cell['context'];
            $inFilter = (!isset($filter['context']) || $filter['context'] === $context)
                && (!isset($filter['level']) || $filter['level'] === $cell['level']);
            $line = $context . '/' . $cell['gear'] . '/' . $cell['build'];
            // Monotonicity is tracked across all levels, but only violations inside
            // the requested slice block a point solve: a broken unrelated context
            // must not make every candidate infeasible.
            if ($inFilter) {
                foreach (['hp','dps'] as $metric) {
                    if ($cell[$metric] < ($previous[$line][$metric] ?? 0)) ++$monotonic;
                }
            }
            $previous[$line] = $cell;
            // Do not move the acceptance corridor along with a proposed change.
            if ($inFilter) {
                foreach (['ttk','ttd'] as $metric) {
                    if (abs($cell[$metric] / $initial['ctx.'.$metric][$context] - 1) >
                        $initial['targets.tolerance']/100) ++$corridor;
                }
            }
            if (!$exact && $monotonic + $corridor > 0) {
                return $memo[$key] = [
                    'score'=>INF, 'violations'=>$monotonic + $corridor,
                    'monotonic_violations'=>$monotonic, 'corridor_violations'=>$corridor,
                    'gold_per_hour'=>0., 'worst'=>[]
                ];
            }
            if (!$inFilter) continue;
            $selected[] = $cell;
        }
        if (!$selected) throw new InvalidArgumentException('Уровень или контекст отсутствует в отчёте');
        // Worst cells by income deviation: the AI iterates hypotheses against
        // concrete gear/build/context slices instead of one aggregate number.
        $worst = $selected;
        usort($worst, fn($a,$b)=>abs($b['deviation']) <=> abs($a['deviation']));
        $worst = array_map(
            fn($c)=>array_intersect_key($c, array_flip(['level','gear','build','context','ttk','ttd','gold_per_hour','target','deviation','outside'])),
            array_slice($worst, 0, 5)
        );
        return $memo[$key] = [
            'score'=>tuning_score($selected), 'violations'=>$monotonic + $corridor,
            'monotonic_violations'=>$monotonic, 'corridor_violations'=>$corridor,
            'gold_per_hour'=>array_sum(array_column($selected,'gold_per_hour'))/count($selected),
            'worst'=>$worst,
        ];
    };
    $base = $evaluate($initial);
    if (($args['mode'] ?? 'solve') === 'simulate') {
        $values = $initial;
        $changes = $args['changes'] ?? [];
        if (!is_array($changes) || !$changes || count($changes) > $initial['verify.max_ops']) throw new InvalidArgumentException('Неверное число правок');
        foreach ($changes as $key=>$v) {
            if (!tuning_ai_key((string)$key)) throw new InvalidArgumentException("Недоступный ключ $key");
            if (!isset($rows[$key])) throw new InvalidArgumentException("Отсутствует настройка $key");
            tuning_validate($rows[$key],json_encode($v,JSON_THROW_ON_ERROR),$limit);
            $values[$key] = $v;
        }
        return ['before'=>$base, 'after'=>$evaluate($values)];
    }
    $coordinates = [['rewards.gold_k',null],['rewards.reward_exponent',null]];
    foreach (['map','scenario','dungeon','quest'] as $context) {
        if (isset($filter['context']) && $filter['context'] !== $context) continue;
        $coordinates[] = ['ctx.ttk',$context];
        $coordinates[] = ['ctx.ttd',$context];
        // Gear sensitivity lets the solver fix income/TTK spread across gear
        // readiness, which gold coefficients alone cannot reach.
        $coordinates[] = ['ctx.gear_e',$context];
    }
    $candidates = [];
    foreach (['Минимальное изменение'=>10.,'Минимальное отклонение'=>0.,'Компромисс'=>1.] as $label=>$penalty) {
        $values = $initial;
        $best = $base;
        $cost = $base['score'];
        for ($pass = 0; $pass < 3; ++$pass) {
            foreach ($coordinates as [$name,$cell]) {
                $center = $cell === null ? $values[$name] : $values[$name][$cell];
                foreach ([-1,1] as $sign) {
                    $try = $values;
                    $next = (int)round($center * pow(1.25, $sign / (2 << $pass)));
                    if ($next === $center) continue;
                    if ($cell === null) $try[$name] = $next;
                    else $try[$name][$cell] = $next;
                    try {
                        tuning_validate($rows[$name], json_encode($try[$name],JSON_THROW_ON_ERROR), $limit);
                    } catch (InvalidArgumentException) {
                        continue;
                    }
                    $changes = array_filter($try, fn($v,$k)=>$v !== $initial[$k], ARRAY_FILTER_USE_BOTH);
                    if (count($changes) > $initial['verify.max_ops']) continue;
                    $result = $evaluate($try, false);
                    $j = $result['score'];
                    foreach ($coordinates as [$key,$axis]) {
                        $ratio = $axis === null ? $try[$key]/$initial[$key] : $try[$key][$axis]/$initial[$key][$axis];
                        $j += $penalty * ($ratio-1)**2;
                    }
                    if (!$result['violations'] && $j < $cost) {
                        $values = $try;
                        $cost = $j;
                        $best = $result;
                    }
                }
            }
        }
        $changes = array_filter($values, fn($v,$key)=>$v !== $initial[$key], ARRAY_FILTER_USE_BOTH);
        if ($changes) $candidates[] = ['label'=>$label,'changes'=>$changes,'after'=>$best];
    }
    // Explain an empty result instead of leaving the caller to guess: the split
    // counters in "before" show whether the corridor, monotonicity, the change
    // limit or the penalty made every candidate lose.
    $note = $candidates ? null : ($base['violations'] > 0
        ? 'Нет допустимых кандидатов: базовые нарушения в выбранном срезе (монотонность: '
            . $base['monotonic_violations'] . ', коридор TTK/TTD: ' . $base['corridor_violations']
            . ') не исправляются доступными ключами. Проверьте кривые силы и целевые времена.'
        : 'Нет допустимых кандидатов: ни одно изменение в пределах лимита не улучшает оценку без нарушений.');
    return ['before'=>$base,'candidates'=>$candidates,'note'=>$note];
}

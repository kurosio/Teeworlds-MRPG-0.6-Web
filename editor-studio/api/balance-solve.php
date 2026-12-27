<?php
declare(strict_types=1);

require_once __DIR__.'/tuning-lib.php';

function tuning_score(array $cells): float
{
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
    $limit = min(15, $initial['verify.max_change']);
    $filter = array_intersect_key($args, array_flip(['context','level']));
    $memo = [];
    $evaluate = static function (array $values) use ($filter, $initial, &$memo): array {
        $key = json_encode($values, JSON_THROW_ON_ERROR);
        if (isset($memo[$key])) return $memo[$key];
        $cells = tuning_simulate($values);
        $previous = [];
        $violations = 0;
        $selected = [];
        foreach ($cells as $cell) {
            $context = $cell['context'];
            $line = $context . '/' . $cell['gear'] . '/' . $cell['build'];
            foreach (['hp','dps'] as $metric) {
                if ($cell[$metric] < ($previous[$line][$metric] ?? 0)) ++$violations;
            }
            $previous[$line] = $cell;
            // Do not move the acceptance corridor along with a proposed change.
            foreach (['ttk','ttd'] as $metric) {
                if (abs($cell[$metric] / $initial['ctx.'.$metric][$context] - 1) >
                    $initial['targets.tolerance']/100) ++$violations;
            }
            if (isset($filter['context']) && $filter['context'] !== $context) continue;
            if (isset($filter['level']) && $filter['level'] !== $cell['level']) continue;
            $selected[] = $cell;
        }
        if (!$selected) throw new InvalidArgumentException('Уровень или контекст отсутствует в отчёте');
        return $memo[$key] = [
            'score'=>tuning_score($selected), 'violations'=>$violations,
            'gold_per_hour'=>array_sum(array_column($selected,'gold_per_hour'))/count($selected)
        ];
    };
    $base = $evaluate($initial);
    if (($args['mode'] ?? 'solve') === 'simulate') {
        $values = $initial;
        $changes = $args['changes'] ?? [];
        if (!is_array($changes) || !$changes || count($changes) > $initial['verify.max_ops']) throw new InvalidArgumentException('Неверное число правок');
        foreach ($changes as $key=>$v) {
            if (!tuning_ai_key((string)$key)) throw new InvalidArgumentException("Недоступный ключ $key");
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
                    $result = $evaluate($try);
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
    return ['before'=>$base,'candidates'=>$candidates];
}

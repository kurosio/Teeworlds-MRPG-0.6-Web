<?php
declare(strict_types=1);

// Preview only. The game validates the shared settings and computes live combat in C++.
function tuning_curve(array $points, int $level): float
{
    [$x,$y] = $points[0];
    if ($level <= $x) return (float)$y;
    foreach (array_slice($points,1) as [$next,$value]) {
        if ($level <= $next) return $y + ($level-$x)/($next-$x) * ($value-$y);
        [$x,$y] = [$next,$value];
    }
    return (float)$y;
}

function tuning_simulate(array $settings, array $request = []): array
{
    if (strlen(json_encode(['settings'=>$settings, 'request'=>(object)$request], JSON_THROW_ON_ERROR)) > 131072) {
        throw new InvalidArgumentException('Слишком большой запрос');
    }
    $integer = static function(string $key, int $default, int $min, int $max) use ($request): int {
        $value = array_key_exists($key,$request) ? $request[$key] : $default;
        if (!is_int($value) || $value < $min || $value > $max) {
            throw new InvalidArgumentException("$key — допустимо {$min}–{$max}");
        }
        return $value;
    };
    $profile = array_key_exists('profile',$request) ? $request['profile'] : 'trash';
    if (!is_string($profile) || !isset($settings['mobs.profiles'][$profile])) {
        throw new InvalidArgumentException('Неизвестный профиль моба');
    }
    [$healthPercent,$damagePercent] = $settings['mobs.profiles'][$profile];
    $scale = $integer('scale',100,1,1000);
    $party = $integer('party',1,1,64);
    $tier = $integer('tier',1,1,3);
    $depth = $integer('depth',0,0,100);
    $levels = array_key_exists('level',$request) ? [$integer('level',1,1,10000)] : [1,5,10,20,30,45,60,80,100];
    $contexts = ['map','scenario','dungeon','quest'];
    if (array_key_exists('context',$request)) {
        if (!in_array($request['context'],$contexts,true)) throw new InvalidArgumentException('Неизвестный контекст боя');
        $contexts = [$request['context']];
    }
    $difficulty = tuning_curve($settings['dungeon.tier_mult'],$tier)/100 * (1+$depth*$settings['dungeon.depth_mult']/100);
    $tierReward = tuning_curve($settings['dungeon.tier_reward'],$tier)/100;
    $limit = $settings['targets.tolerance']/100;
    $rows = [];
    foreach ($levels as $level) {
        $power = tuning_curve($settings['targets.player_power_curve'],$level);
        $target = tuning_curve($settings['targets.gold_per_hour_curve'],$level);
        foreach ([.75,1.,1.3] as $gear) {
            $ready = min($settings['gear.readiness_max']/100,max($settings['gear.readiness_min']/100,$gear));
            foreach ($contexts as $context) {
                $adds = $settings['ctx.adds'][$context];
                $time = $settings['ctx.ttk'][$context];
                $survival = $settings['ctx.ttd'][$context];
                $factor = $ready ** ($settings['ctx.gear_e'][$context]/100-1)
                    * ($context==='dungeon' ? $difficulty : 1) * $scale / (100*$adds);
                $group = $party ** ($settings['ctx.party_q'][$context]/100);
                foreach ([.7,.9,1.,1.3] as $build) {
                    $attack = $power*$gear*$build*1.5;
                    $ehp = $power*$gear*(26000/600)/$build;
                    $hp = $attack*$time*$factor*$healthPercent/100*$group;
                    $dps = $ehp/$survival*$factor*$damagePercent/100;
                    $threat = sqrt($hp*$dps);
                    $gold = $settings['rewards.gold_k']/100 * ($threat/10) ** ($settings['rewards.reward_exponent']/100)
                        * $settings['ctx.reward_mult'][$context]/100 * ($context==='dungeon' ? $tierReward : 1);
                    $ttk = $hp*$adds/$attack;
                    $ttd = $ehp/($dps*$adds);
                    $hour = $gold*$adds*3600/$ttk;
                    $rows[] = compact('level','gear','context','build','hp','dps','threat','gold','ttk','ttd','target') + [
                        'gold_per_hour'=>$hour,'deviation'=>$hour/$target-1,'manual_override'=>$scale!==100,
                        'outside'=>abs($ttk/$time-1)>$limit || abs($ttd/$survival-1)>$limit,
                    ];
                }
            }
        }
    }
    return $rows;
}

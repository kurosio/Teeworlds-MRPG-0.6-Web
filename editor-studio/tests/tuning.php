<?php
// Run only on a disposable database initialized with the shared dump.
declare(strict_types=1);
require __DIR__.'/../api/change-requests-lib.php';
require __DIR__.'/../api/balance-solve.php';

if (PHP_SAPI !== 'cli') exit;

function check(bool $ok, string $test): void
{
    if (!$ok) throw new RuntimeException($test);
}

function rejected(callable $run, string $label): void
{
    try {
        $run();
    } catch (InvalidArgumentException|CrInputError $e) {
        check(str_contains($e->getMessage(), $label), $e->getMessage());
        return;
    }
    throw new RuntimeException("Accepted $label");
}

$db = new mysqli('localhost',getenv('USER'),'','mrpg_tuning_test',0,getenv('MYSQL_UNIX_PORT'));
$rows = tuning_rows($db);
$values = tuning_values($rows);
foreach ($rows as $row) tuning_validate($row,$row['Value']);
check(count(array_filter($rows,fn($r)=>$r['resource']==='economy'))===20,'20 + 33');
tuning_fingerprint($db,$rows,true);
$op = ['type'=>'update','resource'=>'economy','id'=>1,'data'=>['Value'=>'57']];
rejected(fn()=>cr_assert_guest_resources([$op]),'только для чтения');
[$ops] = cr_prepare_for_submit($db,cr_normalize_ops([$op],40));
check($ops[0]['before']['Value']==='50','optimistic snapshot');
rejected(fn()=>cr_normalize_ops([array_replace($op,['data'=>['Type'=>'map']])],40),'значение');
rejected(fn()=>tuning_change($rows['rewards.gold_k'],['Min'=>20],15,false),'администратору');
tuning_change($rows['rewards.gold_k'],['Min'=>20],15,true);
rejected(fn()=>tuning_validate($rows['rewards.gold_k'],'58'),'rewards.gold_k');
$ttk = $values['ctx.ttk'];
$ttk['dungeon'] = 100000;
rejected(fn()=>tuning_validate($rows['ctx.ttk'],json_encode($ttk)),'ctx.ttk.dungeon');
$ttk['dungeon'] = 9;
tuning_validate($rows['ctx.ttk'],json_encode($ttk));

check(count(tuning_simulate($values)) === 432, 'full preview');
foreach (['scale'=>0,'party'=>65,'tier'=>4,'depth'=>-1,'level'=>null] as $field=>$bad) {
    rejected(fn()=>tuning_simulate($values,[$field=>$bad]),$field);
}
rejected(fn()=>tuning_simulate($values,['profile'=>'unknown']),'профиль');
rejected(fn()=>tuning_simulate($values,['context'=>'unknown']),'контекст');
rejected(fn()=>tuning_simulate($values,['extra'=>str_repeat('x',131072)]),'большой запрос');
$request = ['context'=>'dungeon','level'=>60];
$cells = tuning_simulate($values,$request);
check(count($cells)===12 && abs($cells[6]['ttk']-8)<1e-6 && abs($cells[6]['ttd']-25)<1e-6,'reference');
check(abs($cells[2]['ttk']-9.6)<.1 && abs($cells[10]['ttk']-6.7)<.1,'equipment');
check(abs(tuning_simulate($values,$request+['scale'=>150])[6]['ttk']-12)<1e-6,'scale');
check(abs(tuning_simulate($values,$request+['profile'=>'boss'])[6]['ttk']-32)<1e-6,'boss');
check(abs(tuning_simulate($values,$request+['party'=>3])[6]['hp']/$cells[6]['hp']-2.6)<.1,'party');
check(abs(tuning_simulate(array_replace($values,['ctx.ttk'=>$ttk]),$request)[6]['ttk']-9)<1e-6,'matrix');
$item = tuning_content($db,$values,'items',['AT1'=>1,'ATValue1'=>80,'InitialPrice'=>120]);
check($item['metrics']['ecu']===400.0 && count($item['issues'])===1,'item gate');
$quest = tuning_content($db,$values,'quests',['Money'=>10000,'EstimatedMinutes'=>10,'RecommendedLevel'=>17]);
check($quest['metrics']['target']==1700 && count($quest['issues'])===1,'quest gate');
$mob = tuning_content($db,$values,'bots_mobs',['Level'=>17,'it_drop_0'=>1,'it_drop_chance'=>'|100|','it_drop_count'=>'|100000|']);
check($mob['metrics']['level']===17 && $mob['metrics']['drop_share']>35 && count($mob['issues'])>=1,'mob gate');
$id = $db->query('SELECT ID FROM tw_items_list WHERE AT1=1 AND ATValue1>0 LIMIT 1')->fetch_row()[0];
$craft = tuning_content($db,$values,'crafts',['Price'=>0,'RequiredItems'=>"[$id/2]"]);
check($craft['metrics']['ecu']>0 && count($craft['issues'])===1,'craft gate');
$report = tuning_fingerprint($db,$rows,true);
$drops = tuning_drop_report($db,$report['cells'],$values);
check(count($drops)===(int)$db->query('SELECT COUNT(*) FROM tw_bots_mobs')->fetch_row()[0],'drop grid');
for ($i=0;$i<3;$i++) check($report===tuning_fingerprint($db,$rows,true),'stable fingerprint');
check((int)$db->query('SELECT COUNT(*) FROM tw_balance_fingerprint')->fetch_row()[0]===3,'retention');
$changed = $rows;
$changed['rewards.gold_k']['RowHash']=hash('sha256','changed');
$stale = tuning_fingerprint($db,$changed);
rejected(fn()=>tuning_solve($rows,$stale,[]),'устарел');
$solution = tuning_solve($rows,$report,$request);
check($solution===tuning_solve($rows,$report,$request),'deterministic solver');
check(count($solution['candidates'])>0,'candidate');
foreach ($solution['candidates'] as $candidate) {
    $sim = tuning_solve($rows,$report,$request+['mode'=>'simulate','changes'=>$candidate['changes']]);
    check($sim['before']['score'] > $sim['after']['score'] && !$sim['after']['violations'],'score');
}
// A neutral level-60 dungeon fight defines the synthetic target. Distort both reward coefficients.
$synthetic = $rows;
$curve = $values['targets.gold_per_hour_curve'];
$curve[3][1] = round($cells[6]['gold_per_hour']);
$synthetic['targets.gold_per_hour_curve']['Value'] = json_encode($curve,JSON_THROW_ON_ERROR);
foreach ([[57,95],[44,75]] as [$coefficient,$exponent]) {
    $synthetic['rewards.gold_k']['Value'] = (string)$coefficient;
    $synthetic['rewards.reward_exponent']['Value'] = (string)$exponent;
    $fit = tuning_solve($synthetic,['stale'=>false],$request);
    $best = $fit['candidates'];
    usort($best,fn($a,$b)=>$a['after']['score'] <=> $b['after']['score']);
    $params = array_replace(tuning_values($synthetic),$best[0]['changes']);
    check(abs($params['rewards.gold_k']/50-1)<=.1 && abs($params['rewards.reward_exponent']/85-1)<=.1,'parameter recovery');
    check($best[0]['after']['score'] < $fit['before']['score'] && !$best[0]['after']['violations'],'synthetic improvement');
    if ($coefficient===57) check(3*$best[0]['after']['score'] <= $fit['before']['score'],'threefold improvement on overpayment');
}
check(tuning_rows($db)===$rows,'no game data writes');
echo "Tuning integration OK\n";

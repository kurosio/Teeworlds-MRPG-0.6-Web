<?php
// Run only on a disposable database initialized with the shared dump.
declare(strict_types=1);
require __DIR__.'/../api/change-requests-lib.php';
require __DIR__.'/../api/balance-solve.php';
require_once __DIR__.'/../api/ai-chat-lib.php';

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
$eidolon = ['Group'=>'Equipment','Type'=>'Equip eidolon','Data'=>['eidolon'=>['bot_id'=>2,'story'=>str_repeat('猫',600)]]];
check(eidolon_data_error($eidolon, $db) === null, 'existing bot and Unicode story');
$eidolon['Data']['eidolon']['story'] .= 'x';
check(eidolon_data_error($eidolon) !== null, 'story limit');
$eidolon['Data'] = ['eidolon'=>['bot_id'=>2147483647]];
check(eidolon_data_error($eidolon, $db) !== null, 'missing bot');
$eidolon['Data'] = ['eidolon'=>['bot_id'=>2000000002]];
$ops = cr_order_ops([
    ['type'=>'create','resource'=>'items','tempId'=>2000000001,'data'=>$eidolon],
    ['type'=>'create','resource'=>'bots_info','tempId'=>2000000002,'data'=>['Name'=>'New']],
]);
check($ops[0]['resource'] === 'bots_info', 'create bot before item');
$resolved = editor_remap_references('items', $eidolon, [2000000002=>2]);
check($resolved['Data']['eidolon']['bot_id'] === 2, 'remap bot in item data');
$db->begin_transaction();
try {
    $items = editor_resources()['items'];
    $patch = ['Data'=>['eidolon'=>['bot_id'=>5,'story'=>'Тест 🌊']]];
    $encoded = encode_json_cols($patch, ['Data']);
    crud_update($db, $items, 57, $encoded);
    $saved = crud_fetch_row($db, $items, 57);
    check(json_decode($saved['Data'],true) === $patch['Data'], 'save and reopen Eidolon');
    $bad = ['Data'=>['eidolon'=>['bot_id'=>0]]];
    $invalid = ai_schema_validate_db_record('items','update',$bad,encode_json_cols($bad,['Data']),0,$db,[],[],57);
    check(in_array('invalid_eidolon',array_column($invalid['errors'],'code'),true),'AI validates partial updates');
    try {
        crud_update($db, $items, 57, ['Data'=>'{"eidolon":{"bot_id":2147483647}}']);
        throw new LogicException('missing bot accepted');
    } catch (RuntimeException $error) {
        check(str_contains($error->getMessage(), '2147483647'), 'missing bot diagnostic');
    }
} finally {
    $db->rollback();
}
$recipe = ['ItemID'=>3,'ItemValue'=>4,'Price'=>20,'RequiredItems'=>'[1/2],[1/3]'];
$proposed = ['items'=>[1=>['InitialPrice'=>10],3=>['InitialPrice'=>25]]];
$cost = tuning_content($db,$values,'crafts',$recipe,true,$proposed)['metrics'];
check($cost['base_cost_per_unit'] === 17.5 && $cost['price_gap_per_unit'] === 7.5, 'merged costs per unit');
$proposed['items'][1]['InitialPrice'] = 0;
$cost = tuning_content($db,$values,'crafts',$recipe,true,$proposed)['metrics'];
check($cost['base_cost_per_unit'] === null && $cost['missing_price_ids'] === [1], 'no free inputs');
$recipe['RequiredItems'] = '[1/2]oops';
check(tuning_content($db,$values,'crafts',$recipe)['metrics']['base_cost_per_unit'] === null, 'reject partial recipes');
foreach ($rows as $row) tuning_validate($row,$row['Value']);
check(count(array_filter($rows,fn($r)=>$r['resource']==='economy'))===20,'20 + 33');
$oldHash = hash('sha256', implode('',array_column($rows,'RowHash')));
check($oldHash !== tuning_settings_hash($rows),'old combat model snapshot cannot be reused');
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
check(count($cells)===12 && abs($cells[6]['ttk']-12)<1e-6 && abs($cells[6]['ttd']-37.5)<1e-6,'reference');
check(abs($cells[2]['ttk']-14.4)<.1 && abs($cells[10]['ttk']-10.05)<.1,'equipment');
check(abs(tuning_simulate($values,$request+['scale'=>150])[6]['ttk']-18)<1e-6,'scale');
$bossCells = tuning_simulate($values,$request+['profile'=>'boss','party'=>4]);
foreach ($bossCells as $cell) {
    check($cell['ttk'] >= 60 - 1e-6 && abs($cell['ttd'] - 30 / .9) < 1e-6, 'boss targets for every build');
}
$lighter = tuning_simulate($values, $request + ['mob_power'=>25])[6];
$heavier = tuning_simulate($values, $request + ['mob_power'=>400])[6];
check($lighter['hp'] < $cells[6]['hp'] && $cells[6]['hp'] < $heavier['hp'], 'power scales adaptive HP');
check($lighter['dps'] < $cells[6]['dps'] && $cells[6]['dps'] < $heavier['dps'], 'power scales adaptive damage');
$mapCells = tuning_simulate($values,['context'=>'map','level'=>60,'mob_power'=>800,'party'=>4]);
foreach ($mapCells as $cell) {
    check($cell['hp'] === $mapCells[0]['hp'] && $cell['dps'] === $mapCells[0]['dps'], 'map power ignores build and gear');
}
check($mapCells[0]['ttk'] > $mapCells[11]['ttk'], 'map TTK still comes from the test player');
$mapBoss = tuning_simulate($values, ['context'=>'map','level'=>60,'mob_level'=>100,'profile'=>'boss','mob_power'=>25000,'scale'=>300]);
foreach ($mapBoss as $cell) {
    check($cell['hp'] === 25000. && $cell['dps'] === $mapBoss[0]['dps'], 'map boss uses authored HP and fixed damage');
}
check(abs(tuning_simulate($values,$request+['party'=>3])[6]['hp']/$cells[6]['hp']-2.6)<.1,'party');
check(abs(tuning_simulate(array_replace($values,['ctx.ttk'=>$ttk]),$request)[6]['ttk']-13.5)<1e-6,'matrix');
$mapComparison = tuning_encounter($values, ['level'=>30,'context'=>'map','party'=>4,
    'before'=>['mob_power'=>800,'boss'=>true], 'after'=>['mob_power'=>640]]);
check($mapComparison['scaling'] === 'fixed_hp_from_power' && count($mapComparison['cohorts']) === 1, 'fixed comparison');
check($mapComparison['cohorts'][0]['metrics']['hp']['change_pct'] === [-20., -20.], 'map boss compares exact authored HP');
$adaptiveArgs = ['level'=>30,'context'=>'dungeon','party'=>4,'before'=>['mob_power'=>100],'after'=>['mob_power'=>75]];
$adaptive = ai_chat_execute_tool('tuning_encounter', $adaptiveArgs, ['db'=>$db,'role'=>EDITOR_ROLE_ADMIN]);
check($adaptive['ok'] && $adaptive['result']['scaling'] === 'adaptive_after_player_scaling', 'internal tool uses adaptive model');
check(array_column($adaptive['result']['cohorts'], 'party') === [1,4], 'solo and party cohorts');
foreach ($adaptive['result']['cohorts'] as $cohort) {
    check($cohort['builds'] === 12 && $cohort['metrics']['hp']['change_pct'][1] < 0 && $cohort['metrics']['ttd']['change_pct'][0] > 0, 'paired model comparison');
}
$forbidden = ai_chat_execute_tool('tuning_encounter', $adaptiveArgs, ['db'=>$db,'role'=>EDITOR_ROLE_GUEST,'guest_pages'=>[]]);
check(!$forbidden['ok'], 'cannot read tuning settings without permissions');
check($adaptive['result']['settings_hash'] === tuning_settings_hash($rows), 'tool returns the settings snapshot');
$staleComparison = ai_chat_execute_tool('tuning_encounter', $adaptiveArgs + ['settings_hash'=>str_repeat('0',64)],
    ['db'=>$db,'role'=>EDITOR_ROLE_ADMIN]);
check(!$staleComparison['ok'] && $staleComparison['code'] === 'balance_snapshot_changed', 'changed model baseline is rejected');
rejected(fn()=>tuning_encounter($values, array_replace($adaptiveArgs, ['after'=>['level'=>60]])), 'допустимы');
$mixed = ['context'=>'scenario','level'=>60,'before'=>['mob_power'=>100,'active_mobs'=>1],
    'after'=>['active_mobs'=>4],'roster'=>[['level'=>10,'hp'=>100,'dps'=>100],['level'=>60,'hp'=>9000,'dps'=>400]]];
$wave = tuning_encounter($values,$mixed);
$group = $wave['roster_check'];
check($group['party'] === 2 && $group['after']['most_exposed']['player_index'] === 0, 'most exposed participant');
check($group['after']['hp_per_mob'] === $group['before']['hp_per_mob']
    && $group['after']['pack_ttk_seconds'] === 4 * $group['before']['pack_ttk_seconds'], 'actual wave size independent of per-mob budget');
check($group['after']['most_exposed']['first_burst_after_budget'] === 3, 'shared burst budget across attackers');
check($group['after']['most_exposed']['hp_lost_in_10s'] === 30, 'synchronized wave shares the ten-second budget');
check(tuning_damage_window(100, 400, true)['hp_lost_in_10s'] === 31, 'boss burst followed by nine refills');
check(tuning_damage_window(10, 500, false)['hp_lost_in_10s'] === 3, 'fractional budget cannot pay a hit each second');
check(tuning_damage_window(1000, 2, false)['hp_lost_in_10s'] === 20, 'light hits stay below the cap');
check($wave['cohorts'][1]['metrics']['ttd']['change_pct'] === [-75.,-75.], 'four simultaneous attacks');
$roster = tuning_roster($values,$mixed['roster']);
check($roster['readiness'] === (1.+sqrt(400*9000)/600)/2, 'per-player readiness before averaging');
$bossCheck = tuning_encounter($values,array_replace($mixed,['before'=>['mob_power'=>100,'boss'=>true],'after'=>['mob_power'=>400]]));
check($bossCheck['roster_check']['before']['pack_ttk_seconds'] === 72.0
    && $bossCheck['roster_check']['after']['most_exposed']['base_hit'] === 4, 'boss target health and rounding');
$fixed = tuning_encounter($values,array_replace($mixed,['context'=>'map','before'=>['mob_power'=>500000000],'after'=>[]]));
check($fixed['roster_check']['before']['pack_ttk_seconds'] === 1000000.0, 'fixed map HP and combined party DPS');
$participant = ['level'=>60,'hp'=>1000,'dps'=>100];
$roles = tuning_encounter($values, ['context'=>'map','level'=>60,'before'=>['mob_power'=>500000000],
    'roster'=>[['class'=>'tank']+$participant,['class'=>'healer']+$participant]]);
check($roles['roster_check']['before']['most_exposed']['player_index'] === 1,
    'tank mitigation changes which member loses the largest health fraction');
$clipped = tuning_encounter($values,['context'=>'dungeon','level'=>10000,'before'=>['mob_power'=>2000000],'after'=>['mob_power'=>4000000]]);
check(in_array('power_change_has_no_effect',$clipped['warnings']) && in_array('reference_level_above_curve',$clipped['warnings']), 'clamped input and plateau');
rejected(fn()=>tuning_encounter($values,$mixed+['party'=>4]),'party');
rejected(fn()=>tuning_encounter($values,array_replace($mixed,['roster'=>[]])),'roster');
rejected(fn()=>tuning_encounter($values,array_replace($mixed,['roster'=>[['level'=>1,'hp'=>1,'dps'=>INF]]])),'dps');
rejected(fn()=>tuning_encounter($values,array_replace($mixed,['before'=>['mob_power'=>100,'active_mobs'=>0]])),'active_mobs');
rejected(fn()=>tuning_encounter($values,array_replace($mixed,['context'=>'quest','after'=>['boss'=>true]])),'quest');
foreach (['map','quest','scenario','dungeon'] as $context) {
    foreach ([1, 17, 100, 10000] as $level) {
        foreach ([1, 4, 64] as $size) {
            foreach ($context === 'quest' ? [false] : [false,true] as $boss) {
                $probe = tuning_encounter($values, [
                    'context'=>$context,'level'=>$level,
                    'roster'=>array_fill(0,$size,['level'=>$level,'hp'=>2147483647,'dps'=>1e12]),
                    'before'=>['mob_power'=>1,'boss'=>$boss],
                    'after'=>['mob_power'=>2147483647],
                ]);
                json_encode($probe, JSON_THROW_ON_ERROR);
                $check = $probe['roster_check'];
                check($check['after']['hp_per_mob'] === ($context === 'map' ? 2147483647 : 100000000), 'fixed vs adaptive HP ceiling');
                foreach ($probe['cohorts'] as $sample) {
                    check($sample['metrics']['ttk']['change_pct'][0] >= 0
                        && $sample['metrics']['ttd']['change_pct'][1] <= 0, 'power monotonicity');
                }
            }
        }
    }
}

$fixedWorld = tuning_content($db,$values,'bots_mobs',['Level'=>5,'Power'=>100,'WorldID'=>1]);
$dungeonWorld = tuning_content($db,$values,'bots_mobs',['Level'=>5,'Power'=>100,'WorldID'=>2]);
check($fixedWorld['metrics']['context'] === 'map' && $dungeonWorld['metrics']['context'] === 'dungeon', 'infer scaling from stored world type');
$diagnostics = ai_scenario_design_hints(['steps'=>[['id'=>'test','components'=>[
    ['type'=>'spawn_mobs','tag'=>'guards','mobs'=>[['bot_id'=>1,'power'=>'100 + 5 * players']]],
]]]]);
check(in_array('mob_power_party_stacking', array_column($diagnostics,'code'), true), 'report duplicate mob scaling');
$item = tuning_content($db,$values,'items',['AT1'=>1,'ATValue1'=>80,'InitialPrice'=>120]);
check($item['metrics']['ecu']===400.0 && count($item['issues'])===1,'item gate');
check(str_contains($item['issues'][0],'Цена 120 при ECU 400'),'item message format');
$armor = ['ID'=>451,'Type'=>'Equip armor (healer)'];
$heroic = [451=>[['GroupName'=>'|Armor|Healer:11 - Heroic']]];
$band = tuning_price_metrics($values, 1000000, 850, $armor, $heroic);
check($band['expected'] === 1000450. && !$band['outside'], 'Heroic armor valuation');
check(tuning_price_metrics($values, $band['low'], 850, $armor, $heroic)['outside'] === false, 'inclusive lower edge');
check(tuning_price_metrics($values, $band['high']+1, 850, $armor, $heroic)['outside'], 'reject high price');
check(tuning_price_metrics($values, 1000, 53, ['ID'=>349,'Type'=>'Equip helmet (tank)'],
    [349=>[['GroupName'=>'|Armor|Tank:1 - Basic']]])['expected'] === 1325., 'helmet uses its own factor');
check(tuning_price_metrics($values, 2000, 33, ['ID'=>28,'Type'=>'Equip armor (tank)'],
    [28=>[['GroupName'=>'|Armor|Tank:1 - Basic']]])['expected'] === 2013., 'basic armor');
check(tuning_price_metrics($values, 100, 100, ['ID'=>451,'Type'=>'Equip gun'], $heroic)['factor'] === 1, 'no extrapolation to weapons');
check(tuning_price_metrics($values, 100, 100, $armor, [])['tier'] === null, 'no recipe fallback');
$chain = [10=>[['GroupName'=>'Armor:Tank','RequiredItems'=>'[1/5]']],
          11=>[['GroupName'=>'Armor:Tank','RequiredItems'=>'[10/1]']]];
check(tuning_craft_tier($chain,11,'armor') === 2, 'legacy chain depth');
$chain[10][0]['RequiredItems'] = '[11/1]';
check(tuning_craft_tier($chain,11,'armor') === null, 'cycle has no reliable tier');
$chain[11][] = ['GroupName'=>'|Armor|Tank:3 - Advanced'];
check(tuning_craft_tier($chain,11,'armor') === null, 'conflicting recipes');
$duplicate = tuning_item_value(['AT1'=>1,'ATValue1'=>3,'AT2'=>1,'ATValue2'=>5], [1=>5]);
check($duplicate['ecu'] === 15. && count($duplicate['issues']) === 1, 'do not count duplicate attributes twice');
check(tuning_item_value(['AT1'=>777,'ATValue1'=>5], [1=>5])['issues'] !== [], 'unknown attribute');
rejected(fn()=>tuning_item_value(['AT1'=>1,'ATValue1'=>-2],[1=>5]),'ATValue1');
$prices = array_column(tuning_prices($db,$values), null, 'id');
$draftArmor = ai_tuning_content($db,$rows,['type'=>'item','id'=>28,'draft'=>['ATValue1'=>33]],EDITOR_ROLE_ADMIN);
check($prices[28]['expected'] === $draftArmor['before']['metrics']['expected'], 'grid and AI baseline agree');
check($draftArmor['metrics']['factor'] === 61 && !$draftArmor['issues'], 'attribute-only AI draft retains tier');
$armorOps = cr_normalize_ops([['type'=>'update','resource'=>'items','id'=>28,'data'=>['ATValue1'=>33]]],40);
$previewArmor = cr_analyze($db,$armorOps);
check(!$previewArmor['errors'] && !$previewArmor['summary']['danger'], 'same price gate for change request');
check(tuning_damage_window(1000, 40, false, 20)['hp_lost_in_10s'] === 270, 'tank applies mitigation after shared cap');
check(tuning_damage_window(1000, 30, false, 6)['hp_lost_in_10s'] === 300, 'tank rounds each hit separately');
rejected(fn()=>tuning_roster($values,[['level'=>10,'hp'=>100,'dps'=>20,'class'=>'invalid']]),'class');
$recipeId = (int)$db->query('SELECT ID FROM tw_crafts_list WHERE ItemID=28 LIMIT 1')->fetch_row()[0];
$combined = [...$armorOps, ['type'=>'update','resource'=>'crafts','id'=>$recipeId,
    'data'=>['GroupName'=>'|Armor|Tank:11 - Heroic']]];
foreach ([$combined, array_reverse($combined)] as $batchOps) {
    $context = tuning_price_context($db,$batchOps);
    check(tuning_craft_tier($context['recipes'],28,'armor') === 11, 'proposed craft tier independent of order');
    $pricedCraft = tuning_content($db,$values,'crafts',['Price'=>60,'RequiredItems'=>'[28/2]'],true,$context);
    check($pricedCraft['metrics']['ecu'] === 66., 'ingredient price uses proposed attributes');
}
$slot = ['it_drop_0'=>28, 'it_drop_count'=>'|1|', 'it_drop_chance'=>'|100|'];
check(tuning_drop_share($db,$slot,100,null,[28=>['InitialPrice'=>100]]) === 50., 'use proposed drop price');
check(tuning_drop_share($db,$slot,100,null,[28=>null]) === 0., 'deleted loot has no value');
$quest = tuning_content($db,$values,'quests',['Money'=>10000,'EstimatedMinutes'=>10,'RecommendedLevel'=>17]);
check($quest['metrics']['target']==1700 && count($quest['issues'])===1,'quest gate');
$mob = tuning_content($db,$values,'bots_mobs',['Level'=>17,'it_drop_0'=>1,'it_drop_chance'=>'|100|','it_drop_count'=>'|100000|']);
check($mob['metrics']['level']===17 && $mob['metrics']['drop_share']>35 && $mob['warnings'], 'drop value is advisory');
$dropOnly = tuning_content($db,$values,'bots_mobs',['Level'=>17,'Power'=>100,'it_drop_0'=>1,
    'it_drop_chance'=>'|100|0|0|0|0|','it_drop_count'=>'|100|0|0|0|0|'],false);
check(!$dropOnly['issues'] && $dropOnly['warnings'], 'loot-only edits ignore unrelated combat ratio');
check($dropOnly['metrics']['loot_gold_per_kill'] === 9., 'loot share uses runtime base gold with targets disabled');
$dropPace = tuning_drop_pacing(['it_drop_0'=>1,'it_drop_1'=>1,'it_drop_2'=>2,
    'it_drop_chance'=>'|1|10|0|0|0|','it_drop_count'=>'|1|2|1|0|0|']);
check(abs($dropPace['items'][0]['chance_per_kill_pct']-10.9)<1e-8, 'repeat item rolls combine independently');
check(abs($dropPace['items'][0]['items_per_kill']-.21)<1e-8 && $dropPace['items'][0]['p90_kills'] === 20., 'quantity and repeat slots');
check($dropPace['items'][1]['p90_kills'] === null, 'disabled loot has no finite wait');
$lootArgs = ['draft'=>['Level'=>17,'Power'=>100,'it_drop_0'=>1,
    'it_drop_chance'=>'|1|0|0|0|0|','it_drop_count'=>'|1|0|0|0|0|'],'target_kills'=>20];
$loot = ai_chat_execute_tool('tuning_loot', $lootArgs, ['db'=>$db,'role'=>EDITOR_ROLE_ADMIN]);
check($loot['ok'] && $loot['result']['after']['metrics']['loot']['items'][0]['p90_kills'] === 230., 'AI sees long tail at 1 percent');
check(abs($loot['result']['goal']['required_single_slot_chance_pct'] - 10.8749) < .001, 'derive chance from a kill target');
check($loot['result']['settings_hash'] === $adaptive['result']['settings_hash'], 'loot and combat use the same snapshot');
$invalidLoot = ai_chat_execute_tool('tuning_loot', ['draft'=>['it_drop_chance'=>'|501|0|0|0|0|']],
    ['db'=>$db,'role'=>EDITOR_ROLE_ADMIN]);
check(!$invalidLoot['ok'] && $invalidLoot['code'] === 'invalid_data', 'draft chance is validated before modeling');
check(ai_validate_pipe_vector('|1|0.05|100|0|0|',true) === null && ai_validate_pipe_vector('|101|0|0|0|0|',true) !== null, 'percent units and valid range');
$mobId = (int)$db->query('SELECT ID FROM tw_bots_mobs ORDER BY ID LIMIT 1')->fetch_row()[0];
$dropOps = cr_normalize_ops([['type'=>'update','resource'=>'bots_mobs','id'=>$mobId,
    'data'=>['it_drop_0'=>1,'it_drop_count'=>' |100|0|0|0|0| ','it_drop_chance'=>' |100|0|0|0|0| ']]],40);
check($dropOps[0]['data']['it_drop_chance'] === '|100|0|0|0|0|', 'strip padding before persisting the server pipe format');
$dropAnalysis = cr_analyze($db,$dropOps);
check(!$dropAnalysis['errors'] && $dropAnalysis['summary']['warning'] > 0, 'advisory loot warning does not block the change request');
$id = $db->query('SELECT ID FROM tw_items_list WHERE AT1=1 AND ATValue1>0 LIMIT 1')->fetch_row()[0];
$craft = tuning_content($db,$values,'crafts',['Price'=>0,'RequiredItems'=>"[$id/2]"]);
check($craft['metrics']['ecu']>0 && count($craft['issues'])===1,'craft gate');
$report = tuning_fingerprint($db,$rows,true);
$drops = tuning_drop_report($db,$values);
check(count($drops)===(int)$db->query('SELECT COUNT(*) FROM tw_bots_mobs')->fetch_row()[0],'drop grid');
$batch = tuning_content($db,$values,'crafts',['Price'=>90,'ItemValue'=>3,'RequiredItems'=>"[$id/2]"]);
check($batch['metrics']['fee_per_unit'] == 30 && $batch['metrics']['ingredient_ecu_per_unit'] == $craft['metrics']['ecu']/3, 'batch craft costs');
$admin = ['db'=>$db,'role'=>EDITOR_ROLE_ADMIN];
$preview = ai_chat_execute_tool('tuning_content',['type'=>'item','id'=>$id,'draft'=>['InitialPrice'=>777]],$admin);
check($preview['ok'] && isset($preview['result']['before']['metrics']) && $preview['result']['metrics']['price'] == 777, 'compare live item and draft');
$questPreview = ai_chat_execute_tool('tuning_content',['type'=>'quest','draft'=>['Money'=>283,'EstimatedMinutes'=>10,'RecommendedLevel'=>17]],$admin);
check($questPreview['ok'] && $questPreview['result']['metrics']['money_min'] == 185
    && $questPreview['result']['metrics']['money_max'] == 382 && !$questPreview['result']['issues'], 'integer quest payout band');
$denied = ai_chat_execute_tool('tuning_content',['type'=>'item','id'=>$id],['db'=>$db,'role'=>EDITOR_ROLE_GUEST,'guest_pages'=>[]]);
check(!$denied['ok'], 'content ACL');
$goal = $loot['result']['after']['metrics']['loot']['items'][0];
check(!$goal['meets_goal'] && abs($goal['probability_by_goal_pct']-100*(1-.99**20))<1e-8,'actual acquisition by target');
$targetSettings = array_replace($values,['mobs.mode'=>'targets']);
$targetDrops = tuning_drop_report($db,$targetSettings);
foreach (array_slice($targetDrops,0,10) as $entry) {
    $record = crud_fetch_row($db,editor_resources()['bots_mobs'],$entry['id']);
    $single = tuning_content($db,$targetSettings,'bots_mobs',$record);
    check($entry['gold_per_kill'] === $single['metrics']['loot_gold_per_kill'] && $entry['share'] === $single['metrics']['drop_share'], 'report matches single record');
}
$zeroGear = $rows;
$zeroGear['ctx.gear_e']['Value'] = json_encode(array_replace($values['ctx.gear_e'],['dungeon'=>0]));
json_encode(tuning_solve($zeroGear,$report,$request),JSON_THROW_ON_ERROR);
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
    check($sim['after'] === $candidate['after'], 'cached ranking verified against full simulation');
    check($sim['before']['score'] > $sim['after']['score'] && !$sim['after']['violations'],'score');
}
$global = tuning_solve($rows,$report,[]);
check(count($global['candidates']) > 0, 'global solver has candidates');
foreach ($global['candidates'] as $candidate) {
    $replay = tuning_solve($rows,$report,['mode'=>'simulate','changes'=>$candidate['changes']]);
    check($replay['after'] === $candidate['after'] && !$replay['after']['regressions'], 'global ranking verifies all contexts');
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
// A point solve must report violations caused in an unselected context.
$tight = $rows;
$tight['targets.tolerance']['Value'] = '5';
$ttk = $values['ctx.ttk'];
++$ttk['scenario'];
$spill = tuning_solve($tight, ['stale'=>false], [
    'mode'=>'simulate', 'level'=>60, 'context'=>'dungeon', 'changes'=>['ctx.ttk'=>$ttk],
]);
check($spill['after']['outside_slice']['regressions'] > 0, 'detect off-slice time regressions');
check($spill['before']['outside_slice']['regressions'] === 0, 'baseline has no off-slice regressions');
$mapTtk = $values['ctx.ttk'];
++$mapTtk['map'];
$fixed = tuning_solve($tight, ['stale'=>false], [
    'mode'=>'simulate', 'level'=>60, 'context'=>'map', 'changes'=>['ctx.ttk'=>$mapTtk],
]);
check($fixed['before']['score'] === $fixed['after']['score'], 'map TTK is a target, not a way to change fixed HP');
$exact = ai_chat_execute_tool('tuning_solve', ['mode'=>'simulate','level'=>17,'context'=>'map',
    'changes'=>['rewards.gold_k'=>55],'settings_hash'=>$adaptive['result']['settings_hash']], ['db'=>$db,'role'=>EDITOR_ROLE_ADMIN]);
check($exact['ok'] && $exact['result']['slice']['level'] === 17, 'solver accepts a level outside the sampled grid');
check(count($exact['result']['after']['worst']) === 5 && array_unique(array_column($exact['result']['after']['worst'],'level')) === [17],
    'exact level comparison uses only requested cohorts');
$mapFit = tuning_solve($tight,['stale'=>false],['level'=>60,'context'=>'map']);
check($mapFit['before']['violations'] > 0 && $mapFit['candidates'], 'baseline deviations do not stop safe map improvements');
foreach ($mapFit['candidates'] as $candidate) {
    check($candidate['after']['regressions'] === 0 && $candidate['after']['violations'] > 0, 'keep remaining problems visible');
}
rejected(fn()=>tuning_solve($rows,$report,['mode'=>'unknown']),'режим');
// Small integer settings move by at least one storage unit (adds 1 -> 2 at 15%),
// otherwise a percentage limit would freeze them forever.
$addsProbe = $values['ctx.adds'];
$addsProbe['map'] = 1;
$addsRow = $rows['ctx.adds'];
$addsRow['Value'] = json_encode($addsProbe);
tuning_validate($addsRow, json_encode(array_replace($addsProbe, ['map' => 2])));
rejected(fn() => tuning_validate($addsRow, json_encode(array_replace($addsProbe, ['map' => 3]))), 'ctx.adds.map');
// Malformed curve points are validation errors, not TypeErrors; float X (1.0) matches int X.
$badCurve = json_decode($rows['targets.player_power_curve']['Value'], true);
$badCurve[0] = 5;
rejected(fn() => tuning_validate($rows['targets.player_power_curve'], json_encode($badCurve)), 'targets.player_power_curve');
$floatCurve = json_decode($rows['targets.player_power_curve']['Value'], true);
$floatCurve[0][0] = (float)$floatCurve[0][0];
tuning_validate($rows['targets.player_power_curve'], json_encode($floatCurve));
// Bool rows accept JSON true/false from AI clients, but not arbitrary numbers.
$boolRow = ['Name' => 'verify.enabled', 'Type' => 'bool', 'Value' => '1', 'Min' => 0, 'Max' => 1, 'EnumValues' => null];
tuning_validate($boolRow, 'true');
tuning_validate($boolRow, 'false');
rejected(fn() => tuning_validate($boolRow, '2'), 'verify.enabled');
// Simulate accepts integral floats sent by AI runtimes.
check(abs(tuning_simulate($values, $request + ['scale' => 150.0])[6]['ttk'] - 18) < 1e-6, 'float scale');
// Quest drafts without Money are flagged with a zero hourly rate instead of a warning.
$questNoMoney = tuning_content($db, $values, 'quests', ['EstimatedMinutes' => 10, 'RecommendedLevel' => 17]);
check($questNoMoney['metrics']['hour'] == 0.0 && count($questNoMoney['issues']) === 1, 'quest without money');
check(str_contains($questNoMoney['issues'][0], 'Доход 0 в час при цели'), 'quest message format');
// Solver rejects an unparseable level clearly, and AI keys include the point levers
// while tolerance (the goalpost) stays closed.
rejected(fn() => tuning_solve($rows, $report, ['level' => 'abc']), 'level');
check(tuning_ai_key('ctx.party_q') && tuning_ai_key('ctx.reward_mult') && !tuning_ai_key('targets.tolerance'), 'ai point keys');

// Simulate returns the worst slice cells for iteration, sorted by |deviation|.
$simWorst = tuning_solve($rows, $report, $request + ['mode' => 'simulate', 'changes' => ['rewards.gold_k' => $values['rewards.gold_k']]]);
$worstAfter = $simWorst['after']['worst'];
check(is_array($worstAfter) && count($worstAfter) >= 1 && count($worstAfter) <= 5, 'simulate worst cells');
$previousDeviation = INF;
$worstSorted = true;
foreach ($worstAfter as $worstCell) {
    $magnitude = abs($worstCell['deviation']);
    if ($magnitude > $previousDeviation + 1e-12) $worstSorted = false;
    $previousDeviation = $magnitude;
}
check($worstSorted && isset($worstAfter[0]['context'], $worstAfter[0]['outside']), 'worst sorted');

check(tuning_rows($db)===$rows,'no game data writes');
echo "Tuning integration OK\n";

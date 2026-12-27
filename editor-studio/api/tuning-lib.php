<?php
declare(strict_types=1);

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
        if (!in_array($value, json_decode($row['EnumValues'], true), true)) $bad($name);
        return;
    }
    if ($structure && $name === 'mobs.profiles' && is_array($value)) {
        foreach (array_diff_key($value,$old) as $profile=>$pair) {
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
        if (!is_int($after) && (!is_float($after) || $row['Name'] !== 'targets.gold_band')) $bad($path);
        if (!is_finite($after) || $after < $row['Min'] || $after > $row['Max']) $bad($path);
        if ($row['Type'] !== 'bool' && abs($after - $before) > abs($before) * $limit / 100 + 1e-10) $bad($path);
    };
    if ($row['Type'] === 'curve') {
        if (!is_array($value) || count($value) !== count($old)) $bad($name);
        foreach ($old as $i => [$x,$y]) {
            if (($value[$i][0] ?? null) !== $x || count($value[$i]) !== 2) $bad("$name.$i");
            $walk($y, $value[$i][1] ?? null, "$name.$i");
        }
    } else {
        $walk($old, $value, $name);
    }
    if ($name === 'targets.gold_band' && $value['min'] > $value['max']) $bad("$name.min");
}

final class TuningUnavailable extends RuntimeException
{
    public function __construct()
    {
        parent::__construct('Модель баланса недоступна. Повторите попытку позже.');
    }
}

function tuning_http(string $path, ?string $input = null): array
{
    $url = rtrim(getenv('MRPG_BALANCE_URL') ?: 'http://host.docker.internal:8787/simulate', '/');
    if (!preg_match('~^https?://[^/?#@\s]+(?:/simulate)?$~iD', $url)) throw new TuningUnavailable();
    $url = preg_replace('~/simulate$~', '', $url) . $path;
    $options = [
        'method'=>$input === null ? 'GET' : 'POST',
        'header'=>"Accept: application/json\r\nConnection: close\r\n",
        'timeout'=>$input === null ? 1 : 3,
        'follow_location'=>0, 'ignore_errors'=>true,
    ];
    if ($input !== null) {
        $options['header'] .= "Content-Type: application/json\r\n";
        $options['content'] = $input;
    }
    $limit = $input === null ? 1024 : 2097152;
    $context = stream_context_create(['http'=>$options]);
    $body = @file_get_contents($url, false, $context, 0, $limit + 1);
    $status = (int)(explode(' ', $http_response_header[0] ?? '')[1] ?? 0);
    if (in_array($status,[400,413,422],true)) throw new InvalidArgumentException('Проверьте параметры расчёта баланса.');
    if ($status !== 200 || $body === false || strlen($body)>$limit) throw new TuningUnavailable();
    try {
        $data = json_decode($body, true, 16, JSON_THROW_ON_ERROR);
    } catch (JsonException) {
        throw new TuningUnavailable();
    }
    if (!is_array($data)) throw new TuningUnavailable();
    return $data;
}

function tuning_health(): bool
{
    try {
        return (tuning_http('/health')['ok'] ?? false) === true;
    } catch (TuningUnavailable|InvalidArgumentException $e) {
        return false;
    }
}

function tuning_simulate(array $settings, array $request = []): array
{
    $input = json_encode(['settings'=>$settings, 'request'=>(object)$request], JSON_THROW_ON_ERROR);
    if (strlen($input) > 131072) throw new InvalidArgumentException('Слишком большой запрос');
    $cells = tuning_http('/simulate', $input);
    $expected = (isset($request['level']) ? 1 : 9) * (isset($request['context']) ? 1 : 4) * 12;
    if (!array_is_list($cells) || count($cells) !== $expected) throw new TuningUnavailable();
    foreach ($cells as $cell) {
        if (!isset($cell['context'],$cell['level'],$cell['gear'],$cell['build'],$cell['hp'],$cell['dps'],
            $cell['ttk'],$cell['ttd'],$cell['threat'],$cell['gold'],$cell['gold_per_hour'],$cell['target'],
            $cell['deviation'],$cell['manual_override'],$cell['outside'])) throw new TuningUnavailable();
    }
    return $cells;
}

function tuning_fingerprint(mysqli $db, array $rows, bool $refresh = false): array
{
    $hash = hash('sha256', implode('',array_column($rows,'RowHash')));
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

function tuning_item_ecu(mysqli $db, array $row): float
{
    static $weights;
    $weights ??= array_column($db->query('SELECT ID, Price FROM tw_attributes')->fetch_all(MYSQLI_ASSOC), 'Price', 'ID');
    $ecu = 0.;
    foreach ([1,2] as $i) $ecu += ($weights[$row["AT$i"] ?? 0] ?? 0) * (float)($row["ATValue$i"] ?? 0);
    return $ecu;
}

function tuning_prices(mysqli $db, array $settings): array
{
    $items = $db->query('SELECT ID, AT1, AT2, ATValue1, ATValue2, InitialPrice FROM tw_items_list ORDER BY ID');
    $prices = [];
    while ($item = $items->fetch_assoc()) {
        $ecu = tuning_item_ecu($db,$item);
        if ($ecu <= 0) continue;
        $ratio = (float)$item['InitialPrice'] * 100 / $ecu;
        $prices[] = ['id'=>(int)$item['ID'],'price'=>(float)$item['InitialPrice'],'ecu'=>$ecu,'ratio'=>$ratio,
            'outside'=>$ratio < $settings['targets.price_min'] || $ratio > $settings['targets.price_max']];
    }
    usort($prices, fn($a,$b)=>$a['ecu'] <=> $b['ecu']);
    return $prices;
}

function tuning_drop_share(mysqli $db, array $row, float $gold, ?array $prices = null): float
{
    $counts = explode('|',trim((string)($row['it_drop_count'] ?? ''),'|'));
    $chances = explode('|',trim((string)($row['it_drop_chance'] ?? ''),'|'));
    $expected = 0.;
    $stmt = $prices === null ? $db->prepare('SELECT InitialPrice FROM tw_items_list WHERE ID=?') : null;
    for ($i=0; $i<5; ++$i) {
        $id = (int)($row["it_drop_$i"] ?? 0);
        if ($id <= 0) continue;
        if ($stmt) {
            $stmt->bind_param('i',$id);
            $stmt->execute();
            $price = (float)($stmt->get_result()->fetch_assoc()['InitialPrice'] ?? 0);
        } else {
            $price = (float)($prices[$id] ?? 0);
        }
        $expected += $price * (float)($counts[$i] ?? 0) * (float)($chances[$i] ?? 0) / 100;
    }
    return 100 * $expected / max(1., $expected + $gold);
}

function tuning_content(mysqli $db, array $settings, string $resource, array $row): array
{
    $issues = [];
    $metrics = [];
    if ($resource === 'items' || $resource === 'crafts') {
        $ecu = 0;
        if ($resource === 'items') {
            $ecu = tuning_item_ecu($db, $row);
        } else {
            preg_match_all('~\[(\d+)/(\d+)\]~', (string)($row['RequiredItems'] ?? ''), $matches, PREG_SET_ORDER);
            if (count($matches) > 256) throw new InvalidArgumentException('Слишком много ингредиентов');
            foreach ($matches as [, $id, $amount]) {
                $item = crud_fetch_row($db, editor_resources()['items'], (int)$id);
                if ($item) $ecu += tuning_item_ecu($db, $item) * (int)$amount;
            }
        }
        $price = (float)($row[$resource === 'items' ? 'InitialPrice' : 'Price'] ?? 0);
        $low = ceil($ecu * $settings['targets.price_min'] / 100);
        $high = floor($ecu * $settings['targets.price_max'] / 100);
        $metrics = compact('price','ecu','low','high');
        if ($ecu > 0 && ($price < $low || $price > $high)) $issues[] = "Цена $price при ECU $ecu, допустимо {$low}–{$high}";
    } elseif ($resource === 'bots_mobs') {
        $scale = $row['Scale'] ?? 100;
        $profile = ($row['Profile'] ?? '') ?: (!empty($row['Boss']) ? 'boss' : 'trash');
        if (!isset($settings['mobs.profiles'][$profile]) || !filter_var($scale, FILTER_VALIDATE_INT) || $scale < 1 || $scale > 1000)
            throw new InvalidArgumentException('Profile или Scale вне диапазона');
        $level = max(1, (int)($row['Level'] ?? 1));
        $cells = tuning_simulate($settings, ['profile'=>$profile,'scale'=>(int)$scale,'context'=>$row['context'] ?? 'map',
            'level'=>$level,'tier'=>(int)($row['tier'] ?? 1),'party'=>(int)($row['party'] ?? 1)]);
        $metrics = $cells[6];
        $share = tuning_drop_share($db,$row,$metrics['gold']);
        $metrics['drop_share'] = $share;
        if ($share > $settings['targets.drop_share']) $issues[] = sprintf('Доля дропа %.1f%%, максимум %d%%', $share, $settings['targets.drop_share']);
        $ratio = $metrics['gold'] / $metrics['threat'];
        $band = $settings['targets.gold_band'];
        if ($ratio < $band['min'] || $ratio > $band['max']) $issues[] = sprintf('Золото / угроза %.3f, допустимо %.3f–%.3f', $ratio, $band['min'], $band['max']);
    } elseif ($resource === 'quests') {
        $minutes = (int)($row['minutes'] ?? $row['EstimatedMinutes'] ?? 0);
        $level = (int)($row['level'] ?? $row['RecommendedLevel'] ?? 0);
        if ($minutes <= 0 || $level <= 0) return ['metrics'=>[], 'issues'=>[], 'missing'=>'Для оценки нужны длительность и уровень задания'];
        $hour = (float)$row['Money'] * 60 / $minutes;
        $target = tuning_simulate($settings, ['level'=>$level])[0]['target'];
        $metrics = compact('hour','target');
        if (abs($hour / $target - 1) > $settings['targets.tolerance']/100) $issues[] = "Доход $hour в час при цели $target";
    } else throw new InvalidArgumentException('Неизвестный тип контента');
    return compact('metrics','issues');
}

function tuning_ai_key(string $name): bool
{
    return in_array($name,['ctx.ttk','ctx.ttd','ctx.adds','ctx.gear_e','rewards.gold_k','rewards.reward_exponent','mobs.profiles'],true);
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
    foreach ([['mobs.min_power','mobs.max_power'],['targets.price_min','targets.price_max']] as [$min,$max]) {
        if ($values[$min] > $values[$max]) throw new CrInputError("$min превышает $max");
    }
}

// Compare each drop table with the same neutral map encounter at its nearest sampled level.
function tuning_drop_report(mysqli $db, array $cells, array $settings): array
{
    $reference = [];
    foreach ($cells as $cell) {
        if ($cell['context']==='map' && $cell['gear']==1 && $cell['build']==1) $reference[$cell['level']] = $cell['gold'];
    }
    if (!$reference) return [];
    $prices = array_column($db->query('SELECT ID,InitialPrice FROM tw_items_list')->fetch_all(MYSQLI_ASSOC),'InitialPrice','ID');
    $mobs = $db->query('SELECT ID,Level,Scale,it_drop_count,it_drop_chance,it_drop_0,it_drop_1,it_drop_2,it_drop_3,it_drop_4 FROM tw_bots_mobs ORDER BY Level,ID');
    $rows = [];
    while ($mob = $mobs->fetch_assoc()) {
        $level = (int)$mob['Level'];
        $nearest = array_key_first($reference);
        foreach ($reference as $sample=>$gold) {
            if (abs($level-$sample) < abs($level-$nearest)) $nearest = $sample;
        }
        $share = tuning_drop_share($db,$mob,$reference[$nearest],$prices);
        $rows[] = ['id'=>(int)$mob['ID'],'level'=>$level,'reference_level'=>$nearest,'share'=>$share,
            'limit'=>$settings['targets.drop_share'],'outside'=>$share>$settings['targets.drop_share'],
            'manual_override'=>(int)$mob['Scale']!==100];
    }
    return $rows;
}

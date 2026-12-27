<?php
declare(strict_types=1);

require_once __DIR__.'/db-core.php';
require_once __DIR__.'/db-resources.php';
require_once __DIR__.'/balance-solve.php';

$role = bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN,EDITOR_ROLE_GUEST]);
$action = $_GET['action'] ?? 'status';
guard_write_actions($action, ['refresh','simulate','solve','content']);
$body = in_array($action, ['refresh','simulate','solve','content'], true) ? read_json_body() : [];
$resource = $action === 'content' ? (string)($body['resource'] ?? '') : 'balance';
if ($role !== EDITOR_ROLE_ADMIN && ($action === 'refresh' || !guest_can_read_resource($resource))) {
    respond(['ok'=>false,'error'=>'Недостаточно прав'],403);
}
editor_release_session_lock();
try {
    if ($action === 'content' && !is_array($body['row'] ?? null)) {
        throw new InvalidArgumentException('row должен быть объектом');
    }
    $db = db_connect();
    $rows = tuning_rows($db);
    $result = match ($action) {
        'status','report','refresh' => tuning_fingerprint($db,$rows,$action === 'refresh'),
        'solve' => tuning_solve($rows,tuning_fingerprint($db,$rows),$body),
        'simulate' => ['cells'=>tuning_simulate(tuning_values($rows),$body)],
        'content' => tuning_content($db,tuning_values($rows),$resource,$body['row'] ?? []),
        default => throw new InvalidArgumentException('Неизвестное действие'),
    };
    if (in_array($action, ['report','refresh'],true)) {
        $result['summary'] = tuning_summary($result);
        if ($role === EDITOR_ROLE_ADMIN || guest_can_read_resource('items')) {
            $result['prices'] = tuning_prices($db,tuning_values($rows));
            if (!$result['stale'] && ($role === EDITOR_ROLE_ADMIN || guest_can_read_resource('bots_mobs'))) {
                $result['drops'] = tuning_drop_report($db,$result['cells'],tuning_values($rows));
            }
        }
    }
    if ($action === 'status') unset($result['cells']);
    respond(['ok'=>true]+$result);
} catch (RuntimeException $e) {
    // CrInputError (when the class is loaded) carries user-facing 4xx messages;
    // other runtime failures keep the generic migration/database response below.
    $code = $e->httpCode ?? null;
    if (is_int($code) && $code >= 400 && $code < 500) respond(['ok'=>false,'error'=>$e->getMessage()],400);
    respond(['ok'=>false,'error'=>'Проверьте миграцию и подключение к базе данных'],500);
} catch (InvalidArgumentException $e) {
    respond(['ok'=>false,'error'=>$e->getMessage()],400);
} catch (Throwable $e) {
    respond(['ok'=>false,'error'=>'Проверьте миграцию и подключение к базе данных'],500);
}

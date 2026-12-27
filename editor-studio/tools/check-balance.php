<?php
declare(strict_types=1);

if (PHP_SAPI !== 'cli') {
    http_response_code(404);
    exit;
}
require_once __DIR__.'/../api/db-core.php';
require_once __DIR__.'/../api/tuning-lib.php';

if (!tuning_health()) {
    fwrite(STDERR, "Model unavailable. Check mrpg-balance.service and MRPG_BALANCE_URL.\n");
    exit(1);
}
try {
    $db = db_connect();
    $rows = tuning_rows($db);
    foreach (['SELECT Digest,Payload FROM tw_balance_fingerprint LIMIT 0',
              'SELECT Profile,Scale FROM tw_bots_mobs LIMIT 0',
              'SELECT EstimatedMinutes,RecommendedLevel FROM tw_quests_list LIMIT 0'] as $sql) {
        if (!$db->query($sql)) throw new RuntimeException();
    }
    $db->close();
} catch (Throwable $e) {
    fwrite(STDERR, "Check the Studio database, read permissions and sql/upgrade_tuning.sql.\n");
    exit(1);
}
try {
    $cells = tuning_simulate(tuning_values($rows), ['level'=>60, 'context'=>'dungeon']);
    printf("Balance OK, %d settings, %d simulated cells.\n", count($rows), count($cells));
} catch (Throwable $e) {
    fwrite(STDERR, "Health check passed but /simulate failed. Check model version and settings.\n");
    exit(1);
}

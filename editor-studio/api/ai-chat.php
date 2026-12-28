<?php
// Внутренний ИИ-чат редактора: отдельный endpoint подключения к провайдеру.
//
// Независим от внешнего AI API (api/ai.php, api/mcp.php): внешние клиенты
// сюда не ходят, а панель чата и страница настроек не зависят от внешнего
// контура. Логика провайдера/агента — в api/ai-chat-lib.php; здесь только
// авторизация сессии, защита POST и диспетчеризация действий:
//
//   GET  chat_status       — настроен ли провайдер и гость (без секретов)
//   GET  ai_chat_settings  — публичный снимок настроек (только администратор)
//   POST chat              — переписка с агентным циклом инструментов
//   POST ai_chat_settings_save / ai_chat_probe / ai_chat_bind_guest /
//        ai_chat_unbind_guest — настройки провайдера (только администратор)

declare(strict_types=1);

require_once __DIR__ . '/ai-chat-lib.php';

$action = (string)($_GET['action'] ?? '');
$method = strtoupper((string)($_SERVER['REQUEST_METHOD'] ?? 'GET'));
$writeActions = ['chat', 'ai_chat_settings_save', 'ai_chat_probe', 'ai_chat_bind_guest', 'ai_chat_unbind_guest'];
$readActions = ['chat_status', 'ai_chat_settings'];

if (!in_array($method, ['GET', 'POST'], true)
    || ($method === 'GET' && !in_array($action, $readActions, true))
    || ($method === 'POST' && !in_array($action, $writeActions, true))) {
    respond(['ok' => false, 'code' => 'method_not_allowed', 'error' => 'Метод запроса не поддерживается'], 405);
}

$ROLE = bootstrap_editor_api_roles([EDITOR_ROLE_ADMIN, EDITOR_ROLE_GUEST], true);
$IS_ADMIN = $ROLE === EDITOR_ROLE_ADMIN;
guard_write_actions($action, $writeActions);
// Длинные вызовы провайдера не должны держать лок сессии.
editor_release_session_lock();

/** Единый формат структурированной ошибки внутреннего чата. */
function ai_chat_fail(string $code, string $message, int $status = 400, ?string $field = null, array $extra = []): never
{
    $payload = array_merge([
        'ok' => false,
        'code' => $code,
        'error' => $message,
    ], $extra);
    if ($field !== null && !isset($payload['field'])) {
        $payload['field'] = $field;
    }
    respond($payload, $status);
}

function ai_chat_read_body(): array
{
    return editor_read_json_body(
        CR_MAX_BODY_BYTES,
        'payload_too_large',
        128,
        static fn(string $code, string $message, int $status): never => ai_chat_fail($code, $message, $status)
    );
}

try {
    if ($action === '') {
        ai_chat_fail('missing_action', 'Укажите параметр ?action=...', 400, 'action');
    }

    $account = $IS_ADMIN ? null : editor_guest_user();
    $effectiveLimits = ai_effective_limits($IS_ADMIN, $account);

    if ($action === 'chat_status') {
        $chatConfig = ai_chat_config();
        respond([
            'ok' => true,
            'configured' => $chatConfig['configured'],
            'model' => $chatConfig['configured'] ? $chatConfig['model'] : null,
            'source' => $chatConfig['source'],
            'guest_bound' => ai_chat_guest_identity() !== null,
        ]);
    }

    if ($action === 'ai_chat_settings') {
        if (!$IS_ADMIN) {
            ai_chat_fail('admin_required', 'Настройки ИИ-чата доступны только администратору.', 403);
        }
        respond(ai_chat_public_settings());
    }

    // ── POST ai_chat_* (только администратор) ───────────────────────────────
    // Настройки провайдера чата, проверка подключения («переизучение базы»)
    // и привязка сервисного гостя, от лица которого агент создаёт запросы.
    if (in_array($action, ['ai_chat_settings_save', 'ai_chat_probe', 'ai_chat_bind_guest', 'ai_chat_unbind_guest'], true)) {
        if (!$IS_ADMIN) {
            ai_chat_fail('admin_required', 'Настройки ИИ-чата доступны только администратору.', 403);
        }
        try {
            if ($action === 'ai_chat_settings_save') {
                respond(ai_chat_save_settings(ai_chat_read_body()));
            } elseif ($action === 'ai_chat_probe') {
                respond(ai_chat_probe());
            } elseif ($action === 'ai_chat_bind_guest') {
                respond(ai_chat_bind_guest());
            } else {
                respond(ai_chat_unbind_guest());
            }
        } catch (CrInputError $e) {
            ai_chat_fail((string)($e->extra['code'] ?? 'ai_chat_error'), $e->getMessage(), $e->httpCode, $e->extra['field'] ?? null);
        }
    }

    // ── POST chat ───────────────────────────────────────────────────────────
    // Встроенный чат панели редактора с агентным циклом: провайдер может
    // вызывать инструменты (поиск/контекст/анализ/валидация/создание запроса),
    // чтение идёт от текущей сессии или привязанного гостя, Change Request
    // создаётся только от привязанного гостя и ждёт ревью администратора.
    if ($action === 'chat') {
        $chatConfig = ai_chat_config();
        if (!$chatConfig['configured']) {
            ai_chat_fail('chat_not_configured', 'ИИ-чат не настроен: задайте ключ провайдера в настройках (AI assistant) или через EDITOR_STUDIO_LLM_API_KEY.', 503);
        }
        $body = ai_chat_read_body();
        $normalized = ai_chat_normalize_messages($body['messages'] ?? null);
        if (!$normalized['ok']) {
            ai_chat_fail((string)$normalized['code'], (string)$normalized['error'], (int)$normalized['status'], (string)($normalized['field'] ?? 'messages'));
        }
        $editor = is_string($body['editor'] ?? null) ? mb_substr(trim($body['editor']), 0, 64) : null;
        $page = is_string($body['page'] ?? null) ? mb_substr(trim($body['page']), 0, 128) : null;
        $guest = ai_chat_guest_identity();
        $db = db_connect();
        try {
            $identity = [
                'db' => $db,
                'role' => $guest !== null ? EDITOR_ROLE_GUEST : $ROLE,
                'guest_pages' => $guest['pages'] ?? null,
                'account' => $guest['account'] ?? $account,
                'bound' => $guest !== null,
                // Привязанный сервисный гость работает на максимальных
                // лимитах по умолчанию, а не на лимитах сессионного аккаунта.
                'limits' => $guest !== null ? ai_effective_limits(true, null) : $effectiveLimits,
            ];
            $run = ai_chat_agent_run($chatConfig, $identity, $normalized['messages'], $editor, $page);
        } finally {
            $db->close();
        }
        if (!$run['ok']) {
            ai_chat_fail('chat_provider_error', (string)($run['error'] ?? 'Провайдер ИИ недоступен.'), 502, null, ['provider_status' => (int)($run['status'] ?? 0)]);
        }
        respond([
            'ok' => true,
            'reply' => $run['reply'],
            'model' => $run['model'],
            'actions' => $run['actions'],
            'changes' => $run['changes'] ?? [],
        ]);
    }

    ai_chat_fail('unknown_action', 'Неизвестное действие ИИ-чата.', 404, 'action');
} catch (CrInputError $e) {
    ai_chat_fail((string)($e->extra['code'] ?? 'chat_error'), $e->getMessage(), $e->httpCode, $e->extra['field'] ?? null);
}

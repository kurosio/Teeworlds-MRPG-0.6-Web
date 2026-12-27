'use strict';

/**
 * tests/auth-session.test.cjs — regressions for immediate session expiration
 * after signing into Editor Studio (reverse-proxy cookie Path/Secure mismatch,
 * empty EDITOR_BASE_PATH in docker-compose.yml, session flush/regeneration,
 * concurrent anonymous status race, and spurious 401 auth-required handling).
 */

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const ROOT = path.join(__dirname, '..');
const REPO_ROOT = path.resolve(ROOT, '..');
const read = (rel) => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let loadNodeRuntime = null;
let PHP = null;
try {
  ({ loadNodeRuntime } = require('@php-wasm/node'));
  ({ PHP } = require('@php-wasm/universal'));
} catch {
  // Optional @php-wasm/node runtime: skip live PHP assertions when absent.
}

function makeStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(String(k)) ? map.get(String(k)) : null),
    setItem: (k, v) => map.set(String(k), String(v)),
    removeItem: (k) => map.delete(String(k)),
    clear: () => map.clear(),
  };
}

test('docker-compose.yml preserves explicit empty EDITOR_BASE_PATH=', () => {
  const compose = fs.readFileSync(path.join(REPO_ROOT, 'docker-compose.yml'), 'utf8');
  assert.match(compose, /EDITOR_BASE_PATH: '\$\{EDITOR_BASE_PATH-\/studio\}'/);
  assert.doesNotMatch(compose, /EDITOR_BASE_PATH: '\$\{EDITOR_BASE_PATH:-\/studio\}'/);
});

test('http.js does not emit auth-required on 401 from auth login/guest_login', async () => {
  const posted = [];
  const win = {
    location: { href: 'https://studio.test/studio/index.html', origin: 'https://studio.test' },
    addEventListener() {},
    postMessage: (msg, origin) => posted.push({ msg, origin }),
  };
  win.top = win;
  const ctx = vm.createContext({
    window: win,
    URL,
    URLSearchParams,
    Headers,
    AbortController,
    AbortSignal,
    DOMException,
    setTimeout,
    clearTimeout,
    sessionStorage: makeStorage(),
    fetch: async () => ({
      ok: false,
      status: 401,
      headers: new Headers(),
      text: async () => JSON.stringify({ ok: false, error: 'Unauthorized' }),
    }),
  });
  ctx.window.EditorCore = {};
  vm.runInContext(read('editor-core/foundation/http.js'), ctx);
  const Http = ctx.window.EditorCore.Http;
  Http.csrf.set('a'.repeat(64));

  await Http.json('api/auth.php?action=login', { method: 'POST', body: { user: 'admin', password: 'bad' } });
  await Http.json('api/auth.php?action=guest_login&foo=1', { method: 'POST', body: { login: 'g', password: 'bad' } });
  await Http.json('/studio/api/auth.php?foo=1&action=login', { method: 'POST', body: { user: 'admin', password: 'bad' } });
  assert.equal(posted.length, 0, 'failed credential login must not broadcast session expired');

  await Http.json('api/change-requests.php?action=stats');
  await Http.json('api.php?action=list');
  await Http.json('api/db-crud.php?action=list');
  assert.equal(posted.length, 3, 'protected API 401 responses must still notify shell');
  assert.ok(posted.every((p) => p.msg?.type === 'editor-shell:auth-required'));
});

test('guest-mode.js setStatus populates cache without fetching status', async () => {
  let statusCalls = 0;
  const session = makeStorage();
  const local = makeStorage();
  const win = {
    location: { pathname: '/index.html', search: '', origin: 'https://studio.test' },
    addEventListener() {},
    dispatchEvent() {},
    sessionStorage: session,
    localStorage: local,
    EditorCore: {
      Http: {
        json: async (url) => {
          statusCalls += 1;
          return { ok: true, data: { authorized: false, role: null, url } };
        },
        postMessage() {},
      },
    },
  };
  win.window = win;
  win.top = win;
  const ctx = vm.createContext({
    window: win,
    location: win.location,
    document: { documentElement: { classList: { add() {} } }, body: null, addEventListener() {} },
    sessionStorage: session,
    localStorage: local,
    console,
    setTimeout,
    clearTimeout,
  });
  vm.runInContext(read('editor-core/data/guest-mode.js'), ctx);
  const Guest = ctx.window.EditorCore.Guest;

  const role = Guest.setStatus({ ok: true, authorized: true, role: 'admin', user: 'admin' });
  assert.equal(role, 'admin');
  assert.equal(await Guest.ready(), 'admin');
  assert.equal(Guest.cachedRole(), 'admin');
  assert.equal(Guest.isGuest(), false);
  assert.equal(session.getItem('editorStudio.role'), 'admin');
  assert.equal(statusCalls, 0, 'setStatus must avoid redundant GET api/auth.php?action=status');

  Guest.setStatus({ authorized: false, role: null });
  assert.equal(await Guest.ready(), null);
  assert.equal(session.getItem('editorStudio.role'), '');
  assert.equal(statusCalls, 0);

  await Guest.refreshStatus();
  assert.equal(statusCalls, 1, 'refreshStatus still queries the server explicitly');
});

test('index.html auth contracts: base-path header, setStatus, expired guard & flag', () => {
  const html = read('index.html');
  assert.match(html, /'X-Editor-Base-Path':\s*studioBasePath\(\)/);
  assert.match(html, /if\s*\(authStatus !== undefined && Guest\?\.setStatus\)\s*Guest\.setStatus\(authStatus\)/);
  assert.match(html, /if\s*\(data\?\.type !== 'editor-shell:auth-required'\)\s*return;\s*if\s*\(!isAuthorized\)\s*return;/);
  assert.match(html, /setRole\(null,\s*'',\s*\{\s*authorized:\s*false,\s*role:\s*null\s*\}\)/);
  assert.match(html, /status\.session_expired\s*\|\|\s*status\.code === 'session_expired'/);
});

test('PHP auth/session static contracts: regenerate before auth write, flush before respond', () => {
  const auth = read('api/auth.php');
  const dbCore = read('api/db-core.php');

  // Admin login regenerates session id before writing $_SESSION['editor_studio_auth'] = true.
  const loginBlock = auth.slice(auth.indexOf("if ($action === 'login')"), auth.indexOf("if ($action === 'guest_login')"));
  const regenIdx = loginBlock.indexOf('editor_regenerate_session_id($hadAuth)');
  const authWriteIdx = loginBlock.indexOf("$_SESSION['editor_studio_auth'] = true");
  assert.ok(regenIdx > 0 && authWriteIdx > regenIdx, 'admin login must regenerate session ID before marking session authenticated');
  assert.match(loginBlock, /if\s*\(!editor_commit_session\(\)\)/);

  // Guest login also checks $hadAuth and commits session before respond.
  const guestBlock = auth.slice(auth.indexOf("if ($action === 'guest_login')"), auth.indexOf("if ($action === 'logout')"));
  assert.match(guestBlock, /editor_regenerate_session_id\(\$hadAuth\)/);
  assert.match(guestBlock, /if\s*\(!editor_commit_session\(\)\)/);

  // Logout deletes old session file and commits before respond.
  const logoutBlock = auth.slice(auth.indexOf("if ($action === 'logout')"));
  assert.match(logoutBlock, /editor_regenerate_session_id\(true\)/);
  assert.match(logoutBlock, /editor_commit_session\(\)/);

  // db-core raises gc_maxlifetime and validates session save_path.
  assert.match(dbCore, /session\.gc_maxlifetime/);
  assert.match(dbCore, /function editor_ensure_session_save_path\(\): void/);
  assert.match(dbCore, /function editor_regenerate_session_id\(bool \$deleteOldSession = true\): bool/);
  assert.match(dbCore, /function editor_commit_session\(\): bool/);
});

// ── Live PHP 8.2 runtime verification (optional @php-wasm/node) ──────────────

function parseSetCookie(headerLine) {
  const parts = String(headerLine).split(';').map((s) => s.trim()).filter(Boolean);
  const eq = parts[0].indexOf('=');
  const cookie = {
    name: parts[0].slice(0, eq),
    value: parts[0].slice(eq + 1),
    path: '/',
    secure: false,
    httpOnly: false,
    sameSite: '',
  };
  for (const attr of parts.slice(1)) {
    const idx = attr.indexOf('=');
    const key = (idx >= 0 ? attr.slice(0, idx) : attr).toLowerCase();
    const val = idx >= 0 ? attr.slice(idx + 1) : '';
    if (key === 'path' && val) cookie.path = val;
    else if (key === 'secure') cookie.secure = true;
    else if (key === 'httponly') cookie.httpOnly = true;
    else if (key === 'samesite') cookie.sameSite = val;
  }
  return cookie;
}

// RFC 6265 §5.1.4 path-match (case-sensitive).
function cookiePathMatches(reqPath, cookiePath) {
  if (reqPath === cookiePath) return true;
  if (reqPath.startsWith(cookiePath)) {
    if (cookiePath.endsWith('/')) return true;
    if (reqPath[cookiePath.length] === '/') return true;
  }
  return false;
}

async function mountStudioPhp(t) {
  const runtime = await loadNodeRuntime('8.2', { emscriptenOptions: { processId: 1 } });
  const php = new PHP(runtime);
  t.after(() => { try { php.exit(); } catch {} });
  php.mkdir('/studio');
  php.mkdir('/studio/api');
  php.mkdir('/studio/data');
  php.mkdir('/studio/sessions');
  for (const name of fs.readdirSync(path.join(ROOT, 'api'))) {
    if (name.endsWith('.php')) php.writeFile(`/studio/api/${name}`, read(`api/${name}`));
  }
  const initRes = await php.run({
    code: `<?php
      require '/studio/api/db-core.php';
      save_cfg([
        'editor_user' => 'admin',
        'editor_password' => password_hash('secret-pass-123', PASSWORD_DEFAULT),
        'allow_remote_editor' => true,
        'allowed_editor_ips' => ['127.0.0.1/32', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16'],
        'guest_enabled' => true,
        'guest_allow_remote' => true,
      ]);
      store_guest_user_insert([
        'id' => 'g12345678',
        'login' => 'guest1',
        'name' => 'Guest One',
        'passwordHash' => password_hash('guest-pass-123', PASSWORD_DEFAULT),
        'enabled' => true,
        'pages' => ['items'],
      ]);
      echo 'OK';
    `,
  });
  assert.equal(initRes.text, 'OK', `store init failed: ${initRes.errors}`);
  return php;
}

test('PHP 8.2 runtime: editor_cookie_path, editor_request_is_https, save_path fallback', {
  skip: !loadNodeRuntime && '@php-wasm/node is not installed',
}, async (t) => {
  const php = await mountStudioPhp(t);
  const res = await php.run({
    code: `<?php
      require '/studio/api/db-core.php';

      $failures = [];
      $eq = function (string $label, $actual, $expected) use (&$failures) {
        if ($actual !== $expected) {
          $failures[] = $label . ': expected ' . var_export($expected, true) . ', got ' . var_export($actual, true);
        }
      };

      $withEnv = function (array $env, array $server, callable $fn) {
        $prevServer = $_SERVER;
        $prevBase = getenv('EDITOR_BASE_PATH');
        $_SERVER = array_merge(['SCRIPT_NAME' => '/api/auth.php', 'HTTP_HOST' => 'studio.example.com'], $server);
        if (array_key_exists('EDITOR_BASE_PATH', $env)) {
          if ($env['EDITOR_BASE_PATH'] === null) putenv('EDITOR_BASE_PATH');
          else putenv('EDITOR_BASE_PATH=' . $env['EDITOR_BASE_PATH']);
        }
        try {
          return $fn();
        } finally {
          $_SERVER = $prevServer;
          if ($prevBase === false) putenv('EDITOR_BASE_PATH');
          else putenv('EDITOR_BASE_PATH=' . $prevBase);
        }
      };

      // Cookie path matrix
      $eq('default /studio/ referer', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/studio/',
      ], 'editor_cookie_path'), '/studio/');

      $eq('subdomain root / overrides default /studio', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/',
      ], 'editor_cookie_path'), '/');

      $eq('subdomain root index.html overrides default /studio', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/index.html',
      ], 'editor_cookie_path'), '/');

      $eq('custom vdir /editor/ overrides default /studio', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/editor/items-editor.html',
      ], 'editor_cookie_path'), '/editor/');

      $eq('case-sensitive /Studio/ preserved', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/Studio/',
      ], 'editor_cookie_path'), '/Studio/');

      $eq('missing trailing slash /studio resolves to /', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/studio',
      ], 'editor_cookie_path'), '/');

      $eq('Referrer-Policy origin + X-Editor-Base-Path keeps /studio/', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/',
        'HTTP_X_EDITOR_BASE_PATH' => '/studio/',
      ], 'editor_cookie_path'), '/studio/');

      $eq('stripped Referer + X-Editor-Base-Path root /', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_X_EDITOR_BASE_PATH' => '/',
      ], 'editor_cookie_path'), '/');

      $eq('stripped Referer + no header falls back to X-Forwarded-Prefix', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_X_FORWARDED_PREFIX' => '/custom, /inner',
      ], 'editor_cookie_path'), '/custom/');

      $eq('stripped Referer + X-Forwarded-Prefix /', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_X_FORWARDED_PREFIX' => '/',
      ], 'editor_cookie_path'), '/');

      $eq('stripped Referer + no headers falls back to EDITOR_BASE_PATH', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [], 'editor_cookie_path'), '/studio/');

      $eq('explicit empty EDITOR_BASE_PATH falls back to SCRIPT_NAME /', $withEnv(['EDITOR_BASE_PATH' => ''], [
        'SCRIPT_NAME' => '/api/auth.php',
      ], 'editor_cookie_path'), '/');

      $eq('nested iframe vendor/ddnet-map strips to studio root', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/studio/vendor/ddnet-map/picker.html?map=ctf1',
      ], 'editor_cookie_path'), '/studio/');

      $eq('nested iframe vendor/ddnet-map at root /', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/vendor/ddnet-map/picker.html',
      ], 'editor_cookie_path'), '/');

      $eq('studio mounted under /tools/studio/ not stripped', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://studio.example.com/tools/studio/index.html',
      ], 'editor_cookie_path'), '/tools/studio/');

      $eq('cross-host Referer ignored', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_REFERER' => 'https://evil.example.com/',
      ], 'editor_cookie_path'), '/studio/');

      $eq('injected X-Editor-Base-Path rejected', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_X_EDITOR_BASE_PATH' => '/; Secure',
      ], 'editor_cookie_path'), '/studio/');

      $eq('traversal X-Editor-Base-Path rejected', $withEnv(['EDITOR_BASE_PATH' => '/studio'], [
        'HTTP_X_EDITOR_BASE_PATH' => '/studio/../',
      ], 'editor_cookie_path'), '/studio/');

      // HTTPS detection matrix
      $eq('direct HTTPS on', $withEnv([], ['HTTPS' => 'on'], 'editor_request_is_https'), true);

      $eq('plain HTTP Origin overrides static X-Forwarded-Proto: https', $withEnv([], [
        'HTTP_X_FORWARDED_PROTO' => 'https',
        'HTTP_ORIGIN' => 'http://studio.example.com',
      ], 'editor_request_is_https'), false);

      $eq('plain HTTP Referer overrides static X-Forwarded-Proto: https', $withEnv([], [
        'HTTP_X_FORWARDED_PROTO' => 'https',
        'HTTP_REFERER' => 'http://studio.example.com/studio/',
      ], 'editor_request_is_https'), false);

      $eq('HTTPS Origin overrides plain-HTTP Zoraxy X-Forwarded-Proto: http', $withEnv([], [
        'HTTP_X_FORWARDED_PROTO' => 'http',
        'HTTP_ORIGIN' => 'https://studio.example.com',
      ], 'editor_request_is_https'), true);

      $eq('cross-host HTTP Origin ignored in favor of X-Forwarded-Proto', $withEnv([], [
        'HTTP_X_FORWARDED_PROTO' => 'https',
        'HTTP_ORIGIN' => 'http://evil.example.com',
      ], 'editor_request_is_https'), true);

      $eq('multi-hop X-Forwarded-Proto https, http without Origin/Referer', $withEnv([], [
        'HTTP_X_FORWARDED_PROTO' => 'https, http',
      ], 'editor_request_is_https'), true);

      $eq('explicit port mismatch ignored', $withEnv([], [
        'HTTP_HOST' => 'studio.example.com:8080',
        'HTTP_X_FORWARDED_PROTO' => 'https',
        'HTTP_ORIGIN' => 'http://studio.example.com:9090',
      ], 'editor_request_is_https'), true);

      $eq('explicit port match respected (HTTP)', $withEnv([], [
        'HTTP_HOST' => '192.168.1.50:8080',
        'HTTP_X_FORWARDED_PROTO' => 'https',
        'HTTP_ORIGIN' => 'http://192.168.1.50:8080',
      ], 'editor_request_is_https'), false);

      $eq('IPv6 host respected', $withEnv([], [
        'HTTP_HOST' => '[::1]:8080',
        'HTTP_X_FORWARDED_PROTO' => 'https',
        'HTTP_ORIGIN' => 'http://[::1]:8080',
      ], 'editor_request_is_https'), false);

      // save_path fallback when configured path is missing
      session_save_path('/studio/does-not-exist-sessions');
      editor_ensure_session_save_path();
      $eq('fallback save_path created under data/.sessions', session_save_path(), '/studio/data/.sessions');
      $eq('fallback dir exists', is_dir('/studio/data/.sessions'), true);

      // save_path preserved when writable
      session_save_path('/studio/sessions');
      editor_ensure_session_save_path();
      $eq('writable save_path preserved', session_save_path(), '/studio/sessions');

      echo json_encode(['failures' => $failures]);
    `,
  });
  assert.equal(res.exitCode, 0, res.errors);
  const parsed = JSON.parse(res.text);
  assert.deepEqual(parsed.failures, []);
});

test('PHP 8.2 runtime: end-to-end login cookie jar across proxy deployments and strict-mode race', {
  skip: !loadNodeRuntime && '@php-wasm/node is not installed',
}, async (t) => {
  const php = await mountStudioPhp(t);

  const encoder = new TextEncoder();

  async function callApi({
    endpoint = 'auth.php',
    method = 'GET',
    action = 'status',
    publicUrl = 'https://studio.example.com/studio/',
    forwardedProto = 'https',
    basePathEnv = '/studio',
    includeReferer = true,
    refererOverride = null,
    basePathHeader = null,
    cookieHeader = '',
    body = null,
  }) {
    const u = new URL(publicUrl);
    const dir = u.pathname.endsWith('/') ? u.pathname : (u.pathname.slice(0, u.pathname.lastIndexOf('/') + 1) || '/');
    const apiPublicPath = `${dir}api/${endpoint}`;
    const headers = {
      host: u.host,
      'x-forwarded-proto': forwardedProto,
    };
    if (includeReferer) headers.referer = refererOverride ?? publicUrl;
    if (method === 'POST') {
      headers.origin = u.origin;
      headers['content-type'] = 'application/json';
    }
    if (basePathHeader !== null) headers['x-editor-base-path'] = basePathHeader;
    if (cookieHeader) headers.cookie = cookieHeader;

    const r = await php.run({
      scriptPath: `/studio/api/${endpoint}`,
      method,
      relativeUri: `/api/${endpoint}?action=${encodeURIComponent(action)}`,
      headers,
      body: body !== null ? encoder.encode(JSON.stringify(body)) : undefined,
      env: {
        EDITOR_BASE_PATH: basePathEnv,
        REMOTE_ADDR: '172.18.0.2',
      },
      $_SERVER: {
        REMOTE_ADDR: '172.18.0.2',
        SCRIPT_NAME: `/api/${endpoint}`,
        HTTP_HOST: u.host,
        HTTP_X_FORWARDED_PROTO: forwardedProto,
      },
    });
    const setCookies = (r.headers['set-cookie'] || []).map(parseSetCookie);
    return {
      status: r.httpStatusCode,
      json: JSON.parse(r.text),
      setCookies,
      apiPublicPath,
      isHttpsClient: u.protocol === 'https:',
    };
  }
  const callAuth = (opts) => callApi({ endpoint: 'auth.php', ...opts });

  function applyBrowserJar(jar, setCookies, isHttpsClient) {
    for (const c of setCookies) {
      if (c.secure && !isHttpsClient) continue; // Browser drops Secure cookies over plain HTTP.
      const key = `${c.name}\0${c.path}`;
      jar.set(key, c);
    }
  }

  function buildCookieHeader(jar, reqPath, isHttpsClient) {
    const matching = [...jar.values()]
      .filter((c) => (!c.secure || isHttpsClient) && cookiePathMatches(reqPath, c.path))
      .sort((a, b) => b.path.length - a.path.length); // RFC 6265 §5.4 longest path first.
    return matching.map((c) => `${c.name}=${c.value}`).join('; ');
  }

  async function verifyLoginScenario(label, opts, expectedPath, expectedSecure) {
    const jar = new Map();
    const s0 = await callAuth({ ...opts, method: 'GET', action: 'status' });
    assert.equal(s0.status, 200, `${label}: initial status failed`);
    assert.equal(s0.json.authorized, false);
    applyBrowserJar(jar, s0.setCookies, s0.isHttpsClient);
    const anonCookie = buildCookieHeader(jar, s0.apiPublicPath, s0.isHttpsClient);

    const login = await callAuth({
      ...opts,
      method: 'POST',
      action: 'login',
      cookieHeader: anonCookie,
      body: { user: 'admin', password: 'secret-pass-123' },
    });
    assert.equal(login.status, 200, `${label}: login status`);
    assert.equal(login.json.authorized, true, `${label}: login authorized`);
    const sessCookies = login.setCookies.filter((c) => c.name === 'PHPSESSID');
    assert.equal(sessCookies.length, 1, `${label}: expected exactly one PHPSESSID Set-Cookie, got ${sessCookies.length}`);
    assert.equal(sessCookies[0].path, expectedPath, `${label}: cookie Path`);
    assert.equal(sessCookies[0].secure, expectedSecure, `${label}: cookie Secure`);
    assert.equal(sessCookies[0].httpOnly, true, `${label}: cookie HttpOnly`);
    assert.equal(sessCookies[0].sameSite, 'Strict', `${label}: cookie SameSite`);

    applyBrowserJar(jar, login.setCookies, login.isHttpsClient);
    const authCookie = buildCookieHeader(jar, login.apiPublicPath, login.isHttpsClient);
    assert.notEqual(authCookie, '', `${label}: browser must send PHPSESSID back on next request`);

    const s1 = await callAuth({ ...opts, method: 'GET', action: 'status', cookieHeader: authCookie });
    assert.equal(s1.status, 200, `${label}: follow-up status HTTP`);
    assert.equal(s1.json.authorized, true, `${label}: session must stay authenticated right after login`);
    assert.equal(s1.json.role, 'admin', `${label}: role admin`);

    return { anonCookie, authCookie, jar, opts };
  }

  // A. Dedicated subdomain root `/` while container still has default EDITOR_BASE_PATH=/studio
  await verifyLoginScenario('subdomain root with default /studio env', {
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/',
  }, '/', true);

  // B. Subdomain root `/` with Referer stripped by privacy extension
  await verifyLoginScenario('subdomain root with stripped Referer', {
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    includeReferer: false,
    basePathHeader: '/',
  }, '/', true);

  // C. Default `/studio/` virtual directory with Referrer-Policy: origin
  await verifyLoginScenario('default /studio/ with Referrer-Policy: origin', {
    publicUrl: 'https://example.com/studio/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    refererOverride: 'https://example.com/',
    basePathHeader: '/studio/',
  }, '/studio/', true);

  // D. Custom virtual directory `/editor/` and case variant `/Studio/`
  await verifyLoginScenario('custom vdir /editor/', {
    publicUrl: 'https://example.com/editor/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/editor/',
  }, '/editor/', true);

  await verifyLoginScenario('uppercase /Studio/', {
    publicUrl: 'https://example.com/Studio/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/Studio/',
  }, '/Studio/', true);

  // E. Plain HTTP with misconfigured static X-Forwarded-Proto: https
  await verifyLoginScenario('plain HTTP with static X-Forwarded-Proto: https', {
    publicUrl: 'http://192.168.1.50/studio/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/studio/',
  }, '/studio/', false);

  // F. Login with NO prior cookie still emits only ONE PHPSESSID Set-Cookie
  const freshLogin = await callAuth({
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/',
    method: 'POST',
    action: 'login',
    body: { user: 'admin', password: 'secret-pass-123' },
  });
  assert.equal(freshLogin.status, 200);
  assert.equal(freshLogin.setCookies.filter((c) => c.name === 'PHPSESSID').length, 1);

  // G. Concurrent anonymous pre-login status request does not fixate OR emit overwriting Set-Cookie
  const race = await verifyLoginScenario('strict-mode race check', {
    publicUrl: 'https://example.com/studio/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/studio/',
  }, '/studio/', true);
  assert.notEqual(race.anonCookie, race.authCookie, 'session ID must rotate on login');
  const staleAnon = await callAuth({
    ...race.opts,
    method: 'GET',
    action: 'status',
    cookieHeader: race.anonCookie,
  });
  assert.equal(staleAnon.json.authorized, false, 'pre-login session ID must remain unauthenticated');
  assert.equal(
    staleAnon.setCookies.filter((c) => c.name === 'PHPSESSID').length,
    0,
    'in-flight pre-login GET status must not emit a new anonymous Set-Cookie overwriting login',
  );

  // H. Logout deletes the authenticated session ID immediately
  const out = await callAuth({
    ...race.opts,
    method: 'POST',
    action: 'logout',
    cookieHeader: race.authCookie,
    body: {},
  });
  assert.equal(out.status, 200);
  assert.equal(out.json.authorized, false);
  const afterLogout = await callAuth({
    ...race.opts,
    method: 'GET',
    action: 'status',
    cookieHeader: race.authCookie,
  });
  assert.equal(afterLogout.json.authorized, false, 'logged-out session ID must be invalidated');

  // I. Wrong password returns 401 and stays unauthorized
  const bad = await callAuth({
    ...race.opts,
    method: 'POST',
    action: 'login',
    body: { user: 'admin', password: 'wrong-password' },
  });
  assert.equal(bad.status, 401);
  assert.equal(bad.json.ok, false);

  // J. Protected change-requests.php?action=stats (called by shell immediately after login) succeeds
  const sub = await verifyLoginScenario('subdomain stats follow-up', {
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'http', // Outer TLS proxy -> plain-HTTP Zoraxy (overwrites X-Forwarded-Proto: http)
    basePathEnv: '/studio',
    basePathHeader: '/',
  }, '/', true);
  const stats = await callApi({
    endpoint: 'change-requests.php',
    ...sub.opts,
    method: 'GET',
    action: 'stats',
    cookieHeader: sub.authCookie,
  });
  assert.equal(stats.status, 200, 'change-requests stats right after login must not return 401');
  assert.equal(stats.json.ok, true);

  // K. Switching from an authenticated guest session to admin deletes the old guest session file
  const gJar = new Map();
  const gLogin = await callAuth({
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/',
    method: 'POST',
    action: 'guest_login',
    body: { login: 'guest1', password: 'guest-pass-123' },
  });
  assert.equal(gLogin.status, 200);
  assert.equal(gLogin.json.role, 'guest');
  assert.equal(gLogin.setCookies.filter((c) => c.name === 'PHPSESSID').length, 1);
  applyBrowserJar(gJar, gLogin.setCookies, true);
  const guestCookie = buildCookieHeader(gJar, '/api/auth.php', true);

  const aSwitch = await callAuth({
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/',
    method: 'POST',
    action: 'login',
    cookieHeader: guestCookie,
    body: { user: 'admin', password: 'secret-pass-123' },
  });
  assert.equal(aSwitch.status, 200);
  assert.equal(aSwitch.json.role, 'admin');
  assert.equal(aSwitch.setCookies.filter((c) => c.name === 'PHPSESSID').length, 1);

  const oldGuestCheck = await callAuth({
    publicUrl: 'https://studio.example.com/',
    forwardedProto: 'https',
    basePathEnv: '/studio',
    basePathHeader: '/',
    method: 'GET',
    action: 'status',
    cookieHeader: guestCookie,
  });
  assert.equal(oldGuestCheck.json.authorized, false, 'previous privileged guest session must be destroyed on admin login');
});

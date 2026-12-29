'use strict';
// Встроенный ИИ-чат (editor-core/shell/ai-chat.js): панель на каждой странице
// редактора, сворачивание/разворачивание, переписка через action=chat,
// экранирование ответов модели и понятные состояния ошибок.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { execFile } = require('node:child_process');
const { once } = require('node:events');
const { promisify } = require('node:util');
const { JSDOM } = require('jsdom');
const { coreSource } = require('./helpers/core-file.cjs');

const ROOT = path.join(__dirname, '..');
const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms));

async function waitFor(check, label, timeout = 3000) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const value = check();
    if (value) return value;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function boot({ editor = 'scenario', chatStatus, chatReply, openStored = false } = {}) {
  const dom = new JSDOM(
    `<!DOCTYPE html><html><body data-editor="${editor}"></body></html>`,
    { url: 'http://localhost/scenario-editor.html', runScripts: 'outside-only' }
  );
  const { window } = dom;
  window.EditorCore = {};
  const calls = [];
  window.EditorCore.Http = {
    json: async (url, options = {}) => {
      calls.push({ url, options });
      if (url.includes('chat_status')) {
        return chatStatus ? chatStatus() : { ok: true, configured: true, model: 'test-model' };
      }
      return chatReply ? chatReply(JSON.parse(options.body || '{}')) : { ok: true, reply: 'pong' };
    },
  };
  if (openStored) window.localStorage.setItem('editorStudio.aiChat.open', '1');
  window.eval(coreSource('ai-chat.js'));
  return { dom, window, calls };
}

test('launcher starts collapsed, opening probes status and sending renders the exchange', async (t) => {
  const { dom, window, calls } = boot({
    chatReply: () => ({ ok: true, reply: 'Here is the answer.' }),
  });
  t.after(() => dom.window.close());

  const launcher = window.document.querySelector('.ai-chat-launcher');
  const panel = window.document.querySelector('.ai-chat-panel');
  assert.ok(launcher && panel, 'widget markup is rendered');
  assert.equal(panel.hidden, true, 'panel starts collapsed');
  assert.equal(launcher.hidden, false);

  launcher.click();
  assert.equal(panel.hidden, false, 'launcher expands the panel');
  await waitFor(() => calls.some(c => c.url.includes('chat_status')), 'chat_status probe');
  await waitFor(() => window.document.querySelector('[data-ai-chat-status]')?.textContent === 'Ready', 'ready status');

  const textarea = window.document.querySelector('.ai-chat-textarea');
  const form = window.document.querySelector('[data-ai-chat-form]');
  textarea.value = 'How do waves work?';
  form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true }));

  await waitFor(() => window.document.querySelector('.ai-chat-msg--assistant')?.textContent.includes('Here is the answer.'), 'assistant reply');
  const chatCall = calls.find(c => c.url.endsWith('action=chat'));
  assert.ok(chatCall, 'chat action was called');
  const body = JSON.parse(chatCall.options.body);
  assert.equal(body.editor, 'scenario', 'editor context is sent');
  assert.equal(body.page, 'scenario-editor.html', 'page context is sent');
  assert.deepEqual(body.messages, [{ role: 'user', content: 'How do waves work?' }]);

  const stored = JSON.parse(window.localStorage.getItem('editorStudio.aiChat.history'));
  assert.deepEqual(stored.map(m => m.role), ['user', 'assistant'], 'history persists to localStorage');
  assert.equal(window.localStorage.getItem('editorStudio.aiChat.open'), '1', 'open state persists');
});

test('collapse button and Ctrl+/ toggle the panel', async (t) => {
  const { dom, window } = boot();
  t.after(() => dom.window.close());
  const panel = window.document.querySelector('.ai-chat-panel');

  window.EditorCore.AiChat.open();
  assert.equal(panel.hidden, false);
  window.document.querySelector('[data-ai-chat-collapse]').click();
  assert.equal(panel.hidden, true, 'collapse button hides the panel');
  assert.equal(window.document.querySelector('.ai-chat-launcher').hidden, false);

  window.document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true }));
  assert.equal(panel.hidden, false, 'Ctrl+/ expands');
  window.document.body.dispatchEvent(new window.KeyboardEvent('keydown', { key: '/', ctrlKey: true, bubbles: true }));
  assert.equal(panel.hidden, true, 'Ctrl+/ collapses again');
});

test('stored open state restores the expanded panel', async (t) => {
  const { dom, window } = boot({ openStored: true });
  t.after(() => dom.window.close());
  assert.equal(window.document.querySelector('.ai-chat-panel').hidden, false);
});

test('model HTML is escaped and only http(s) links are rendered', async (t) => {
  const { dom, window } = boot({
    chatReply: () => ({
      ok: true,
      reply: '<script>alert(1)</script> **bold** [ok](https://example.com) [bad](javascript:alert(1)) `code`',
    }),
  });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await window.EditorCore.AiChat.send('render please');
  const bubble = await waitFor(() => window.document.querySelector('.ai-chat-msg--assistant'), 'assistant bubble');
  assert.equal(bubble.querySelector('script'), null, 'no script element is created');
  assert.match(bubble.innerHTML, /&lt;script&gt;/, 'markup is shown as text');
  assert.equal(bubble.querySelector('strong')?.textContent, 'bold');
  assert.equal(bubble.querySelector('code')?.textContent, 'code');
  const links = [...bubble.querySelectorAll('a')];
  assert.deepEqual(links.map(a => a.getAttribute('href')), ['https://example.com'], 'only https links become anchors');
});

test('renderRich: fenced blocks drop the language line and keep code literal', (t) => {
  const { dom, window } = boot();
  t.after(() => dom.window.close());
  const html = window.EditorCore.AiChat.renderRich('before\n```json\n{"a": "<b>x</b>"}\n```\nafter');
  assert.match(html, /<pre class="ai-chat-code">/, 'code block rendered');
  assert.doesNotMatch(html, /json/, 'language line is stripped');
  assert.match(html, /&lt;b&gt;x&lt;\/b&gt;/, 'code content is escaped');
});

test('unconfigured server: notice shows and chat_not_configured becomes an error with retry', async (t) => {
  let attempt = 0;
  const { dom, window } = boot({
    chatStatus: () => ({ ok: true, configured: false, model: null }),
    chatReply: () => (++attempt === 1
      ? { ok: false, code: 'chat_not_configured', error: 'Set EDITOR_STUDIO_LLM_API_KEY first.' }
      : { ok: true, reply: 'now it works' }),
  });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await waitFor(() => window.document.querySelector('[data-ai-chat-status]')?.textContent === 'Not configured', 'not-configured status');
  assert.equal(window.document.querySelector('[data-ai-chat-notice]').hidden, false, 'setup notice is visible');

  await window.EditorCore.AiChat.send('hello?');
  const errorBubble = await waitFor(() => window.document.querySelector('.ai-chat-msg--error'), 'error bubble');
  assert.match(errorBubble.textContent, /EDITOR_STUDIO_LLM_API_KEY/);

  errorBubble.querySelector('.ai-chat-retry').click();
  const reply = await waitFor(() => {
    const node = window.document.querySelector('.ai-chat-msg--assistant:not([data-typing])');
    return node && node.textContent.includes('now it works') ? node : null;
  }, 'reply after retry');
  assert.match(reply.textContent, /now it works/);
  const stored = JSON.parse(window.localStorage.getItem('editorStudio.aiChat.history'));
  assert.equal(stored.filter(m => m.role === 'user').length, 1, 'retry does not duplicate the user message');
});

test('generic provider error keeps the user text and offers retry', async (t) => {
  const { dom, window } = boot({
    chatReply: () => ({ ok: false, error: 'Provider exploded' }),
  });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await window.EditorCore.AiChat.send('first question');
  const errorBubble = await waitFor(() => window.document.querySelector('.ai-chat-msg--error'), 'error bubble');
  assert.match(errorBubble.textContent, /Provider exploded/);
  assert.ok(errorBubble.querySelector('.ai-chat-retry'), 'retry button rendered');
  assert.match(window.document.body.textContent, /first question/, 'user message stays visible');
});

test('suggestion chips are per-editor and send their prompt', async (t) => {
  const { dom, window, calls } = boot({ chatReply: () => ({ ok: true, reply: 'answer' }) });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  const chip = await waitFor(() => window.document.querySelector('.ai-chat-chip[data-prompt]'), 'suggestion chip');
  assert.match(chip.getAttribute('data-prompt'), /camera track|completion_logic|mob_distance/, 'scenario-editor suggestions are shown');
  chip.click();
  await waitFor(() => calls.some(c => c.url.endsWith('action=chat')), 'chip prompt sent');
  const body = JSON.parse(calls.find(c => c.url.endsWith('action=chat')).options.body);
  assert.equal(body.messages[0].content, chip.getAttribute('data-prompt'));
});

test('generic suggestions on editors without specific chips', async (t) => {
  const { dom, window } = boot({ editor: 'accounts' });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  const chips = await waitFor(() => [...window.document.querySelectorAll('.ai-chat-chip[data-prompt]')], 'chips');
  assert.ok(chips.length >= 3);
  assert.match(chips.map(c => c.getAttribute('data-prompt')).join(' '), /AI API/);
});

test('clear button empties the conversation and storage', async (t) => {
  const { dom, window } = boot({ chatReply: () => ({ ok: true, reply: 'hi' }) });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await window.EditorCore.AiChat.send('remember me');
  await waitFor(() => window.document.querySelector('.ai-chat-msg--assistant'), 'reply');
  window.document.querySelector('[data-ai-chat-clear]').click();
  assert.equal(window.document.querySelectorAll('.ai-chat-msg').length, 0, 'bubbles removed');
  assert.deepEqual(JSON.parse(window.localStorage.getItem('editorStudio.aiChat.history')), []);
  assert.ok(window.document.querySelector('.ai-chat-empty'), 'empty state returns');
});

test('relative editor-page links in replies become anchors', async (t) => {
  const { dom, window } = boot({
    chatReply: () => ({ ok: true, reply: 'Created: [the request](change-requests.html?request=cr_42) and [item](items-editor.html?resource=items&record=7).' }),
  });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await window.EditorCore.AiChat.send('make it');
  const bubble = await waitFor(() => window.document.querySelector('.ai-chat-msg--assistant:not([data-typing])'), 'reply bubble');
  const hrefs = [...bubble.querySelectorAll('a')].map(a => a.getAttribute('href'));
  assert.deepEqual(hrefs, ['change-requests.html?request=cr_42', 'items-editor.html?resource=items&record=7']);
});

test('tool actions render as cards with editor links', async (t) => {
  const { dom, window } = boot({
    chatReply: () => ({
      ok: true,
      reply: 'Request submitted for review.',
      actions: [
        { tool: 'create_change_request', label: 'Change request cr_9 created', url: 'change-requests.html?request=cr_9' },
        { tool: 'entity_context', label: 'Open in editor', url: 'items-editor.html?resource=items&record=7' },
        { tool: 'editor_link', label: 'bad', url: 'javascript:alert(1)' },
      ],
    }),
  });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await window.EditorCore.AiChat.send('create an item');
  const cards = await waitFor(() => [...window.document.querySelectorAll('.ai-chat-action')], 'action cards');
  assert.equal(cards.length, 2, 'unsafe action URLs are skipped');
  assert.match(cards[0].textContent, /Change request cr_9 created/);
  assert.equal(cards[0].querySelector('a')?.getAttribute('href'), 'change-requests.html?request=cr_9');
  assert.equal(cards[1].querySelector('a')?.getAttribute('href'), 'items-editor.html?resource=items&record=7');
});

test('Claude API is supported as a native provider type', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_anthropic_payload/, 'Anthropic Messages translation exists');
  assert.match(lib, /function ai_chat_complete_once/, 'unified provider call exists');
  assert.match(lib, /x-api-key/, 'Claude auth header is used');
  assert.match(lib, /anthropic-version: 2023-06-01/, 'Claude version header is sent');
  assert.match(lib, /'\/messages'/, 'native Messages endpoint is called');
  assert.match(lib, /anthropic\.com/, 'auto-detection by base URL host');
  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  assert.match(settings, /id="ai-chat-provider"/, 'provider type select exists in settings');
  assert.match(settings, /Anthropic \(Claude\)/, 'Claude option is offered');
});

test('provider presets cover current AI APIs; settings picks one before the key', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_provider_presets/, 'server-side preset catalog exists');
  for (const id of ['openai', 'anthropic', 'gemini', 'openrouter', 'groq', 'deepseek', 'mistral', 'xai', 'together', 'fireworks', 'ollama', 'lmstudio', 'custom']) {
    assert.match(lib, new RegExp(`\\$preset\\('${id}'`), `preset ${id} is in the catalog`);
  }
  assert.match(lib, /generativelanguage\.googleapis\.com/, 'Gemini OpenAI-compatible endpoint');
  assert.match(lib, /openrouter\.ai/, 'OpenRouter endpoint');
  assert.match(lib, /api\.x\.ai/, 'xAI endpoint');
  assert.match(lib, /localhost:11434/, 'local Ollama endpoint');
  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  const presetIdx = settings.indexOf('id="ai-chat-preset"');
  const keyIdx = settings.indexOf('id="ai-chat-key"');
  assert.ok(presetIdx > 0 && keyIdx > presetIdx, 'the provider dropdown comes before the API key field');
  assert.match(settings, /s\.presets/, 'dropdown options are built from the server catalog');
  assert.match(settings, /presetEl\.value/, 'choosing a provider fills the form for the key');
});

test('editor knowledge snapshot: primed on key save, rebuilt on relearn, sources via editor_source', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_build_knowledge/, 'knowledge builder exists');
  assert.match(lib, /function ai_chat_knowledge_sources/, 'source whitelist exists');
  assert.match(lib, /hash_file\('sha256'/, 'sources are hashed for freshness detection');
  assert.match(lib, /\$changed\[\] = \$path/, 'changed sources are detected against the previous snapshot');
  const saveAt = lib.indexOf('function ai_chat_save_settings');
  assert.match(lib.slice(saveAt, saveAt + 3500), /ai_chat_build_knowledge\(\)/, 'saving a key primes the memory immediately');
  const probeAt = lib.indexOf('function ai_chat_probe');
  assert.match(lib.slice(probeAt, probeAt + 8000), /ai_chat_build_knowledge\(\)/, 'every relearn rebuilds the snapshot');
  assert.match(lib, /ai_chat_knowledge_prompt_section/, 'snapshot is injected into the system prompt');
  assert.match(lib, /case 'editor_source'/, 'editor_source tool reads whitelisted sources');
  assert.match(lib, /'SCENARIO_LOGIC\.md' =>/, 'scenario sources are in the whitelist');
  assert.match(lib, /'editor-core\/forms\/registry\.js' =>/, 'component registry source is in the whitelist');
  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  assert.match(settings, /s\.knowledge/, 'settings show the knowledge snapshot state');
  assert.match(settings, /Memory updated:/, 'probe result reports the memory refresh');
});

test('open_entity tool opens a record by name in one step; prompt routes "open ..." requests to it', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /\$fn\('open_entity'/, 'open_entity tool is defined');
  const caseAt = lib.indexOf("case 'open_entity'");
  assert.ok(caseAt > 0, 'open_entity executor exists');
  const slice = lib.slice(caseAt, caseAt + 3000);
  assert.match(slice, /ai_global_search/, 'searches the base by name');
  assert.match(slice, /ai_build_entity_context/, 'opens the full context of the best match');
  assert.match(slice, /ai_chat_resource_url/, 'returns the editor deep link');
  assert.match(slice, /alternatives/, 'returns alternatives for disambiguation');
  assert.match(lib, /call open_entity ONCE/, 'system prompt routes open/show/find requests to the one-step tool');
  assert.match(lib, /'entity_context', 'open_entity'\]/, 'opened records become action cards');
});

test('agent loop hardened: per-request dedup cache, forced final round, deterministic fallback', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_tool_cache_key/, 'tool-call cache key exists');
  assert.match(lib, /\$cache\[\$cacheKey\] = \$encoded/, 'tool results are cached per request');
  assert.match(lib, /'content'=>\$cache\[\$cacheKey\]/, 'duplicate calls return the cached result');
  assert.match(lib, /\$maxRounds = 16/, 'round budget raised to external-client levels');
  assert.match(lib, /\$maxCalls = 50/, 'call budget raised');
  assert.match(lib, /\$isFinalRound \? \[\] : \$tools/, 'final round runs without tools so an answer is always produced');
  assert.match(lib, /function ai_chat_agent_fallback_reply/, 'deterministic fallback exists');
  const fbAt = lib.indexOf('function ai_chat_agent_fallback_reply');
  assert.match(lib.slice(fbAt, fbAt + 1200), /Вот что удалось сделать/, 'fallback lists already collected links');
  assert.match(lib, /ai_chat_agent_fallback_reply\(\$actions, \$findings\)/, 'exhausted loop falls back to collected results');
});

test('probe relearns for real: fresh digest snapshot first, priming completion, summary in settings', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_knowledge_digest\(/, 'knowledge digest builder exists');
  assert.match(lib, /'digest' => \$digest/, 'digest is stored in the knowledge snapshot');
  assert.match(lib, /Editor knowledge digest/, 'digest is injected into the system prompt');
  const probeAt = lib.indexOf('function ai_chat_probe');
  const probeSlice = lib.slice(probeAt, probeAt + 8000);
  assert.ok(
    probeSlice.indexOf('ai_chat_build_knowledge()') < probeSlice.indexOf('ai_chat_complete_once'),
    'snapshot (with digest) is rebuilt before the priming completion'
  );
  assert.match(probeSlice, /knowledge priming/, 'probe performs a real priming completion, not only a /models ping');
  assert.match(probeSlice, /\$probe\['summary'\] = \$primingSummary/, 'priming summary is stored in last_probe');
  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  assert.match(settings, /timeout: 180000/, 'probe UI waits for the priming completion');
  assert.match(settings, /Model learned the base:/, 'probe result shows what the model learned');
  assert.match(settings, /Assistant knows:/, 'status line shows the last priming summary');
});

test('settings save preserves typed values: key cleared only on success, effective base_url echoed, clear-key button', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /'base_url' => \(string\)\$config\['base_url'\]/, 'public settings echo the effective base URL, not the raw stored value');
  assert.match(lib, /'key_last4' =>/, 'admin settings expose a last-4 key hint');
  const saveAt = lib.indexOf('function ai_chat_save_settings');
  assert.match(lib.slice(saveAt, saveAt + 3500), /\$stored\['saved_at'\] = gmdate/, 'save stamps saved_at');
  assert.match(lib, /\$stored\['base_url'\] = rtrim\(\$base, '\/'\)/, 'stored base URL is normalized');

  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  const handlerAt = settings.indexOf("saveBtn.addEventListener('click'");
  assert.ok(handlerAt > 0, 'save handler exists');
  const handler = settings.slice(handlerAt, handlerAt + 2200);
  assert.ok(handler.indexOf('if (r.ok)') > -1 && handler.indexOf("keyEl.value = ''") > handler.indexOf('if (r.ok)'),
    'the typed key is cleared only after a successful save');
  assert.match(handler, /finally/, 'busy state is always reset');
  assert.match(handler, /typedBase/, 'typed values are remembered across the save');
  assert.match(settings, /s\.base_url \|\| baseEl\.value/, 'applySettings never blanks typed base/model with an empty response');
  assert.match(settings, /id="ai-chat-clear-key"/, 'clear-key button exists in the settings card');
  assert.match(settings, /clear_key: true/, 'clear-key button sends clear_key to the server');
  assert.match(settings, /Key saved: ••••/, 'status line confirms the stored key');
});

test('change requests render as before/after diff cards with safe links only', async (t) => {
  const { dom, window } = boot({
    chatReply: () => ({
      ok: true,
      reply: 'Updated the item.',
      actions: [{ tool: 'create_change_request', label: 'Change request cr_1 created', url: 'change-requests.html?request=cr_1' }],
      changes: [
        { type: 'update', resource: 'items', id: 7, label: 'Big Pig', url: 'items-editor.html?resource=items&record=7', fields: [
          { name: 'InitialPrice', before: '100', after: '120' },
          { name: 'Group', before: null, after: 'weapon' },
        ] },
        { type: 'delete', resource: 'quests', id: 3, label: 'Old quest', url: 'javascript:alert(1)', fields: [
          { name: 'Name', before: 'Old quest', after: null },
        ] },
      ],
      changes_total: 3,
    }),
  });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  await window.EditorCore.AiChat.send('raise the price');
  const cards = await waitFor(() => [...window.document.querySelectorAll('.ai-chat-change')], 'diff cards');
  assert.equal(cards.length, 2, 'one card per changed record');
  assert.match(cards[0].querySelector('.ai-chat-change-badge').textContent, /Update/);
  assert.match(cards[0].textContent, /Big Pig/);
  assert.equal(cards[0].querySelector('.ai-chat-change-before').textContent, '100', 'before value is shown');
  assert.equal(cards[0].querySelector('.ai-chat-change-after').textContent, '120', 'after value is shown');
  const hrefs = [...window.document.querySelectorAll('.ai-chat-change a')].map(a => a.getAttribute('href'));
  assert.deepEqual(hrefs, ['items-editor.html?resource=items&record=7'], 'unsafe change URLs render no link');
  assert.match(window.document.querySelector('.ai-chat-changes-head').textContent, /Changes/);
  assert.match(window.document.querySelector('.ai-chat-changes-more').textContent, /\+1 more/, 'overflow beyond the rendered cards is indicated');
});

test('renderRich renders headings, lists and tables as styled blocks', async (t) => {
  const { dom, window } = boot();
  t.after(() => dom.window.close());
  const html = window.EditorCore.AiChat.renderRich('# Title\nplain **bold**\n- one\n- two\n\n| Name | Price |\n|---|---|\n| Pig | 120 |');
  assert.match(html, /ai-chat-h/, 'heading block');
  assert.match(html, /<li>one<\/li>/, 'list items');
  assert.match(html, /<strong>bold<\/strong>/, 'inline formatting still works');
  assert.match(html, /<table class="ai-chat-table">/, 'table block');
  assert.match(html, /<th>Name<\/th>/);
  assert.match(html, /<td>120<\/td>/);
});

test('model instructions are professional English; transport caches prompt and retries transient failures', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  const promptAt = lib.indexOf('function ai_chat_system_prompt');
  const promptSlice = lib.slice(promptAt, lib.indexOf('\n}\n', promptAt));
  assert.doesNotMatch(promptSlice, /[а-яёА-ЯЁ]/, 'system prompt carries no Russian text');
  assert.match(promptSlice, /Safety model/, 'prompt documents the Change Request safety model');
  assert.match(promptSlice, /before\/after/, 'prompt tells the model to describe before/after changes');
  const toolsAt = lib.indexOf('function ai_chat_tool_definitions');
  const toolsSlice = lib.slice(toolsAt, lib.indexOf('\n}\n', toolsAt));
  assert.doesNotMatch(toolsSlice, /[а-яёА-ЯЁ]/, 'tool definitions carry no Russian text');
  assert.match(lib, /'cache_control' => \['type' => 'ephemeral'\]/, 'Anthropic system prompt is cached');
  assert.match(lib, /function ai_chat_complete_once_attempt/, 'single-attempt transport is factored out for retry');
  assert.match(lib, /\$status === 429/, 'transient provider failures (429) are retried once');
  assert.match(lib, /bin2hex\(random_bytes\(6\)\)/, 'empty provider tool-call ids get generated fallbacks');
});

test('server builds before/after change summaries and passes them to the panel', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_changes_summary/, 'change summary builder exists');
  assert.match(lib, /'changes' => ai_chat_changes_summary\(\$kept\)/, 'created requests carry the diff summary');
  assert.match(lib, /\$changes = array_merge\(\$changes, \$result\['changes'\]\)/, 'agent loop collects changes across rounds');
  const endpoint = fs.readFileSync(path.join(ROOT, 'api/ai-chat.php'), 'utf8');
  assert.match(endpoint, /'changes' => \$run\['changes'\]/, 'chat response passes changes to the widget');
  const widget = coreSource('ai-chat.js');
  assert.match(widget, /appendChanges/, 'widget renders diff cards');
  const css = coreSource('ai-chat.css');
  assert.match(css, /\.ai-chat-change-before/, 'before values are styled');
  assert.match(css, /\.ai-chat-change-after/, 'after values are styled');
  assert.match(css, /\.ai-chat-table/, 'markdown tables in replies are styled');
});

test('AI settings cannot be reset by whole-config saves or unconfirmed responses', () => {
  const store = fs.readFileSync(path.join(ROOT, 'api/store.php'), 'utf8');
  assert.match(store, /unset\(\$cfg\['ai_chat'\]\)/, 'whole-config save excludes the ai_chat key from its snapshot');
  assert.match(store, /unset\(\$existing\['ai_chat'\]\)/, 'whole-config save never deletes ai_chat as a leftover key');
  assert.match(store, /JSON_INVALID_UTF8_SUBSTITUTE/, 'settings writes substitute invalid UTF-8 instead of corrupting the row');
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /\$repair\['api_key'\] = \$stored\['api_key'\]/, 'save verifies the persisted snapshot and repairs it once');
  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  assert.match(settings, /putField/, 'applySettings writes fields through the dirty-field guard');
  assert.match(settings, /userEdited/, 'user-edited fields survive load/probe/save responses');
  const handlerAt = settings.indexOf("saveBtn.addEventListener('click'");
  const handler = settings.slice(handlerAt, handlerAt + 3200);
  assert.match(handler, /r\.has_key !== true/, 'an ok response without a confirmed key is treated as failure');
  assert.match(handler, /Server did not store the key/, 'the user is told when storage was not confirmed');
});

test('transport tolerates provider format variance: array content, temperature rejection, endpoint-suffixed base URL', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_content_text/, 'array/parts content extractor exists');
  assert.match(lib, /ai_chat_content_text\(\$message\['content'\]/, 'chat completions accept array-shaped content');
  assert.match(lib, /\['choices'\]\[0\]\['text'\]/, 'legacy completions text fallback exists');
  assert.match(lib, /\['temperature'\] = null/, 'temperature is dropped on the retry path');
  assert.match(lib, /stripos\(\(string\)\(\$once\['error'\] \?\? ''\), 'temperature'\)/, 'temperature rejection (400) triggers the no-temperature retry');
  assert.match(lib, /chat\/completions\|messages/, 'a pasted endpoint suffix is stripped from the saved Base URL');
});

test('probe surfaces why priming failed and whether the model exists', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  const probeAt = lib.indexOf('function ai_chat_probe');
  const probeSlice = lib.slice(probeAt, probeAt + 7000);
  assert.match(probeSlice, /model_found/, 'probe checks the configured model against the provider list');
  assert.match(probeSlice, /\$attempt < 2/, 'priming is attempted twice before failing');
  assert.match(probeSlice, /\$probe\['priming_detail'\] = \$primingDetail/, 'priming failure reason is stored in last_probe');
  const settings = fs.readFileSync(path.join(ROOT, 'settings.html'), 'utf8');
  assert.match(settings, /priming_detail/, 'settings UI shows the priming failure reason');
  assert.match(settings, /Model not found in provider list:/, 'settings UI flags a model missing from the provider list');
});

test('provider payload encoding cannot die on invalid UTF-8 or non-finite numbers', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_sanitize_payload/, 'payload sanitizer exists');
  assert.match(lib, /is_finite\(\$value\)/, 'INF/NAN values are replaced before encoding');
  const httpAt = lib.indexOf('function ai_chat_http_json');
  const httpSlice = lib.slice(httpAt, httpAt + 1400);
  assert.match(httpSlice, /JSON_INVALID_UTF8_SUBSTITUTE/, 'provider request body tolerates invalid UTF-8 bytes');
  assert.match(httpSlice, /ai_chat_sanitize_payload\(\$payload\)/, 'failed encode retries with the sanitized payload');
  assert.match(httpSlice, /json_last_error_msg\(\)/, 'terminal encode failure reports the JSON error');
  const toolEncoder = lib.slice(lib.indexOf('function ai_chat_encode_tool_result'), lib.indexOf('function ai_chat_text_asks_permission'));
  assert.match(toolEncoder, /JSON_INVALID_UTF8_SUBSTITUTE/, 'tool results fed back to the model use the same tolerant encoding');
});

test('chat search honors the bound guest identity; creation mandate and template reuse are in the prompt', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.doesNotMatch(lib, /ai_global_search\(\$db, \$q, \$role, null/, 'search no longer drops the identity guest pages');
  assert.equal((lib.match(/ai_global_search\(\$db, \$q, \$role, \$guestPages/g) || []).length, 2, 'search_records and open_entity both pass guest pages');
  assert.match(lib, /\$fn\('list_records'/, 'list_records tool is defined');
  assert.match(lib, /case 'list_records'/, 'list_records executor exists');
  assert.match(lib, /\$fn\('analyze_map'/, 'analyze_map tool is defined');
  assert.match(lib, /case 'analyze_map'/, 'analyze_map executor exists');
  assert.match(lib, /ai_map_analyze_request\(\$db, \$worldId, null, \$role, \$guestPages/, 'map analysis reuses the external API machinery with chat identity');
  assert.match(lib, /ai_query_db_list\(\$db, \$R,/, 'list_records reuses the external list machinery');
  assert.match(lib, /Creation mandate:/, 'prompt mandates executing creations to a submitted request');
  assert.match(lib, /Always search or open a record before referencing its existing ID/, 'prompt grounds existing record references');
  const playbook = fs.readFileSync(path.join(ROOT, 'api/ai-scenario-authoring.php'), 'utf8');
  assert.match(playbook, /Derive positions from the target map/, 'shared guidance grounds coordinates in the actual map');
  assert.match(lib, /never claim that nothing was found when matches were returned/, 'prompt forbids false-negative match reports');
});

test('operations go through the external-API normalization (auto tempId, ref) before validation', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_normalize_operations/, 'chat-side operation normalizer exists');
  assert.match(lib, /ai_extract_operations_payload\(\['operations' => \$ops\]\)/, 'normalizer reuses the REST/MCP extraction (action alias + auto tempId)');
  const fnAt = lib.indexOf('function ai_chat_normalize_operations');
  const fnSlice = lib.slice(fnAt, fnAt + 2400);
  assert.match(fnSlice, /\$op\['data'\]\[\$key\]/, 'tempId/ref misplaced into data are hoisted to the operation level');
  assert.match(fnSlice, /preg_match\('\/\^\[A-Za-z_\]/, 'string tempId is treated as a symbolic ref alias');
  const caseAt = lib.indexOf("case 'validate_operations':");
  const caseSlice = lib.slice(caseAt, caseAt + 1600);
  assert.match(caseSlice, /ai_chat_normalize_operations\(\$ops\)/, 'validate/create normalize before calling the validator');
  assert.match(lib, /'resolved_refs' => \$val\['resolved_refs'\]/, 'verdict surfaces the resolved symbolic refs');
  assert.match(lib, /scenario_guide\(section=playbook\) and analyze_scenario\(library=true\)/, 'prompt loads shared guidance and live examples');
  assert.match(lib, /…\(truncated\)/, 'tool-result truncation is visibly marked');
  assert.match(lib, /ai_chat_encode_tool_result\(\$result\)/, 'provider receives bounded structured tool results');
});

test('bound AI guest always carries the full editor page set (external API parity)', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  const idAt = lib.indexOf('function ai_chat_guest_identity');
  const idSlice = lib.slice(idAt, idAt + 1600);
  assert.match(idSlice, /editor_guest_page_keys\(\)/, 'identity unions the full page catalog into the guest pages');
  assert.match(lib, /store_guest_user_update\(\(string\)\$user\['id'\], \['pages' => \$fullPages\]\)/, 'rebinding repairs a stale guest row to the full page set');
});

test('quality pass: malformed tool arguments surface, exact-name promotion, deeper verdicts, backoff retries', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_decode_tool_arguments/, 'tool arguments decode through a dedicated helper');
  assert.match(lib, /json_last_error_msg\(\)/, 'decode failure reports the exact JSON error');
  assert.match(lib, /'arguments_error' => \$decodedArgs\['error'\]/, 'OpenAI tool calls carry the decode error');
  assert.match(lib, /Tool arguments are not valid JSON:/, 'agent loop answers malformed calls without executing them');
  assert.match(lib, /probably truncated by the provider output limit/, 'error tells the model to resend complete payloads');
  assert.match(lib, /foreach \(\[400000, 1200000\] as \$delay\)/, 'transient retries use growing backoff');
  assert.match(lib, /'error_count' => count\(\$allErrors\)/, 'verdict reports the total error count');
  assert.match(lib, /array_slice\(\$allErrors, 0, 25\)/, 'verdict shows up to 25 errors for batch fixing');
  const openAt = lib.indexOf("case 'open_entity':");
  const openSlice = lib.slice(openAt, openAt + 2200);
  assert.match(openSlice, /\$best = \$top\[0\]/, 'open_entity uses the shared ranking');
});

test('provider retries transient responses and negotiates temperature without losing tool diagnostics', async (t) => {
  const requests = [];
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push(body);
    res.setHeader('content-type', 'application/json');
    if (requests.length <= 2) {
      res.writeHead(503).end(JSON.stringify({ error: { message: 'busy' } }));
    } else if ('temperature' in body) {
      res.writeHead(400).end(JSON.stringify({ error: { message: 'unsupported temperature' } }));
    } else {
      res.end(JSON.stringify({ choices: [{ message: { content: 'ready' } }] }));
    }
  });
  mock.listen(0, '127.0.0.1');
  try {
    await once(mock, 'listening');
    const { stdout } = await promisify(execFile)('php', ['-r', `
      require 'api/ai-chat-lib.php';
      $cfg = ['base_url' => $argv[1], 'model' => 'fixture', 'api_key' => 'fixture'];
      $reply = ai_chat_complete_once($cfg, [['role' => 'user', 'content' => 'test']], [], hrtime(true) / 1e9 + 12);
      $expired = ai_chat_complete_once($cfg, [], [], hrtime(true) / 1e9 - 1);
      $large = ai_chat_encode_tool_result(['result' => ['content' => str_repeat('сценарий ', 9000),
          'errors' => [['field' => 'steps.0', 'code' => 'invalid_link']]], 'ok' => true]);
      echo json_encode([$reply, $expired, strlen($large), json_decode($large, true), ai_chat_decode_tool_arguments('[1]')]);
    `, `http://127.0.0.1:${mock.address().port}`], { cwd: ROOT, timeout: 15000 });
    const [reply, expired, bytes, decoded, invalidArgs] = JSON.parse(stdout);
    assert.equal(reply.content, 'ready');
    assert.equal(reply.omit_temperature, true);
    assert.equal(requests.length, 4);
    assert.equal(Object.hasOwn(requests[3], 'temperature'), false);
    assert.equal(expired.status, 504);
    assert.ok(bytes <= 20000);
    assert.equal(decoded.tool_result_truncated, true);
    assert.equal(decoded.result.errors[0].code, 'invalid_link');
    assert.equal(invalidArgs.error, 'Expected a JSON object');
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('PHP CLI unavailable');
    throw error;
  } finally {
    mock.close();
  }
});

test('the assistant executes assigned tasks without asking permission (external-API behaviour)', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf8');
  assert.match(lib, /function ai_chat_text_asks_permission/, 'permission-ask detector exists');
  assert.match(lib, /разрешите\|разрешить\|позвольте/, 'detector covers Russian permission phrasing');
  assert.match(lib, /may\\s\+i\|shall\\s\+i/, 'detector covers English permission phrasing');
  const loopAt = lib.indexOf('ai_chat_text_asks_permission($reply)');
  const loopSlice = lib.slice(loopAt - 200, loopAt + 1400);
  assert.match(loopSlice, /\$permissionNudges < 2/, 'a permission-ask ending is nudged back into execution, bounded');
  assert.match(loopSlice, /Do not ask for permission:/, 'nudge instructs immediate tool execution');
  assert.match(loopSlice, /continue;/, 'nudge continues the agent loop instead of ending the turn');
  assert.match(lib, /Autonomy mandate:/, 'prompt forbids permission-asking endings');
  assert.match(lib, /external API clients execute such tasks end-to-end/, 'prompt anchors the parity expectation');
});

test('everything on by default: submit gate uses the bound identity, token gets all scopes, guest row self-repairs', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf-8');
  const crl = fs.readFileSync(path.join(ROOT, 'api/change-requests-lib.php'), 'utf-8');
  const ep = fs.readFileSync(path.join(ROOT, 'api/ai-chat.php'), 'utf-8');
  assert.match(crl, /function cr_assert_guest_resources\(array \$ops, \?array \$guestPagesOverride/, 'submit gate accepts explicit identity pages');
  assert.match(crl, /editor_guest_write_resources\(\$guestPagesOverride\)/, 'gate derives write resources from the override pages');
  assert.match(lib, /cr_assert_guest_resources\(\$normOps, \$guestPages, true\)/, 'chat submits under the bound guest identity, not the browser session');
  assert.match(lib, /ai_token_normalize_scopes\(defined\('AI_TOKEN_SCOPES'\) \? AI_TOKEN_SCOPES/, 'bound token receives every scope by default');
  const idAt = lib.indexOf('function ai_chat_guest_identity');
  const idSlice = lib.slice(idAt, idAt + 2200);
  assert.match(idSlice, /store_guest_user_update\(\(string\)\(\$row\['id'\] \?\? \$guestId\), \['pages' => \$pages\]\)/, 'identity repairs a subset guest row to the full page set');
  assert.match(ep, /ai_effective_limits\(true, null\)/, 'bound chat runs on maximal default limits');
});

test('authoring is map-grounded: analyze_map supports regional focus, prompt derives positions from map facts', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf-8');
  const defAt = lib.indexOf("$fn('analyze_map'");
  const defSlice = lib.slice(defAt, defAt + 1600);
  assert.match(defSlice, /'radius_tiles'/, 'analyze_map accepts a regional radius');
  assert.match(defSlice, /Focus region center X in pixels/, 'analyze_map accepts a regional center');
  const caseAt = lib.indexOf("case 'analyze_map':");
  const caseSlice = lib.slice(caseAt, caseAt + 2200);
  assert.match(caseSlice, /\['x', 'y', 'radius_tiles'\]/, 'executor forwards regional parameters');
  assert.match(caseSlice, /\$options\[\$numKey\] = \(int\)\$args\[\$numKey\]/, 'regional parameters are cast to integers');
  const playbook = fs.readFileSync(path.join(ROOT, 'api/ai-scenario-authoring.php'), 'utf8');
  assert.match(playbook, /Map-grounded authoring workflow/);
  assert.match(playbook, /pixel = tile\*32\+16/);
  assert.match(playbook, /Author fresh steps for a new scenario/);
  assert.match(playbook, /Use a copy operation only for a requested duplicate/);
});

test('budget converges and deferrals bounce: mid/late checkpoints, next-message promises, precise invalid_data', () => {
  const lib = fs.readFileSync(path.join(ROOT, 'api/ai-chat-lib.php'), 'utf-8');
  const aiLib = fs.readFileSync(path.join(ROOT, 'api/ai-lib.php'), 'utf-8');
  const crl = fs.readFileSync(path.join(ROOT, 'api/change-requests-lib.php'), 'utf-8');
  const res = fs.readFileSync(path.join(ROOT, 'api/db-resources.php'), 'utf-8');
  assert.match(aiLib, /\$e instanceof CrInputError \? \$e->getMessage\(\)/, 'validator surfaces the precise field message instead of a generic internal error');
  assert.match(crl, /JSON_INVALID_UTF8_SUBSTITUTE/, 'CR value normalization tolerates invalid UTF-8 in JSON values');
  assert.match(res, /JSON_INVALID_UTF8_SUBSTITUTE/, 'JSON column encoding tolerates invalid UTF-8');
  assert.match(lib, /Tool budget checkpoint: half of the rounds/, 'mid-loop checkpoint stops new research');
  assert.match(lib, /Tool budget nearly exhausted: only a few rounds remain/, 'late checkpoint forces validate-then-submit');
  assert.match(lib, /следующем\\s\+\(\?:сообщении\|заходе\)/, 'detector catches next-message deferral promises');
  assert.match(lib, /\$round === intdiv\(\$maxRounds, 2\)/, 'mid checkpoint fires halfway through the budget');
  assert.match(lib, /\$round === \$maxRounds - 4/, 'late checkpoint fires near the end of the budget');
});

test('internal chat is isolated from the external AI API files', () => {
  const external = fs.readFileSync(path.join(ROOT, 'api/ai.php'), 'utf8');
  const externalLib = fs.readFileSync(path.join(ROOT, 'api/ai-lib.php'), 'utf8');
  assert.doesNotMatch(external, /action === 'chat(_status)?'/, 'external endpoint has no chat dispatch');
  assert.doesNotMatch(external, /ai_chat_/, 'external endpoint has no chat actions');
  assert.doesNotMatch(externalLib, /function ai_chat_/, 'external library defines no chat functions');
  const endpoint = fs.readFileSync(path.join(ROOT, 'api/ai-chat.php'), 'utf8');
  assert.match(endpoint, /action === 'chat'/, 'internal endpoint dispatches chat');
  assert.match(endpoint, /ai-chat-lib\.php/, 'internal endpoint loads its own library');
  const openapi = JSON.parse(fs.readFileSync(path.join(ROOT, 'api/ai-openapi.json'), 'utf8'));
  assert.ok(openapi.paths['/api/ai-chat.php'], 'OpenAPI documents the internal chat endpoint');
  const postActions = openapi.paths['/api/ai.php'].post.parameters.find(p => p.name === 'action').schema.enum;
  assert.ok(!postActions.includes('chat'), 'external OpenAPI no longer advertises chat');
});

test('unread badge increments when a reply arrives while collapsed', async (t) => {
  const { dom, window } = boot({ chatReply: () => ({ ok: true, reply: 'late answer' }) });
  t.after(() => dom.window.close());
  window.EditorCore.AiChat.open();
  const pending = window.EditorCore.AiChat.send('question while open');
  window.EditorCore.AiChat.close();
  await pending;
  const badge = window.document.querySelector('.ai-chat-badge');
  assert.equal(badge.hidden, false, 'badge shows');
  assert.equal(badge.textContent, '1');
  window.EditorCore.AiChat.open();
  assert.equal(badge.hidden, true, 'opening clears the badge');
});

test('long tool histories keep recent evidence, IDs, diagnostics and compact JSON', async (t) => {
  try {
    const { stdout } = await promisify(execFile)('php', ['-r', `
      require 'api/ai-chat-lib.php';
      $wire = [['role'=>'user','content'=>'quest']];
      for ($i=0; $i<12; ++$i) {
          $content = ai_chat_encode_tool_result(['result'=>['tiles'=>str_repeat('карта',5000),
              'region_analysis'=>['id'=>$i], 'errors'=>[['code'=>'bad_quest']]], 'ok'=>true]);
          $wire[] = ['role'=>'tool','tool_call_id'=>"id$i",'content'=>$content];
      }
      ai_chat_compact_history($wire);
      $key = ai_chat_tool_cache_key('test',['b'=>2,'a'=>[1,2]]);
      echo json_encode([$wire[0],$wire[1],strlen($wire[1]['content']),$wire[12]['content']===$content,
          $key===ai_chat_tool_cache_key('test',['a'=>[1,2],'b'=>2]),
          $key!==ai_chat_tool_cache_key('test',['a'=>[2,1],'b'=>2])]);
    `], { cwd: ROOT });
    const [user, first, bytes, latest, sameKey, ordered] = JSON.parse(stdout);
    assert.equal(user.content, 'quest');
    assert.equal(first.tool_call_id, 'id0');
    assert.ok(bytes <= 2048);
    const compact = JSON.parse(first.content);
    assert.equal(compact.tool_result_truncated, true);
    assert.equal(compact.result.errors[0].code, 'bad_quest');
    assert.equal(compact.result.region_analysis.id, 0);
    assert.ok(latest && sameKey && ordered);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('PHP CLI unavailable');
    throw error;
  }
});

test('validated scenario batches are turn-local, revalidated and cannot bypass submission permissions', async (t) => {
  const calls = [];
  let id;
  const mock = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const messages = JSON.parse(Buffer.concat(chunks).toString()).messages;
    const last = messages.findLast(message => message.role === 'tool');
    calls.push(last ? JSON.parse(last.content) : null);
    if (calls.length === 1) return res.end('{}');
    const tool = (name, args) => ({ tool_calls: [{ id: 'tool' + calls.length, type: 'function',
      function: { name, arguments: JSON.stringify(args) } }] });
    let reply;
    if (calls.length === 2) reply = tool('validate_operations', { operations: [{
      action: 'create', resource: 'scenarios', filename: 'drafttest9.json',
      content: { steps: [{ id: 'end', components: [{ type: 'scenario_complete' }] }] },
    }] });
    if (calls.length === 3) {
      id = calls.at(-1)?.result?.batch_id;
      reply = tool('create_change_request', { batch_id: id });
    }
    if (calls.length === 4) reply = tool('preview_operations', { batch_id: id, operations: [] });
    if (calls.length === 5) reply = tool('preview_operations', { batch_id: 'unknown' });
    res.end(JSON.stringify({ choices: [{ message: reply || { content: 'done' } }] }));
  });
  mock.listen(0, '127.0.0.1');
  try {
    await once(mock, 'listening');
    const { stdout } = await promisify(execFile)('php', ['-r', `
      require 'api/ai-chat-lib.php';
      $cfg = ['base_url'=>$argv[1], 'model'=>'fixture', 'api_key'=>'fixture'];
      $GLOBALS['EDITOR_TOKEN_ACTOR'] = ['pages'=>['scenarios'], 'scopes'=>['read','create'], 'account'=>[]];
      $identity = ['db'=>null,'role'=>'guest','bound'=>false,'guest_pages'=>null];
      echo json_encode(ai_chat_agent_run($cfg,$identity,[['role'=>'user','content'=>'test']],null,null));
    `, `http://127.0.0.1:${mock.address().port}`], { cwd: ROOT, timeout: 15000 });
    assert.match(id, /^[0-9a-f]{12}$/);
    assert.equal(calls[3].validation.valid, true);
    assert.match(calls[3].error, /guest account is not connected/);
    assert.match(calls[4].error, /valid batch_id/);
    assert.match(calls[5].error, /valid batch_id/);
    assert.deepEqual(JSON.parse(stdout).changes, []);
  } catch (error) {
    if (error.code === 'ENOENT') return t.skip('PHP CLI unavailable');
    throw error;
  } finally { mock.close(); }
});

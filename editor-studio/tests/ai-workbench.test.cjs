'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');

const read = file => fs.readFileSync(path.resolve(__dirname, '..', file), 'utf8');
const tick = () => new Promise(resolve => setImmediate(resolve));

test('CR workbench previews with scoped authorization and requires a fresh review after edits', async () => {
  const page = read('ai/index.php').match(/<section[^>]*id="ai-workbench">[\s\S]*?<\/section>/)[0];
  const {window} = new JSDOM(page, {runScripts: 'outside-only', url: 'https://studio.example/studio/ai'});
  try {
    const calls = [];
    const hash = 'a'.repeat(64);
    window.TextEncoder = TextEncoder;
    window.fetch = async (url, options) => {
      const body = JSON.parse(options.body);
      calls.push({url, options, body});
      if (url.endsWith('preview')) {
        return {ok: true, json: async () => ({
          ok: true, preview_hash: hash, requires_confirmation: true,
          submission: {allowed: true, missing_scopes: []},
          analysis: {summary: {create: 1, update: 0, delete: 0}, operations: [], errors: []},
          batch: {has_submittable_changes: true, counts_by_resource: {}},
          placement_maps: {}, resolved_refs: {}, dangerous_actions: [], warnings: [],
        })};
      }
      if (calls.filter(call => call.url.endsWith('propose')).length === 1) throw Error('Connection interrupted');
      return {ok: false, json: async () => ({ok: false, code: 'preview_changed', error: 'Preview expired'})};
    };
    window.eval(read('ai/workbench.js'));
    const get = name => window.document.getElementById('ai-' + name);
    const set = (name, value) => {
      const field = get(name);
      field.value = value;
      field.dispatchEvent(new window.Event('input', {bubbles: true}));
    };
    set('token-input', 'esai_test_key');
    set('operations', '[{"type":"create","resource":"items","data":{"Name":"New item"}}]');
    set('message', 'New content package');
    get('preview').click();
    await tick();
    assert.equal(calls[0].url, '/studio/api/ai.php?action=preview');
    assert.equal(calls[0].options.credentials, 'omit');
    assert.equal(calls[0].options.headers.Authorization, 'Bearer esai_test_key');
    assert.equal(get('submit').disabled, true);
    get('confirm').click();
    assert.equal(get('submit').disabled, false);
    get('submit').click();
    await tick();
    get('submit').click();
    await tick();
    assert.equal(calls[1].body.preview_hash, hash);
    assert.deepEqual(calls[1].body.operations, calls[0].body.operations);
    assert.equal(calls[1].body.idempotency_key, calls[2].body.idempotency_key);
    assert.equal(get('submit').disabled, true);
    assert.equal(get('review-status').textContent, 'Preview expired');
    get('preview').click();
    await tick();
    get('confirm').click();
    set('operations', '[]');
    assert.equal(get('submit').disabled, true);
  } finally {
    window.close();
  }
});

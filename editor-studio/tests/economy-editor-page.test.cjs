const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

function modelDocument(version = 1) {
  return {
    meta: { version, name: `v${version}-baseline`, note: 'Initial baseline' },
    currency: { gold_item_id: 1 },
    value: {
      tier_map: { Currency: '0', Usable: '1', Equipment: '2', Module: '4' },
      tier_base: { 0: 7, 1: 60, 2: 370, 3: 1300, 4: 3300, 5: 80000 },
      attr_weight: { DMG: 1, HP: 0.8, MP: 0.6, Armor: 1.2 },
      sell_factor: 0.35,
    },
    curves: {
      income_per_hour: { level: [1, 10, 30, 60, 100], value: [120, 900, 4200, 15000, 40000] },
      gold_hold: { level: [1, 10, 30, 60, 100], value: [300, 2500, 20000, 90000, 300000] },
    },
    shares: {
      faucets: { quest: 0.35, sell: 0.35, auction: 0.10, other: 0.20 },
      sinks: { shop: 0.40, upgrade: 0.25, craft: 0.20, death: 0.15 },
    },
    tolerance_pct: 15,
  };
}

function row(id, version, active = 0) {
  return {
    ID: id,
    Version: version,
    Name: `v${version}`,
    Doc: modelDocument(version),
    Note: '',
    Active: active,
    UpdatedAt: `2026-01-0${id} 00:00:00`,
  };
}

async function harness({ role = 'admin', rows = [row(1, 1, 1)], items = [], submit, failListRefresh = false } = {}) {
  const dom = new JSDOM(read('economy-editor.html'), {
    url: 'https://studio.test/economy-editor.html',
    runScripts: 'outside-only',
  });
  const w = dom.window;
  const storage = new Map();
  const calls = { create: [], update: [], submit: [], list: [] };
  const submitHandler = submit || (async () => ({ ok: true, request: { id: 'CR-20260101-000000-abcdef' } }));
  w.EditorCore = {
    utils: {
      cloneData: (value) => value == null ? value : JSON.parse(JSON.stringify(value)),
      uuid: () => '12345678-1234-1234-1234-123456789012',
    },
    Page: {
      t: (text, vars = []) => String(text).replace(/\{(\d+)\}/g, (_, index) => vars[index] ?? `{${index}}`),
      fmtDate: () => 'date',
      locale: () => 'en-US',
      storage: {
        readText: (key, fallback) => storage.has(key) ? storage.get(key) : fallback,
        writeText: (key, value) => storage.set(key, String(value)),
        remove: (key) => storage.delete(key),
      },
      confirmDiscard: async () => true,
      confirm: async () => true,
      toast: () => {},
    },
    Dirty: {
      createPage: () => ({ isDirty: () => false, setClean() {}, markDirty() {} }),
      bindShellStatus() {},
    },
    Guest: {
      TEMP_ID_BASE: 2000000000,
      ready: async () => role,
      account: () => role === 'guest' ? { id: 'g1234567', name: 'Guest User' } : null,
      accountLabel: () => role === 'guest' ? 'Guest User' : 'Admin',
      accountId: () => role === 'guest' ? 'g1234567' : '',
      loadConfig: async () => {},
      config: () => ({ limits: { nickname: { min: 2, max: 32 }, message: { min: 10, max: 2000 } } }),
    },
    DBCrud: {
      list: async (resource) => {
        calls.list.push(resource);
        const modelLoads = calls.list.filter((name) => name === 'economy_model').length;
        if (resource === 'economy_model' && failListRefresh && modelLoads > 1) {
          throw new Error('Refresh failed');
        }
        return { ok: true, rows: resource === 'items' ? items : rows };
      },
      create: async (resource, data) => {
        calls.create.push({ resource, data });
        return { ok: true, id: 99 };
      },
      update: async (resource, id, data) => {
        calls.update.push({ resource, id, data });
        return { ok: true };
      },
    },
    Http: {
      json: async (url, options) => {
        const body = options?.body;
        calls.submit.push({ url, body });
        return submitHandler(body, calls.submit.length);
      },
    },
  };
  w.eval(read('editor-core/economy-model.js'));
  w.eval(read('editor-core/economy-editor.js'));
  await w.EditorCore.EconomyEditor.mount();
  await tick();
  return { dom, w, doc: w.document, calls, storage };
}

test('economy page: an empty model table has a usable empty state', async () => {
  const { dom, doc } = await harness({ rows: [] });
  try {
    assert.equal(doc.getElementById('economy-empty').hidden, false);
    assert.equal(doc.getElementById('economy-view').hidden, true);
    assert.equal(doc.getElementById('economy-form').hidden, true);
    doc.getElementById('economy-create-first').click();
    await tick();
    assert.equal(doc.getElementById('economy-form').hidden, false);
    assert.match(doc.getElementById('economy-json').value, /"version": 1/);
  } finally { dom.window.close(); }
});

test('economy page: invalid JSON model is rejected before any mutation', async () => {
  const { dom, doc, calls } = await harness();
  try {
    doc.getElementById('economy-edit').click();
    await tick();
    const document = modelDocument();
    document.extra = true;
    document.shares.sinks.shop = 0.9;
    doc.getElementById('economy-json').value = JSON.stringify(document);
    doc.getElementById('economy-save-update').click();
    await tick();
    assert.equal(calls.create.length, 0);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.submit.length, 0);
    const validation = doc.getElementById('economy-validation').textContent;
    assert.match(validation, /model\.extra/);
    assert.match(validation, /shares\.sinks/);
  } finally { dom.window.close(); }
});

test('economy page: administrator save-as creates version N+1 directly', async () => {
  const { dom, doc, calls } = await harness({ rows: [row(1, 1, 1), row(2, 4, 0)] });
  try {
    doc.getElementById('economy-view-new').click();
    await tick();
    doc.getElementById('economy-save-new').click();
    await tick();
    assert.equal(calls.create.length, 1);
    assert.equal(calls.update.length, 0);
    const created = calls.create[0];
    assert.equal(created.resource, 'economy_model');
    assert.equal(created.data.Version, 5);
    assert.equal(created.data.Doc.meta.version, 5);
    assert.equal(created.data.Active, 0);
  } finally { dom.window.close(); }
});

test('economy page: an unknown role cannot start a direct write', async () => {
  const { dom, doc, calls } = await harness({ role: null });
  try {
    assert.equal(doc.getElementById('economy-create-first').disabled, true);
    doc.getElementById('economy-create-first').click();
    await tick();
    assert.equal(doc.getElementById('economy-form').hidden, true);
    assert.equal(calls.create.length, 0);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.submit.length, 0);
  } finally { dom.window.close(); }
});

test('economy page: a successful save stays successful if the follow-up refresh fails', async () => {
  const { dom, doc, calls } = await harness({ failListRefresh: true });
  try {
    doc.getElementById('economy-edit').click();
    await tick();
    doc.getElementById('economy-save-update').click();
    await tick();
    assert.equal(calls.update.length, 1);
    assert.match(doc.getElementById('economy-status').textContent, /Model saved/);
    assert.match(doc.getElementById('economy-status').textContent, /could not be refreshed/);
  } finally { dom.window.close(); }
});

test('economy page: guest retry keeps idempotency key and never calls direct CRUD writes', async () => {
  let attempt = 0;
  const { dom, doc, calls } = await harness({
    role: 'guest',
    submit: async () => {
      attempt += 1;
      return attempt === 1
        ? { ok: false, error: 'Network lost' }
        : { ok: true, request: { id: 'CR-20260101-000000-abcdef' } };
    },
  });
  try {
    doc.getElementById('economy-edit').click();
    await tick();
    doc.getElementById('economy-save-update').click();
    await tick();
    assert.equal(calls.submit.length, 1);
    assert.equal(doc.getElementById('economy-form').hidden, false);
    doc.getElementById('economy-save-update').click();
    await tick();
    assert.equal(calls.submit.length, 2);
    assert.equal(calls.update.length, 0);
    assert.equal(calls.create.length, 0);
    const first = calls.submit[0].body;
    const second = calls.submit[1].body;
    assert.equal(first.idempotency_key, second.idempotency_key);
    assert.ok(first.idempotency_key.length >= 16);
    assert.equal(first.message, 'Update economy model version 1');
    assert.equal(first.operations[0].resource, 'economy_model');
    assert.ok(first.operations[0].expected_before);
    assert.match(doc.getElementById('economy-status').textContent, /CR-20260101-000000-abcdef/);
  } finally { dom.window.close(); }
});

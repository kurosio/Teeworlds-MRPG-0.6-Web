const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.join(__dirname, '..');
const read = (name) => fs.readFileSync(path.join(root, name), 'utf8');

test('W1 registers all three economy resources with the server columns', () => {
  const source = read('api/db-resources.php');
  for (const [resource, table] of [
    ['economy_model', 'tw_economy_model'],
    ['economy_ledger', 'tw_economy_ledger'],
    ['economy_daily', 'tw_economy_daily'],
  ]) {
    assert.ok(source.includes(`'${resource}' => [`), resource);
    assert.ok(source.includes(`'table' => '${table}'`), table);
  }
  assert.match(source, /'economy_model'[\s\S]*?'columns' => \['Version', 'Name', 'Doc', 'Note', 'Active', 'UpdatedAt'\]/);
  assert.match(source, /'economy_model'[\s\S]*?'json' => \['Doc'\]/);
  assert.match(source, /'economy_model'[\s\S]*?'guest' => true/);
});

test('W1 guest catalog allows model proposals but not ledger or daily writes', () => {
  const source = read('api/db-core.php');
  assert.match(source, /'economy'\s*=> \['title' => 'Экономика'[^\n]+'write' => \['economy_model'\][^\n]+'read' => \['economy_model', 'economy_ledger', 'economy_daily', 'items'\]/);
});

test('W1 ledger and daily resources are explicitly read-only on server mutation paths', () => {
  const resources = read('api/db-resources.php');
  for (const resource of ['economy_ledger', 'economy_daily']) {
    const start = resources.indexOf(`'${resource}' => [`);
    const end = resources.indexOf('\n        ],', start);
    assert.ok(start > 0 && end > start, resource);
    assert.match(resources.slice(start, end), /'readonly'\s*=>\s*true/);
  }
  const modelStart = resources.indexOf("'economy_model' => [");
  const modelEnd = resources.indexOf('\n        ],', modelStart);
  assert.doesNotMatch(resources.slice(modelStart, modelEnd), /'readonly'\s*=>\s*true/);
  assert.match(read('api/db-crud.php'), /resource_read_only/);
  assert.match(read('api/change-requests-lib.php'), /resource_read_only/);
  assert.match(read('api/ai-lib.php'), /readonly/);
  assert.match(read('api/db-sync.php'), /sync_read_only_tables/);
});

test('W1 manifest and page expose model, data and charts tabs', () => {
  const manifest = read('studio.manifest.js');
  assert.match(manifest, /key: 'economy'/);
  assert.match(manifest, /src: 'economy-editor\.html'/);
  const html = read('economy-editor.html');
  for (const tab of ['model', 'data', 'charts']) {
    assert.ok(html.includes(`data-economy-tab="${tab}"`));
    assert.ok(html.includes(`id="economy-panel-${tab}"`));
  }
  assert.ok(html.includes('editor-core/economy-model.js'));
  assert.ok(html.includes('editor-core/economy-editor.js'));
  assert.ok(html.includes('editor-core/economy-editor.css'));
});

test('W1 guest save uses a reviewed request with an idempotency key', () => {
  const source = read('editor-core/economy-editor.js');
  assert.ok(source.includes("api/change-requests.php?action=submit"));
  assert.ok(source.includes('idempotency_key'));
  assert.ok(source.includes('expected_before'));
  assert.ok(source.includes("resource: 'economy_model'"));
  assert.ok(source.includes('Could not create the change request.'));
  // The guest branch must not call the direct CRUD mutation methods.
  const guestBranch = source.slice(source.indexOf('if (isGuest()) {', source.indexOf('const save =')), source.indexOf('} else if (mode ===', source.indexOf('const save =')));
  assert.ok(guestBranch.includes('submitGuest'));
  assert.ok(!guestBranch.includes('DBCrud.update'));
  assert.ok(!guestBranch.includes('DBCrud.create'));
});

test('W1 layout has phone breakpoints, touch targets and a scrollable JSON editor', () => {
  const css = read('editor-core/economy-editor.css');
  assert.match(css, /@media \(max-width: 900px\)/);
  assert.match(css, /@media \(max-width: 600px\)/);
  assert.match(css, /@media \(pointer: coarse\)/);
  assert.match(css, /\.economy-json-input\s*\{[^}]*overflow: auto;/s);
  assert.match(css, /@media \(pointer: coarse\)[\s\S]*?font-size: 16px/);
  const html = read('economy-editor.html');
  assert.ok(!/style="[^"]*(?:width|height|min-width|max-height)\s*:\s*\d+px/.test(html));
});

test('W1 history links every economy resource to the economy tab', () => {
  const source = read('editor-core/db-history.js');
  for (const resource of ['economy_model', 'economy_ledger', 'economy_daily']) {
    assert.match(source, new RegExp(`${resource}: 'economy'`));
  }
  const window = { addEventListener() {}, dispatchEvent() {} };
  const context = vm.createContext({ window, console, setTimeout, clearTimeout });
  vm.runInContext(read('studio.manifest.js'), context);
  vm.runInContext(read('editor-core/db-history.js'), context);
  for (const resource of ['economy_model', 'economy_ledger', 'economy_daily']) {
    assert.equal(context.window.EditorCore.DbHistory.editorPage({ resource }), 'economy-editor.html');
  }
});

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const { JSDOM } = require('jsdom');
const read = file => fs.readFileSync(`${__dirname}/../${file}`, 'utf8');

test('Eidolon is selected by equipment type and preserves other Data on save', () => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  let form;
  window.EditorCore = {
    bootstrapEditor: () => ({}), Dirty: { createPage: () => ({}) },
    DbEditor: { mount: (_, config) => { form = config; } },
    utils: { parseStringList: () => [], stringifyStringList: () => '', toNullableInt: Number, toPositiveInt: Number },
  };
  const page = read('items-editor.html');
  window.eval(page.slice(page.indexOf('const { fieldRenderOptions }'), page.indexOf('});', page.indexOf('emptySubtitle:')) + 3));
  const row = { Group: 'Equipment', Type: 'Equip eidolon', Data: { extra: 4, eidolon: { bot_id: 2, story: 'Sea' } } };
  const model = form.rowToModel(row);
  assert.equal(model.DataEditorType, 'eidolon');
  assert.equal(model.DataEidolonBotID, 2);
  assert.equal(model.DataEidolonStory, 'Sea');
  model.DataEidolonBotID = 5;
  model.DataEidolonStory = '🌊'.repeat(600);
  assert.equal(form.validateModel(model), '');
  const data = form.modelToPayload(model).Data;
  assert.equal(data.extra, 4);
  assert.equal(data.eidolon.bot_id, 5);
  assert.equal(data.eidolon.story, model.DataEidolonStory);
  model.DataEidolonStory += 'a';
  assert.ok(form.validateModel(model));
  model.Type = 'Equip gun';
  form.rerenderOnChange(model, { path: 'Type' });
  assert.notEqual(model.DataEditorType, 'eidolon');
  model.Type = 'Equip eidolon';
  form.rerenderOnChange(model, { path: 'Type' });
  assert.equal(model.DataEditorType, 'eidolon');
  window.close();
});

test('preview renders the selected skin safely and counts Unicode characters', async () => {
  const { window } = new JSDOM('', { runScripts: 'outside-only' });
  const { document } = window;
  window.EditorCore = {
    DB: { getOne: async (resource, id) => ({ item: { label: '<b>' + resource + id, JsonTeeInfo: { name: 'sea' } } }) },
    utils: { parseSkinInfo: x => x, getSkinsApi: async () => 'https://example.org/', renderSkinApiUrl: (api, skin) => api + skin.name },
  };
  window.eval(read('editor-core/forms/bot-preview.js'));
  document.body.innerHTML = '<mrpg-bot-preview data-id="5"></mrpg-bot-preview><textarea>🌊</textarea><mrpg-character-count data-limit="1"></mrpg-character-count>';
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(document.querySelector('img').src, 'https://example.org/sea');
  assert.equal(document.querySelector('strong').textContent, '<b>bots5');
  const count = document.querySelector('mrpg-character-count');
  assert.equal(count.textContent, '1 / 1');
  const field = document.querySelector('textarea');
  field.value += 'a';
  field.dispatchEvent(new window.Event('input'));
  assert.ok(count.classList.contains('is-over'));
  window.close();
});

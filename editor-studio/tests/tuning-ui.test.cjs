'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');

const read = file => fs.readFileSync(path.resolve(__dirname,'..',file),'utf8');

async function load(role) {
  const {window} = new JSDOM(read('tuning.html'), {runScripts:'outside-only'});
  const calls = [];
  window.EditorCore = {Http:{json:async (url,options) => {
    calls.push({url,options});
    if (url.includes('auth.php')) return {ok:true,role};
    if (url.includes('action=report')) return {ok:true,hash:'abc123',cells:[],stale:true};
    if (url.includes('action=submit')) return {ok:true};
    return {ok:true,rows:[{ID:1,Name:'ctx.ttk',Title:'Time',Section:'ctx',Type:'map',
      Value:'{"map":12,"dungeon":8}',Min:1,Max:600,Units:'seconds'}]};
  }}};
  window.prompt = () => 'Raise dungeon TTK by one second';
  window.eval(read('editor-core/tuning.js'));
  await new Promise(resolve=>setImmediate(resolve));
  return {window,document:window.document,calls};
}

test('tuning guest sees cells, no write or structure buttons', async () => {
  const {window,document} = await load('guest');
  assert.equal(document.querySelectorAll('nav button').length,4);
  assert.equal(document.querySelectorAll('main input:disabled').length,2);
  assert.equal(document.querySelectorAll('main button').length,0);
  assert.ok(document.querySelector('a').hidden);
  window.close();
});

test('one cell change preserves sibling values and uses a pending request', async () => {
  const {window,document,calls} = await load('admin');
  const dungeon = document.querySelectorAll('main input')[1];
  dungeon.value='9';
  dungeon.dispatchEvent(new window.Event('input'));
  const buttons = [...document.querySelectorAll('main button')];
  buttons.find(b=>b.textContent==='Request').click();
  await new Promise(resolve=>setImmediate(resolve));
  const posts = calls.filter(r=>r.options?.method==='POST');
  assert.equal(posts.length,1);
  assert.equal(posts[0].url,'api/change-requests.php?action=submit');
  const [op] = posts[0].options.body.operations;
  assert.equal(op.type,'update');
  assert.deepEqual(JSON.parse(op.data.Value),{map:12,dungeon:9});
  assert.deepEqual(Object.keys(op.data),['Value']);
  window.close();
});

test('report shows the current database hash before a snapshot exists', async () => {
  const {window,document,calls} = await load('admin');
  document.querySelector('nav button:last-child').click();
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(document.querySelector('main code').textContent.trim(),'abc123');
  assert.match(document.querySelector('main').textContent,/tuning_reload/);
  assert.ok(!calls.some(r=>r.options?.method==='POST'));
  window.close();
});

'use strict';

const {test} = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const {JSDOM} = require('jsdom');

const read = file => fs.readFileSync(path.resolve(__dirname,'..',file),'utf8');

const tick = () => new Promise(resolve=>setImmediate(resolve));
function edit(el,value) {
  el.value=value;
  el.dispatchEvent(new el.ownerDocument.defaultView.Event('input',{bubbles:true}));
}

async function load(role,reply=()=>null) {
  const {window} = new JSDOM(read('tuning.html'), {runScripts:'outside-only'});
  const calls = [];
  window.EditorCore = {Http:{json:async (url,options) => {
    calls.push({url,options});
    const response=reply(url,options);
    if (response) return response;
    if (url.includes('action=preview')) return {ok:true,analysis:{errors:[],operations:[]}};
    if (url.endsWith('resource=balance')) return {ok:true,rows:[
      {ID:2,Name:'mobs.mode',Section:'mobs',Title:'Mode',Type:'enum',EnumValues:'["off","targets"]',Value:'"off"',Units:'abs'},
      {ID:3,Name:'verify.enabled',Section:'verify',Title:'Checks',Type:'bool',Value:'1',Units:'abs'}
    ]};
    if (url.includes('auth.php')) return {ok:true,role};
    if (url.includes('action=report')) return {ok:true,hash:'abc123',cells:[],stale:true};
    if (url.includes('action=submit')) return {ok:true};
    return {ok:true,rows:[{ID:1,Name:'ctx.ttk',Title:'Time',Section:'ctx',Type:'map',
      Value:'{"map":12,"dungeon":8}',Min:1,Max:600,Units:'seconds'}]};
  }}};
  window.HTMLDialogElement.prototype.showModal=function(){ this.open=true; };
  window.HTMLDialogElement.prototype.close=function(){ this.open=false; };
  window.eval(read('editor-core/tuning/tuning.js'));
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
  const dungeon = document.querySelectorAll('article .values input')[1];
  dungeon.value='9';
  dungeon.dispatchEvent(new window.Event('input'));
  document.querySelector('#review').click();
  await tick();
  assert.match(document.querySelector('#differences').textContent,/8 → 9/);
  assert.ok(document.querySelector('#submit').disabled);
  edit(document.querySelector('textarea'),'Raise dungeon TTK by one second');
  document.querySelector('#submit').click();
  document.querySelector('#submit').click();
  await tick();
  const posts = calls.filter(r=>r.url.endsWith('action=submit'));
  assert.equal(posts.length,1);
  assert.equal(dungeon.isConnected,false);
  assert.ok(document.querySelector('#review').disabled);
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

test('search, section filters and undo keep a draft across tabs', async () => {
  const {window,document,calls}=await load('admin');
  const get=selector=>document.querySelector(selector);
  edit(get('input[type=search]'),'unrelated');
  assert.ok(get('article').hidden);
  edit(get('input[type=search]'),'ctx.ttk');
  assert.ok(!get('article').hidden);
  edit(get('article input'),'13');
  get('nav button:nth-child(2)').click();
  await tick();
  edit(get('article select'),'targets');
  edit(document.querySelectorAll('article select')[1],'0');
  get('#review').click();
  await tick();
  const ops=calls.find(r=>r.url.endsWith('action=preview')).options.body.operations;
  assert.equal(ops.length,3);
  assert.equal(ops[0].resource,'economy');
  assert.equal(ops[1].data.Value,'"targets"');
  assert.equal(ops[2].data.Value,'0');
  get('#back').click();
  get('nav button').click();
  await tick();
  assert.equal(get('article input').value,'13');
  get('.filters button').click();
  get('.card-head button').click();
  assert.equal(get('article input').value,'12');
  assert.ok(get('article').hidden);
  assert.ok(get('#review').textContent.endsWith('2'));
  window.close();
});

test('out-of-range input and mixed limits are blocked before preview',async()=>{
  const {window,document,calls}=await load('admin');
  const get=selector=>document.querySelector(selector);
  const el=get('article input');
  assert.equal(el.min,'11');
  assert.equal(el.max,'13');
  for (const bad of ['14','','11.5']) {
    edit(el,bad);
    assert.ok(get('article.invalid'));
    get('#review').click();
    edit(get('textarea'),'Cannot submit this value');
    assert.ok(get('#submit').disabled);
    get('#back').click();
  }
  edit(el,'13');
  edit(get('details input'),'2');
  assert.match(get('.problem').textContent,/separately/);
  assert.ok(!calls.some(r=>r.options?.method==='POST'));
  window.close();
});

test('stale preview cannot overwrite a concurrently edited matrix',async()=>{
  const {window,document}=await load('admin',url=>url.includes('action=preview') && {
    ok:true,analysis:{errors:[],operations:[{index:0,changes:[{column:'Value',before:'{"map":12,"dungeon":7}'}]}]}
  });
  edit(document.querySelector('article input'),'13');
  document.querySelector('#review').click();
  await tick();
  edit(document.querySelector('textarea'),'Adjust map difficulty');
  assert.match(document.querySelector('#issue').textContent,/database/);
  assert.ok(document.querySelector('#submit').disabled);
  window.close();
});

test('slow report cannot replace settings after navigation',async()=>{
  let finish;
  const {window,document}=await load('guest',url=>url.includes('action=report') && new Promise(done=>{finish=done;}));
  document.querySelector('nav button:last-child').click();
  document.querySelector('nav button').click();
  finish({ok:true,cells:[],hash:'late',stale:true});
  await tick();
  assert.ok(document.querySelector('article'));
  assert.ok(document.querySelector('#review').hidden);
  window.close();
});

test('mob changes persist across selections and review jumps to the right mob',async()=>{
  const {window,document,calls}=await load('admin',url=>{
    if (url.endsWith('resource=balance')) return {ok:true,rows:[
      {ID:1,Name:'mobs.profiles',Section:'mobs',Type:'map',Units:'percent',Title:'Profiles',
        Value:'{"trash":[100,100],"boss":[400,70]}',Min:1,Max:1000}
    ]};
    if (url.endsWith('resource=bots_mobs')) return {ok:true,rows:[1,2].map(ID=>({ID,WorldID:1,BotID:ID,Scale:100}))};
  });
  const get=selector=>document.querySelector(selector);
  get('[data-resource=bots_mobs]').click();
  await tick();
  edit(get('.row input'),'125');
  get('main select').value='2';
  get('main select').onchange();
  assert.equal(get('.row input').value,'100');
  get('[data-resource=economy]').click();
  get('#review').click();
  await tick();
  const op=calls.find(r=>r.url.endsWith('action=preview')).options.body.operations[0];
  assert.equal(op.resource,'bots_mobs');
  assert.equal(op.id,1);
  assert.deepEqual({...op.data},{Scale:125});
  get('.diff button').click();
  await tick();
  assert.equal(get('main select').value,'1');
  assert.equal(get('.row input').value,'125');
  get('.row button:last-child').click();
  assert.ok(get('#review').disabled);
  window.close();
});

test('retry after an ambiguous network error reuses the submission key',async()=>{
  let first=true;
  const {window,document,calls}=await load('admin',url=>{
    if (url.endsWith('action=submit') && first) {
      first=false;
      return {ok:false,error:'Offline'};
    }
  });
  const get=selector=>document.querySelector(selector);
  edit(get('article input'),'13');
  get('#review').click();
  await tick();
  edit(get('textarea'),'Adjust map difficulty');
  get('#submit').click();
  await tick();
  assert.ok(get('dialog').open);
  assert.equal(get('#issue').textContent,'Offline');
  get('#submit').click();
  await tick();
  const keys=calls.filter(r=>r.url.endsWith('action=submit')).map(r=>r.options.body.idempotency_key);
  assert.match(keys[0],/^[a-f0-9]{32}$/);
  assert.equal(keys[0],keys[1]);
  assert.ok(!get('dialog').open);
  window.close();
});

test('report keeps the grid, metrics and comparisons readable',async()=>{
  const {window,document}=await load('admin',url=>url.includes('action=report') && {
    ok:true,hash:'abc',summary:{axes:{context:{map:{mean:0.1,spread:0}}}},
    cells:[{context:'map',level:60,gear:1,build:1,hp:100,dps:10,ttk:10,ttd:15,
      gold:10,threat:20,gold_per_hour:110,target:100,deviation:0.1,outside:true}]
  });
  document.querySelector('nav button:last-child').click();
  await tick();
  assert.equal(document.querySelector('.metric strong').textContent,'1 / 1');
  assert.equal(document.querySelectorAll('.plot .legend').length,3);
  assert.equal(document.querySelector('td').textContent,'60');
  window.close();
});

test('small integer settings can move by one storage unit', async () => {
  const addsRow = {ID:1,Name:'ctx.adds',Title:'Adds',Section:'ctx',Type:'map',
    Value:'{"map":2,"scenario":1}',Min:0,Max:20,Units:'items'};
  const {window,document} = await load('admin', url => {
    if (url.includes('resource=economy')) return {ok:true, rows:[addsRow]};
    if (url.endsWith('resource=balance')) return {ok:true, rows:[addsRow,
      {ID:2,Name:'verify.max_change',Section:'verify',Title:'Limit',Type:'int',Value:'15',Min:0,Max:100,Units:'percent'}
    ]};
  });
  const el = document.querySelector('article input');
  // 15% of 2 rounds to no integer step; the ±1 storage-unit floor keeps it editable.
  assert.equal(el.min,'1');
  assert.equal(el.max,'3');
  edit(el,'3');
  assert.ok(!document.querySelector('article').classList.contains('invalid'));
  assert.ok(document.querySelector('#review').textContent.endsWith('1'));
  edit(el,'4');
  assert.ok(document.querySelector('article').classList.contains('invalid'));
  window.close();
});

test('non-numeric verify.max_change falls back to the default limit', async () => {
  const {window,document} = await load('admin', url => {
    if (url.endsWith('resource=balance')) return {ok:true, rows:[
      {ID:1,Name:'ctx.ttk',Title:'Time',Section:'ctx',Type:'map',
        Value:'{"map":12,"dungeon":8}',Min:1,Max:600,Units:'seconds'},
      {ID:2,Name:'verify.max_change',Section:'verify',Title:'Limit',Type:'int',Value:'"broken"',Min:0,Max:100,Units:'percent'}
    ]};
  });
  const el = document.querySelector('article input');
  assert.equal(el.min,'11');
  assert.equal(el.max,'13');
  window.close();
});

test('report shows the solver note when no candidate is feasible', async () => {
  const {window,document} = await load('admin', url => {
    if (url.includes('action=report')) return {ok:true,hash:'abc',summary:{axes:{context:{}}},
      cells:[{context:'map',level:60,gear:1,build:1,hp:100,dps:10,ttk:10,ttd:15,
        gold:10,threat:20,gold_per_hour:110,target:100,deviation:0.1,outside:true}]};
    if (url.includes('action=solve')) return {ok:true,before:{gold_per_hour:110},candidates:[],
      note:'No feasible candidate: corridor_violations=12'};
  });
  document.querySelector('nav button:last-child').click();
  await tick();
  const button = [...document.querySelectorAll('button')].find(b => b.textContent.includes('What to change?'));
  button.click();
  await tick();
  await tick();
  assert.match(document.body.textContent, /corridor_violations=12/);
  window.close();
});

test('specific range messages and percent hint explain invalid edits', async () => {
  const {window,document} = await load('admin');
  const get = selector => document.querySelector(selector);
  const el = get('article input');
  const problem = () => get('article .problem').textContent;
  edit(el,'20');
  assert.match(problem(),/Above the allowed maximum/);
  edit(el,'1');
  assert.match(problem(),/Below the allowed minimum/);
  edit(el,'11.5');
  assert.match(problem(),/whole number/);
  edit(el,'');
  assert.match(problem(),/Enter a number/);
  edit(el,'13');
  assert.equal(get('article .problem').hidden,true);
  assert.match(get('article .values small:last-child').textContent,/\+8\.3%/);
  window.close();
});

test('slash focuses the settings search from anywhere outside inputs', async () => {
  const {window,document} = await load('admin');
  const search = document.querySelector('input[type=search]');
  document.body.dispatchEvent(new window.KeyboardEvent('keydown',{key:'/',bubbles:true}));
  assert.equal(document.activeElement,search);
  window.close();
});

test('report grid shows deviation, formats numbers and highlights outside rows', async () => {
  const {window,document} = await load('admin',url=>url.includes('action=report') && {
    ok:true,hash:'abc',summary:{axes:{context:{map:{mean:0.2534,spread:0.1},quest:{mean:-0.05,spread:0.02}}}},
    cells:[{context:'map',level:60,gear:1,build:1,hp:1234.567,dps:10,ttk:9.5,ttd:15,
      gold:10,threat:20,gold_per_hour:123456.7,target:100,deviation:0.2534,outside:true}]
  });
  document.querySelector('nav button:last-child').click();
  await tick();
  const row = document.querySelector('tbody tr, table tr:nth-child(2)') || document.querySelectorAll('tr')[1];
  assert.ok(row.classList.contains('outside'));
  const cells = [...row.querySelectorAll('td')];
  assert.equal(cells[4].textContent,'1235');
  assert.equal(cells[8].textContent,'123457');
  assert.equal(cells.at(-1).textContent,'25.3%');
  assert.ok(document.querySelector('.axis-bars .axis-fill.pos'));
  assert.ok(document.querySelector('.axis-bars .axis-fill.neg'));
  assert.ok(document.querySelector('svg circle'));
  window.close();
});

test('tuning content check reports network errors and re-enables the button', async () => {
  const {window} = new JSDOM('<!doctype html><body><button id="save">Save</button></body>', {runScripts:'outside-only'});
  const toasts = [];
  window.EditorCore = {
    Http:{json:async () => { throw new Error('offline'); }},
    UI:{toast:(message,severity) => toasts.push([message,severity])}
  };
  window.eval(read('editor-core/tuning/tuning-check.js'));
  window.attachTuningCheck(window.document.querySelector('#save'), 'items', () => ({ID:1, InitialPrice:10}));
  const check = window.document.querySelectorAll('button')[0];
  check.click();
  await tick();
  await tick();
  assert.deepEqual(toasts, [['offline','warning']]);
  assert.equal(check.disabled, false);
  window.close();
});

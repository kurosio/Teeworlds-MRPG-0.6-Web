'use strict';
(async () => {
  const main = document.querySelector('main');
  const status = document.querySelector('output');
  // Помощники диалогов живут в utils: второй showModal на открытом диалоге
  // бросает InvalidStateError, а в старых webview его нет вовсе. Если ядро
  // собрано не полностью (заглушка в тестах, старая сборка), работаем по месту.
  const openDialog = (dialog) => window.EditorCore.utils?.openDialog?.(dialog)
    ?? (dialog?.setAttribute?.('open', ''), false);
  const closeDialog = (dialog) => window.EditorCore.utils?.closeDialog?.(dialog)
    ?? (dialog?.hasAttribute?.('open')
      ? (dialog.removeAttribute('open'), dialog.dispatchEvent(new Event('close')), true)
      : false);
  const request = async (url, body) => {
    const r = await EditorCore.Http.json('api/' + url, body ? {method:'POST', body} : {});
    if (!r.ok) throw Error(r.error);
    return r;
  };
  const safe = fn => async () => {
    status.textContent = '';
    try { await fn(); } catch (e) { status.textContent = e.message; }
  };
  const node = (root, tag, text, cls) => {
    const el = document.createElement(tag);
    if (text !== undefined) el.textContent = text;
    if (cls) el.className = cls;
    root.append(el);
    return el;
  };
  const button = (root, title, action) => {
    const el = node(root, 'button', title);
    el.onclick = safe(action);
    return el;
  };
  // Adaptive number formatting: integers stay exact, large values round to
  // whole units, small fractions keep enough digits to stay meaningful.
  const fmt = v => {
    if (!Number.isFinite(v)) return '—';
    if (Number.isInteger(v)) return String(v);
    const a = Math.abs(v);
    if (a >= 1000) return v.toFixed(0);
    if (a >= 100) return v.toFixed(1);
    if (a >= 1) return v.toFixed(2);
    return v.toFixed(4).replace(/0+$/,'').replace(/\.$/,'');
  };
  const chart = (root, series, axis, labels) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 480 120');
    svg.setAttribute('width',480);
    svg.setAttribute('role','img');
    if (labels) svg.setAttribute('aria-label',labels.join(' / '));
    const max = series.reduce((max,values)=>values.reduce((m,v)=>Math.max(m,Number.isFinite(v)?v:0),max),1);
    const span = axis && axis.length>1 ? (axis.at(-1)-axis[0]) : 0;
    const position = (i,n) => axis && span ? (axis[i]-axis[0])/span : i/Math.max(1,n-1);
    const point = (values,x) => [5+470*position(x,values.length),115-Math.min(Math.max(Number.isFinite(values[x])?values[x]:0,0),max)*110/max];
    series.forEach((values,i) => {
      const line = document.createElementNS(svg.namespaceURI,'polyline');
      line.setAttribute('points',values.map((y,x)=>point(values,x).join(',')).join(' '));
      line.setAttribute('stroke',i ? '#ffca81' : '#72dcce');
      line.setAttribute('stroke-width',2);
      if (i) line.setAttribute('stroke-dasharray','6 4');
      line.setAttribute('fill','none');
      svg.append(line);
      // Exact-value markers (hover tooltip per point). Skipped for long
      // series (prices/drops) where dots would clutter and bloat the DOM.
      if (values.length <= 60) values.forEach((y,x) => {
        const [cx,cy] = point(values,x);
        const dot = document.createElementNS(svg.namespaceURI,'circle');
        dot.setAttribute('cx',cx); dot.setAttribute('cy',cy); dot.setAttribute('r',3);
        dot.setAttribute('fill',i ? '#ffca81' : '#72dcce');
        const title = document.createElementNS(svg.namespaceURI,'title');
        title.textContent = (labels && labels[i] ? labels[i]+' ' : '')+(axis?axis[x]:x)+': '+fmt(y);
        dot.append(title);
        svg.append(dot);
      });
    });
    root.append(svg);
  };
  let admin = false, generation = 0;
  const list = async resource => (await request('db-crud.php?action=list&limit=5000&resource='+resource)).rows;
  const tr = text => EditorCore.I18n?.tr(text) ?? text;
  const sections = {
    rewards:'Rewards',economy:'Economy',quests:'Quests',dungeon:'Dungeon',targets:'Targets',
    mobs:'Mobs',gear:'Equipment',ctx:'Combat contexts',progression:'Progression',
    attributes:'Attributes',verify:'Validation rules'
  };
  const names = {
    map:'Map',scenario:'Scenario',dungeon:'Dungeon',quest:'Quest',min:'Min',max:'Max',
    off:'Off',targets:'Target model',trash:'Normal',elite:'Elite',boss:'Boss',
    attack_speed:'Attack speed',ammo_regen:'Ammo regeneration',vampirism:'Vampirism',
    crit:'Critical hit',lucky:'Luck',lucky_drop:'Lucky drop',hp:'HP',mp:'MP'
  };
  const units = {percent:'%',seconds:'Seconds',items:'Count',points:'Points',abs:'Value',x100:'Coefficient × 100'};
  const labelFor = key => Object.hasOwn(names,key) ? tr(names[key]) : key;
  const field = (root, name, value, options, set) => {
    const label = node(root,'label');
    node(label,'span',name);
    const el = node(label,options ? 'select' : 'input');
    if (options) options.forEach(x=>el.add(new Option(labelFor(x),x)));
    else { el.type='number'; el.step='any'; el.required=true; }
    el.value = Number.isNaN(value) ? '' : value;
    el.disabled = !admin;
    el.oninput = () => set(options ? el.value : el.valueAsNumber);
    return el;
  };

  const drafts = new Map();
  const review = document.querySelector('#review');
  const dialog = document.querySelector('dialog');
  const submit = dialog.querySelector('#submit');
  const reason = dialog.querySelector('textarea');
  const issue = dialog.querySelector('#issue');
  const back = dialog.querySelector('#back');
  let limit = 15, maxOps = 40, batch = [], pending = false, verified = false;
  let previousSubmission;
  EditorCore.Dirty?.bindShellStatus(()=>drafts.size>0);
  const checkReview = () => {
    submit.disabled = pending || !verified || reason.value.trim().length<10;
  };
  reason.oninput = checkReview;
  back.onclick = () => closeDialog(dialog);
  dialog.oncancel = event => { if (pending) event.preventDefault(); };
  const syncReview = () => {
    review.disabled = !drafts.size;
    review.textContent = tr('Review changes') + (drafts.size ? ' · '+drafts.size : '');
  };
  window.addEventListener('beforeunload',event=>{
    if (drafts.size) { event.preventDefault(); event.returnValue = true; }
  });
  window.addEventListener('keydown',event=>{
    if (event.key!=='/' || event.metaKey || event.ctrlKey || event.altKey) return;
    if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement
      || event.target instanceof HTMLSelectElement) return;
    const search = main.querySelector('input[type="search"]');
    if (!search) return;
    event.preventDefault();
    search.focus();
    search.select?.();
  });
  const reviewBatch = async entries => {
    verified = false;
    batch = entries;
    const differences = dialog.querySelector('#differences');
    differences.replaceChildren();
    for (const entry of batch) {
      const row = node(differences,'div',undefined,'diff');
      const heading = node(row,'div',undefined,'card-head');
      node(heading,'h3',entry.title);
      button(heading,'Edit',()=>{
        if (pending) return;
        closeDialog(dialog);
        document.querySelector('nav [data-resource="'+entry.op.resource+'"]').click();
        entry.jump();
      });
      for (const line of entry.lines) node(row,'div',line);
      if (entry.error) node(row,'div',entry.error,'problem');
    }
    if (batch.some(entry=>entry.op.resource==='bots_mobs')) {
      node(differences,'p','Reload the affected worlds to apply changes to individual mobs.');
    }
    issue.textContent = batch.some(e=>e.error) ? tr('Correct the highlighted values first.') :
      batch.length>maxOps ? tr('Maximum changes per request')+' · '+maxOps : '';
    checkReview();
    openDialog(dialog);
    if (issue.textContent) return;
    const current = batch;
    issue.textContent = tr('Checking changes…');
    checkReview();
    try {
      const {analysis} = await request('change-requests.php?action=preview',{operations:entries.map(e=>e.op)});
      if (batch!==current) return;
      const errors = [...analysis.errors];
      // A stale map or curve would replace other cells edited since this tab opened.
      for (const op of analysis.operations) {
        const line = differences.children[op.index];
        for (const warning of op.warnings || []) node(line,'div',warning.text,'problem');
        const saved = current[op.index]?.original;
        if (!saved) continue;
        for (const {column,before} of op.changes) {
          if (column in saved && String(saved[column])!==String(before)) {
            errors.push(current[op.index].title+' · '+tr('Changed in the database. Reload the page before editing.'));
          }
        }
      }
      issue.textContent = errors.join('\n');
      verified = !errors.length;
    } catch (e) {
      if (batch===current) issue.textContent = e.message;
    }
    checkReview();
  };
  review.onclick = safe(()=>reviewBatch([...drafts.values()]));
  submit.onclick = async () => {
    if (submit.disabled || pending) return;
    pending = true;
    back.disabled = reason.disabled = true;
    checkReview();
    try {
      const body = {nickname:'Administrator',message:reason.value.trim(),operations:batch.map(e=>e.op)};
      const fingerprint = JSON.stringify(body);
      if (fingerprint!==previousSubmission?.fingerprint) {
        const key = Array.from(crypto.getRandomValues(new Uint8Array(16)),b=>b.toString(16).padStart(2,'0')).join('');
        previousSubmission = {fingerprint,key};
      }
      await request('change-requests.php?action=submit',{...body,idempotency_key:previousSubmission.key});
      previousSubmission = undefined;
      for (const entry of batch) entry.reset();
      reason.value = '';
      closeDialog(dialog);
      status.textContent = tr('Change request submitted.');
      status.scrollIntoView?.({block:'center'});
    } catch (e) {
      issue.textContent = e.message;
    } finally {
      pending = false;
      back.disabled = reason.disabled = false;
      checkReview();
    }
  };

  function settingCard(root,resource,r,filter,reveal) {
    const card = node(root,'article',undefined,'setting');
    const original = JSON.parse(r.Value);
    const key = resource+'/'+r.ID;
    const unit = tr(units[r.Units] || r.Units);
    const complex = ['map','curve'].includes(r.Type);
    const fixed = ['enum','bool'].includes(r.Type);
    card.classList.toggle('wide',complex);
    card.dataset.search = [r.Title,r.Name,r.Note,r.Section,tr(sections[r.Section] || r.Section),
      ...(r.Type==='map'?Object.keys(original).map(labelFor):[])].join(' ').toLowerCase();
    const reset = () => {
      drafts.delete(key);
      syncReview();
      render();
      filter();
      // Re-rendering destroys the Undo button that had focus; restore a
      // sensible focus target inside the same card instead of dropping to body.
      card.querySelector('input,select')?.focus({preventScroll:true});
    };
    function render() {
      card.replaceChildren();
      card.classList.remove('invalid','changed');
      const heading = node(card,'div',undefined,'card-head');
      const title = node(heading,'div');
      node(title,'h3',r.Title);
      node(title,'code',r.Name);
      const undo = admin && button(heading,'Undo',reset);
      if (undo) undo.hidden=true;
      if (r.Note) node(card,'small',r.Note);
      if (complex) node(card,'small',unit+' · '+Number(r.Min)+' – '+Number(r.Max));
      const values = node(card,'div',undefined,'values');
      const value = {data:JSON.parse(r.Value)};
      const inputs = [];
      let low, high, preview;
      const problem = node(card,'small',undefined,'problem');
      problem.setAttribute('role','status');
      const update = () => {
        const lines = [];
        let error = '';
        for (const {el,name,before,hint} of inputs) {
          const after = el.type==='number' ? el.valueAsNumber : el.value;
          const changed = before!==after;
          const show = x=>Number.isNaN(x)?'—':r.Type==='bool'?tr(+x?'On':'Off'):labelFor(String(x));
          const diff = (before===undefined?'+':show(before))+' → '+show(after);
          if (changed) lines.push(name+' · '+diff);
          if (!el.validity.valid) {
            const v = el.validity;
            error = v.rangeUnderflow ? tr('Below the allowed minimum.') :
              v.rangeOverflow ? tr('Above the allowed maximum.') :
              v.stepMismatch ? tr('Use a whole number.') :
              v.badInput || v.valueMissing ? tr('Enter a number.') :
              tr('Check the allowed range and step.');
          }
          hint.textContent = changed ? diff : '';
          if (changed && typeof before==='number' && Number.isFinite(before) && before!==0 && Number.isFinite(after)) {
            const pct = (after-before)/Math.abs(before)*100;
            hint.textContent += ' ('+(pct>0?'+':'')+pct.toFixed(1)+'%)';
          }
          if (r.Units==='x100' && Number.isFinite(after)) hint.textContent += (changed?' · ':'')+'× '+after/100;
          hint.hidden = !hint.textContent;
        }
        const edited = lines.length>0;
        const bounds = low && (low.valueAsNumber!==+r.Min || high.valueAsNumber!==+r.Max);
        if (bounds) {
          lines.push(tr('Limits')+' · '+(+r.Min)+' – '+(+r.Max)+' → '+low.value+' – '+high.value);
          if (edited) error=tr('Request limits and values separately.');
          else if (!low.validity.valid || !high.validity.valid || low.valueAsNumber>high.valueAsNumber)
            error=tr('Limits can only be narrowed.');
        }
        if (preview) {
          preview.replaceChildren();
          chart(preview,[value.data.map(p=>Number.isFinite(p[1])?p[1]:0),original.map(p=>p[1])],original.map(p=>p[0]),[tr('Draft'),tr('Current values')]);
        }
        problem.textContent=error;
        problem.hidden=!error;
        card.classList.toggle('invalid',!!error);
        card.classList.toggle('changed',!!lines.length);
        if (undo) undo.hidden=!lines.length;
        if (lines.length) {
          const data = bounds ? {Min:low.valueAsNumber,Max:high.valueAsNumber} : {Value:JSON.stringify(value.data)};
          drafts.set(key,{original:r,jump:()=>reveal(card),title:r.Title+' · '+r.Name,lines,error,reset,op:{resource,id:+r.ID,type:'update',data}});
        } else drafts.delete(key);
        syncReview();
        filter();
      };
      const add = (name,obj,k,fresh=false) => {
        const options = r.Type==='enum'?JSON.parse(r.EnumValues):r.Type==='bool'?['0','1']:null;
        const el = field(values,name,obj[k],options,x=>{obj[k]=r.Type==='bool'?Number(x):x;update();});
        const before = fresh ? undefined : options ? String(obj[k]) : obj[k];
        if (r.Type==='bool') {
          el.options[0].textContent=tr('Off');
          el.options[1].textContent=tr('On');
        }
        if (!options) {
          const step = r.Name==='targets.gold_band'?'any':'1';
          // Mirror the server guard: integer settings may always move by at
          // least one storage unit, otherwise values like adds=1 could never change.
          const delta = Math.max(Math.abs(before)*limit/100, step==='1'?1:0);
          let min = fresh?+r.Min:Math.max(+r.Min,before-delta);
          let max = fresh?+r.Max:Math.min(+r.Max,before+delta);
          if (step==='1') { min=Math.ceil(min-1e-10); max=Math.floor(max+1e-10); }
          el.min=Number(min.toFixed(10));
          el.max=Number(max.toFixed(10));
          el.step=step;
          if (el.min===el.max) {
            el.readOnly=true;
            node(el.parentNode,'small',tr('No other integer fits the current limits.'));
          } else node(el.parentNode,'small',tr('Allowed')+' '+el.min+' – '+el.max);
        }
        inputs.push({el,name,before,hint:node(el.parentNode,'small')});
      };
      const profile = (key,fresh) => value.data[key].forEach((_,i)=>
        add(labelFor(key)+' · '+tr(i?'Damage':'HP'),value.data[key],i,fresh));
      if (r.Type==='map') {
        for (const key of Object.keys(value.data)) {
          if (Array.isArray(value.data[key])) profile(key,false);
          else add(labelFor(key),value.data,key);
        }
      } else if (r.Type==='curve') {
        value.data.forEach(p=>add(tr(r.Section==='dungeon'?'Tier':'Level')+' '+p[0],p,1));
        preview=node(card,'div');
        const legend=node(card,'div',undefined,'legend');
        node(legend,'span','Draft');
        node(legend,'span','Current values');
      } else add(fixed?tr('Mode'):unit,value,'data');
      if (admin && !fixed) {
        const extra=node(card,'details');
        node(extra,'summary',r.Name==='mobs.profiles'?'Limits and profiles':'Limits');
        const limits=node(extra,'div',undefined,'values');
        low=field(limits,'Min',+r.Min,null,update);
        high=field(limits,'Max',+r.Max,null,update);
        for (const input of [low,high]) { input.min=+r.Min; input.max=+r.Max; }
        if (r.Name==='mobs.profiles') {
          const bar=node(extra,'div',undefined,'controls');
          const input=node(node(bar,'label','Profile'),'input');
          input.maxLength=40;
          input.oninput=()=>input.setCustomValidity('');
          button(bar,'Add profile',()=>{
            const key=input.value.trim();
            if (!/^[a-z][a-z0-9_]{0,39}$/.test(key) || key in value.data) {
              input.setCustomValidity(tr('Use a unique name starting with a lowercase letter. Only a–z, digits and _ are allowed.'));
              input.reportValidity();
              return;
            }
            value.data[key]=[100,100];
            profile(key,true);
            input.value='';
            update();
          });
        }
      }
      update();
    }
    render();
  }

  const pages = new Map();
  let rulesPromise;
  function balanceRows() {
    rulesPromise ??= list('balance').then(rows=>{
      const rule = name => rows.find(r=>r.Name===name)?.Value;
      const parsedLimit = Number(rule('verify.max_change'));
      if (Number.isFinite(parsedLimit) && parsedLimit > 0) limit=parsedLimit;
      const parsedOps = Number(rule('verify.max_ops'));
      if (Number.isFinite(parsedOps) && parsedOps > 0) maxOps=Math.floor(parsedOps);
      return rows;
    }).catch(error=>{ rulesPromise=undefined; throw error; });
    return rulesPromise;
  }
  async function settings(resource,view) {
    if (pages.has(resource)) { main.append(pages.get(resource)); return; }
    const rows = resource==='balance' ? await balanceRows() : (await Promise.all([list(resource),balanceRows()]))[0];
    if (view!==generation) return;
    const page=node(main,'div');

    const toolbar=node(page,'div',undefined,'filters');
    const search=node(toolbar,'input');
    search.type='search';
    search.placeholder=tr('Search settings');
    search.setAttribute('aria-label',search.placeholder);
    const category=node(toolbar,'select');
    category.setAttribute('aria-label',tr('Section'));
    category.add(new Option(tr('All sections'),''));
    const changed=admin && button(toolbar,'Changed only',()=>{
      changed.setAttribute('aria-pressed',changed.getAttribute('aria-pressed')!=='true');
      filter();
    });
    if (changed) changed.setAttribute('aria-pressed','false');
    const count=node(toolbar,'span');
    const empty=node(page,'p','No matching settings.');
    count.setAttribute('aria-live','polite');
    const filter=()=>{
      const query=search.value.trim().toLowerCase();
      let total=0;
      for (const section of page.querySelectorAll('section')) {
        let visible=0;
        for (const card of section.querySelectorAll('article')) {
          card.hidden=!!((category.value && category.value!==section.dataset.key) ||
            !card.dataset.search.includes(query) ||
            (changed && changed.getAttribute('aria-pressed')==='true' && !card.classList.contains('changed')));
          if (!card.hidden) visible++;
        }
        section.hidden=!visible;
        total+=visible;
      }
      count.textContent=total+' / '+rows.length;
      empty.hidden=total>0;
    };
    const reveal=card=>{
      search.value=category.value='';
      if (changed) changed.setAttribute('aria-pressed','false');
      filter();
      const target=card.querySelector('input:invalid') || card.querySelector('.values input,.values select');
      if (target.closest('details')) target.closest('details').open=true;
      target.focus();
      card.scrollIntoView?.({block:'center'});
    };
    search.oninput=category.onchange=filter;
    for (const section of new Set(rows.map(r=>r.Section))) {
      const group=node(page,'section');
      group.dataset.key=section;
      const title=sections[section] || section;
      category.add(new Option(tr(title),section));
      node(group,'h2',title);
      const cards=node(group,'div',undefined,'cards');
      for (const r of rows.filter(r=>r.Section===section)) settingCard(cards,resource,r,filter,reveal);
    }
    pages.set(resource,page);
    filter();
  }
  async function mobs(view) {
    if (pages.has('bots_mobs')) { main.append(pages.get('bots_mobs')); return; }
    const [rows,rules] = await Promise.all([list('bots_mobs'),balanceRows()]);
    if (view!==generation) return;
    if (!rows.length) { node(main,'p','No mobs found.'); return; }
    const profilesRow = rules.find(r=>r.Name==='mobs.profiles');
    const profiles = profilesRow ? JSON.parse(profilesRow.Value) : {};
    if (!profilesRow || !Object.keys(profiles).length) {
      node(main,'p','Balance settings are incomplete. Reload after migration.');
      return;
    }
    const page=node(main,'div');
    const controls = node(page,'div',undefined,'controls');
    const select = node(node(controls,'label','Mob'),'select');
    const describe = r=>tr('World')+' '+r.WorldID+' · #'+r.ID+' '+tr('· bot')+' '+r.BotID;
    rows.sort((a,b)=>a.WorldID-b.WorldID).forEach(r=>select.add(new Option(describe(r),r.ID)));
    const pane = node(page,'div');
    select.onchange = () => {
      pane.replaceChildren();
      const r = rows[select.selectedIndex];
      const key='bots_mobs/'+r.ID;
      const data=drafts.get(key)?.op.data || {};
      const line = node(pane,'div',undefined,'row');
      const before = r.Profile || (+r.Boss?'boss':'trash');
      const profile = field(line,'Profile',data.Profile ?? before,Object.keys(profiles),update);
      const scale = field(line,'Scale, %',Object.hasOwn(data,'Scale') ? data.Scale : r.Scale,null,update);
      scale.min=1; scale.max=1000; scale.step=1;
      const context = field(line,'Context','map',['map','scenario','dungeon','quest'],invalidate);
      context.disabled = false;
      const preview = node(pane,'div');
      let version=0;
      function invalidate() {
        version++;
        preview.replaceChildren();
      }
      button(line,'Check',async()=>{
        if (!scale.reportValidity()) return;
        const current=++version;
        const {cells} = await request('balance.php?action=simulate',{profile:profile.value,scale:+scale.value,context:context.value});
        if (current!==version) return;
        preview.replaceChildren();
        grid(preview,cells.filter(c=>c.build===1 && [10,30,60,100].includes(c.level)));
      });
      const reset=()=>{
        drafts.delete(key);
        if (select.value===String(r.ID)) select.onchange();
        syncReview();
      };
      const undo=admin && button(line,'Undo',reset);
      if (undo) undo.hidden=!drafts.has(key);
      function update() {
        invalidate();
        const changes = {};
        const lines = [];
        if (before!==profile.value) {
          changes.Profile=profile.value;
          lines.push(tr('Profile')+' · '+labelFor(before)+' → '+labelFor(profile.value));
        }
        if (+r.Scale!==scale.valueAsNumber) {
          changes.Scale=scale.valueAsNumber;
          lines.push(tr('Scale, %')+' · '+r.Scale+' → '+(scale.value || '—'));
        }
        undo.hidden=!lines.length;
        if (lines.length) drafts.set(key,{title:describe(r),lines,reset,original:r,
          error:scale.validity.valid?'':tr('Check the allowed range and step.'),
          jump:()=>{select.value=r.ID; select.onchange(); select.focus();},
          op:{resource:'bots_mobs',id:+r.ID,type:'update',data:changes}});
        else drafts.delete(key);
        syncReview();
      }
    };
    select.onchange();
    pages.set('bots_mobs',page);
  }
  const grid = (root,cells) => {
    const table = node(node(root,'div',undefined,'table-wrap'),'table');
    const head = node(table,'tr');
    ['Level','Readiness','Build','Context','HP','DPS','TTK','TTD','Gold/h','Target','Deviation'].forEach(x=>node(head,'th',x));
    for (const c of cells) {
      const tr = node(table,'tr');
      if (c.outside) tr.className='outside';
      for (const key of ['level','gear','build','context','hp','dps','ttk','ttd','gold_per_hour','target']) {
        node(tr,'td',typeof c[key]==='number'?fmt(c[key]):labelFor(c[key]));
      }
      const dev = node(tr,'td',Number.isFinite(c.deviation)?(c.deviation*100).toFixed(1)+'%':'—');
      if (Number.isFinite(c.deviation)) {
        dev.className = c.deviation>=0?'dev-pos':'dev-neg';
        const alpha = Math.min(.45,Math.abs(c.deviation));
        dev.style.backgroundColor = c.deviation>=0 ? 'rgba(255,202,129,'+alpha+')' : 'rgba(114,220,206,'+alpha+')';
      }
    }
  };
  async function report(view,refresh=false) {
    const {cells,stale,prices,drops,summary,hash} = await request('balance.php?action='+(refresh?'refresh':'report'),refresh?{}:null);
    if (view!==generation) return;
    main.replaceChildren();
    node(main,'p',stale?'Report is stale. Recalculate after changing tuning.':tr('Reference model ·')+' '+cells.length+' '+tr('fights'));
    if (drafts.size) node(main,'p','This report uses approved settings. Draft changes are excluded.','problem');
    const version = node(main,'p');
    node(version,'span','Database settings');
    node(version,'code',' ' + hash).style.overflowWrap = 'anywhere';
    if (admin) node(main,'p','Run tuning_reload on each server via console or RCON. Compare tuning_dump hash with the database.');
    const controls = node(main,'div',undefined,'controls');
    if (admin) button(controls,'Recalculate',()=>report(view,true));
    if (!cells.length) return;
    const metrics=node(main,'div',undefined,'metrics');
    const metric=(title,value)=>{
      const box=node(metrics,'div',undefined,'metric');
      node(box,'small',title);
      node(box,'strong',value);
    };
    metric('Fights outside target time',cells.filter(c=>c.outside).length+' / '+cells.length);
    metric('Mean absolute income deviation',(100*cells.reduce((sum,c)=>sum+Math.abs(c.deviation),0)/cells.length).toFixed(1)+'%');
    metric('Levels',new Set(cells.map(c=>c.level)).size);
    const answer = node(main,'div');
    answer.setAttribute('aria-live','polite');
    const contextFilter = node(node(controls,'label',tr('Combat context')+' '),'select');
    const levelFilter = node(node(controls,'label',tr('Level')+' '),'select');
    contextFilter.add(new Option(tr('All contexts'),''));
    levelFilter.add(new Option(tr('All levels'),''));
    for (const context of new Set(cells.map(cell=>cell.context))) {
      contextFilter.add(new Option(labelFor(context),context));
    }
    for (const level of new Set(cells.map(cell=>cell.level))) {
      levelFilter.add(new Option(String(level),String(level)));
    }
    const solve = button(controls,'What to change?',async()=>{
      const body = {mode:'solve'};
      if (contextFilter.value) body.context = contextFilter.value;
      if (levelFilter.value) body.level = Number(levelFilter.value);
      solve.disabled = contextFilter.disabled = levelFilter.disabled = true;
      answer.textContent = tr('Evaluating balance…');
      try {
        const result = await request('balance.php?action=solve',body);
        if (view!==generation) return;
        if (result.report_hash && result.report_hash !== hash) {
          answer.textContent = tr('Balance settings changed. Reload the report.');
          return;
        }
        answer.replaceChildren();
        if (!result.candidates.length) node(answer,'p',result.note || 'No feasible improvement');
        for (const candidate of result.candidates) {
          const box=node(answer,'div',undefined,'diff');
          node(box,'h3',candidate.label+' · '+Math.round(result.before.gold_per_hour)+' → '+Math.round(candidate.after.gold_per_hour)+' '+tr('gold/h'));
          node(box,'p',tr('Deviation score')+' '+fmt(result.before.score)+' → '+fmt(candidate.after.score));
          if (candidate.after.violations > 0) {
            node(box,'p',tr('Remaining balance deviations')+' '+candidate.after.violations);
          }
          const outside = candidate.after.outside_slice;
          if (outside?.cells) {
            const percent = value => (100*value).toFixed(1)+'%';
            const before = result.before.outside_slice.mean_absolute_income_deviation;
            node(box,'p',tr('Income deviation outside selection')+' '+percent(before)+' → '+percent(outside.mean_absolute_income_deviation));
          }
          for (const [key,value] of Object.entries(candidate.changes)) {
            const line=node(box,'div');
            node(line,'code',key+' · ');
            node(line,'span',typeof value==='number'?value:Object.entries(value).map(([k,v])=>labelFor(k)+' '+v).join(' · '));
          }
          if (candidate.after.worst?.length) {
            const details = node(box,'details');
            node(details,'summary','Worst cells after the change');
            for (const cell of candidate.after.worst) {
              node(details,'p',`${labelFor(cell.context)} · ${tr('Level')} ${cell.level} · ${cell.build} · ×${cell.gear} · ${Math.round(cell.gold_per_hour)} / ${Math.round(cell.target)} ${tr('gold/h')}`);
            }
          }
        }
      } catch (error) {
        answer.replaceChildren();
        throw error;
      } finally {
        solve.disabled = contextFilter.disabled = levelFilter.disabled = false;
      }
    });
    solve.disabled=stale;
    for (const select of [contextFilter,levelFilter]) {
      select.addEventListener('change',()=>answer.replaceChildren());
    }
    button(controls,'CSV',()=>{
      const keys = Object.keys(cells[0]);
      const url = URL.createObjectURL(new Blob([[keys.join(','),...cells.map(c=>keys.map(k=>c[k]).join(','))].join('\n')],{type:'text/csv'}));
      const link = document.createElement('a');
      link.href=url; link.download='balance.csv'; link.click(); setTimeout(()=>URL.revokeObjectURL(url),1000);
    });
    const levels = [...new Set(cells.map(c=>c.level))];
    const mean = key => levels.map(l=>{
      const group = cells.filter(c=>c.level===l);
      return group.reduce((s,c)=>s+c[key],0)/group.length;
    });
    const plots=node(main,'div',undefined,'plots');
    const plot=(title,series,labels,axis)=>{
      const box=node(plots,'div',undefined,'plot');
      node(box,'h3',title);
      chart(box,series,axis,labels);
      const legend=node(box,'div',undefined,'legend');
      node(legend,'span',labels[0]);
      node(legend,'span',labels[1]);
      if (axis) node(box,'small',tr('Levels:')+' '+axis.join(' · '));
      return box;
    };
    plot('Gold per hour · model and target',[mean('gold_per_hour'),mean('target')],['Gold/h','Target'],levels);
    plot('Combat time · TTK and TTD',[mean('ttk'),mean('ttd')],['Time to kill','Time to survive'],levels);
    plot('Gold and power',[mean('gold'),mean('threat')],['Gold','Threat'],levels);
    const compare=(rows,title,keys,labels)=>{
      const box=plot(title,keys.map(key=>rows.map(r=>r[key])),labels);
      node(box,'small',tr('Outside range:')+' '+rows.filter(r=>r.outside).length+' / '+rows.length);
      return box;
    };
    if (prices?.length) compare(prices,'Price vs expected price',['price','expected'],['Price','Expected price']);
    if (drops?.length) {
      const box=compare(drops,'Drop share vs limit · neutral map reference by level',['share','limit'],['Drop share','Limit']);
      const overrides=drops.filter(d=>d.manual_override).length;
      if (overrides>drops.length/10) node(box,'p',tr('Manual scale exceeds 10% of mobs ·')+' '+overrides+' / '+drops.length);
    }
    node(main,'h2','Income spread by context');
    const contextAxes = summary?.axes?.context ?? {};
    const maxAbsDeviation = Math.max(...Object.values(contextAxes).map(s=>Math.abs(s.mean||0)),0.01);
    const bars = node(main,'div',undefined,'axis-bars');
    for (const [context,stats] of Object.entries(contextAxes)) {
      node(main,'p',labelFor(context)+' '+tr('· mean deviation')+' '+(stats.mean*100).toFixed(1)+'% · σ '+(stats.spread*100).toFixed(1)+'%');
      const row = node(bars,'div',undefined,'axis-row');
      node(row,'span',labelFor(context));
      const track = node(row,'div',undefined,'axis-track');
      const fill = node(track,'div',undefined,'axis-fill '+(stats.mean>=0?'pos':'neg'));
      fill.style.width = (Math.abs(stats.mean)/maxAbsDeviation*100).toFixed(1)+'%';
      node(row,'span',(stats.mean*100).toFixed(1)+'%');
    }
    node(main,'h2','Top 10 income deviations');
    grid(main,cells.sort((a,b)=>Math.abs(b.deviation)-Math.abs(a.deviation)).slice(0,10));
  }
  await safe(async()=>{
    admin = (await request('auth.php?action=status')).role==='admin';
    document.querySelectorAll('header a').forEach(link=>link.hidden=!admin);
    review.hidden=!admin;
    document.querySelector('#guide').textContent=tr(admin?
      'Edit economy, balance and mobs, then review and submit one request.':'Read-only access. Explore settings and reports.');
    const nav = document.querySelector('nav');
    for (const [title,open] of [['Economy',view=>settings('economy',view)],['Balance',view=>settings('balance',view)],['Mobs',mobs],['Report',report]]) {
      const tab = button(nav,title,async()=>{
        for (const other of nav.children) other.setAttribute('aria-selected',other===tab);
        const view=++generation;
        main.replaceChildren();
        main.setAttribute('aria-busy','true');
        try { await open(view); }
        catch (e) { if (view===generation) throw e; }
        finally { if (view===generation) main.removeAttribute('aria-busy'); }
      });
      tab.dataset.resource=title==='Mobs'?'bots_mobs':title.toLowerCase();
    }
    nav.firstChild.click();
  })();
})();

'use strict';
(async () => {
  const main = document.querySelector('main');
  const status = document.querySelector('output');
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
  const chart = (root, series) => {
    const svg = document.createElementNS('http://www.w3.org/2000/svg','svg');
    svg.setAttribute('viewBox','0 0 480 120');
    svg.setAttribute('width',480);
    const max = Math.max(1,...series.flat());
    series.forEach((values,i) => {
      const line = document.createElementNS(svg.namespaceURI,'polyline');
      line.setAttribute('points',values.map((y,x)=>[5+x*470/Math.max(1,values.length-1),115-y*110/max].join(',')).join(' '));
      line.setAttribute('stroke',i ? '#ffca81' : '#72dcce');
      line.setAttribute('stroke-width',2);
      line.setAttribute('fill','none');
      svg.append(line);
    });
    root.append(svg);
  };
  let admin = false;
  const list = async resource => (await request('db-crud.php?action=list&limit=5000&resource='+resource)).rows;
  const send = async (resource,id,data) => {
    const message = prompt('Reason and expected effect (10 characters minimum)');
    if (!message) return;
    await request('change-requests.php?action=submit',{nickname:'Administrator',message,
      operations:[{resource,id:Number(id),type:'update',data}]});
    status.textContent = 'Change request submitted.';
  };
  const field = (root, name, value, options, set) => {
    const label = node(root,'label',name);
    const el = node(label,options ? 'select' : 'input');
    if (options) options.forEach(x=>el.add(new Option(x,x)));
    else { el.type='number'; el.step='any'; }
    el.value = value;
    el.disabled = !admin;
    el.oninput = () => set(options ? el.value : el.valueAsNumber);
    return el;
  };
  async function settings(resource) {
    const rows = await list(resource);
    for (const section of new Set(rows.map(r=>r.Section))) {
      node(main,'h2',section);
      for (const r of rows.filter(r=>r.Section===section)) {
        const row = node(main,'div',undefined,'row');
        const title = node(row,'div',r.Title);
        node(title,'div',r.Name,'cell').style.color='#9db4ce';
        let value = JSON.parse(r.Value);
        if (r.Type==='map') {
          for (const key of Object.keys(value)) {
            if (Array.isArray(value[key])) value[key].forEach((v,i)=>field(row,key+(i?' · damage':' · HP'),v,null,x=>value[key][i]=x));
            else field(row,key,value[key],null,x=>value[key]=x);
          }
        } else if (r.Type==='curve') {
          const preview = node(row,'div');
          const draw = () => { preview.replaceChildren(); chart(preview,[value.map(p=>p[1])]); };
          value.forEach(p=>field(row,'Lv. '+p[0],p[1],null,x=>{p[1]=x;draw();}));
          draw();
        } else field(row,r.Units,value,r.Type==='enum'?JSON.parse(r.EnumValues):null,x=>value=x);
        if (admin) {
          node(title,'small',r.Type+' · '+r.Min+'…'+r.Max+' · '+r.Units);
          if (!['enum','bool'].includes(r.Type)) button(row,'Structure',()=>{
            const bounds = node(row,'div',undefined,'controls');
            const min = field(bounds,'Min',r.Min,null,()=>{});
            const max = field(bounds,'Max',r.Max,null,()=>{});
            button(bounds,'Request limits',()=>send(resource,r.ID,{Min:min.valueAsNumber,Max:max.valueAsNumber}));
          });
          if (r.Name==='mobs.profiles') button(row,'Add profile',()=>{
            const key = prompt('Profile');
            if (!key || !/^[a-z][a-z0-9_]{0,39}$/.test(key) || key in value) return;
            value[key] = [100,100];
            value[key].forEach((v,i)=>field(row,key+(i?' · damage':' · HP'),v,null,x=>value[key][i]=x));
          });
          button(row,'Request',()=>send(resource,r.ID,{Value:JSON.stringify(value)}));
        }
      }
    }
  }
  async function mobs() {
    const rows = await list('bots_mobs');
    const profiles = JSON.parse((await list('balance')).find(r=>r.Name==='mobs.profiles').Value);
    const controls = node(main,'div',undefined,'controls');
    const select = node(controls,'select');
    rows.sort((a,b)=>a.WorldID-b.WorldID).forEach(r=>select.add(new Option('World '+r.WorldID+' · #'+r.ID+' · bot '+r.BotID,r.ID)));
    const pane = node(main,'div');
    select.onchange = () => {
      pane.replaceChildren();
      const r = rows[select.selectedIndex];
      if (!r) return;
      const line = node(pane,'div',undefined,'row');
      const profile = field(line,'Profile',r.Profile || (+r.Boss?'boss':'trash'),Object.keys(profiles),()=>{});
      const scale = field(line,'Scale, %',r.Scale,null,()=>{});
      const context = field(line,'Context','map',['map','scenario','dungeon','quest'],()=>{});
      context.disabled = false;
      const preview = node(pane,'div');
      button(line,'Check',async()=>{
        const {cells} = await request('balance.php?action=simulate',{profile:profile.value,scale:+scale.value,context:context.value});
        preview.replaceChildren();
        grid(preview,cells.filter(c=>c.build===1 && [10,30,60,100].includes(c.level)));
      });
      if (admin) button(line,'Request',()=>send('bots_mobs',r.ID,{Profile:profile.value,Scale:+scale.value}));
    };
    select.onchange();
  }
  const grid = (root,cells) => {
    const table = node(root,'table');
    const head = node(table,'tr');
    ['Level','Readiness','Context','HP','DPS','TTK','TTD','Gold/h','Target'].forEach(x=>node(head,'th',x));
    for (const c of cells) {
      const tr = node(table,'tr');
      for (const key of ['level','gear','context','hp','dps','ttk','ttd','gold_per_hour','target']) {
        node(tr,'td',typeof c[key]==='number'? +c[key].toFixed(2):c[key]);
      }
    }
  };
  async function report(refresh=false) {
    const {cells,stale,prices,drops,summary,hash} = await request('balance.php?action='+(refresh?'refresh':'report'),refresh?{}:null);
    main.replaceChildren();
    node(main,'p',stale?'Report is stale. Recalculate after changing tuning.':'Reference model · '+cells.length+' fights');
    const version = node(main,'p');
    node(version,'span','Database settings');
    node(version,'code',' ' + hash).style.overflowWrap = 'anywhere';
    if (admin) node(main,'p','Run tuning_reload on each server via console or RCON. Compare tuning_dump hash with the database.');
    const controls = node(main,'div',undefined,'controls');
    if (admin) button(controls,'Recalculate',()=>report(true));
    if (!cells.length) return;
    const answer = node(main,'pre');
    button(controls,'What to change?',async()=>{
      const result = await request('balance.php?action=solve',{mode:'solve'});
      answer.textContent = result.candidates.map(c=>c.label+' · '+JSON.stringify(c.changes)+' → '+Math.round(c.after.gold_per_hour)+' gold/h').join('\n') || 'No feasible improvement';
    }).disabled=stale;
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
    node(main,'h2','Gold per hour · model and target');
    chart(main,[mean('gold_per_hour'),mean('target')]);
    node(main,'small','Levels: '+levels.join(' · '));
    if (prices?.length) {
      node(main,'h2','Price vs value · price and ECU');
      chart(main,[prices.map(p=>p.price),prices.map(p=>p.ecu)]);
      node(main,'small','Outside range: '+prices.filter(p=>p.outside).length+' of '+prices.length);
    }
    node(main,'h2','Combat time · TTK and TTD');
    chart(main,[mean('ttk'),mean('ttd')]);
    if (drops?.length) {
      node(main,'h2','Drop share vs limit · neutral map reference by level');
      chart(main,[drops.map(d=>d.share),drops.map(d=>d.limit)]);
      node(main,'small','Outside range: '+drops.filter(d=>d.outside).length+' of '+drops.length);
      const overrides = drops.filter(d=>d.manual_override).length;
      if (overrides > drops.length/10) node(main,'p','Manual scale exceeds 10% of mobs · '+overrides+' / '+drops.length);
    }
    node(main,'h2','Gold and power');
    chart(main,[mean('gold'),mean('threat')]);
    node(main,'h2','Income spread by context');
    for (const [context,stats] of Object.entries(summary.axes.context)) {
      node(main,'p',context+' · mean deviation '+(stats.mean*100).toFixed(1)+'% · σ '+(stats.spread*100).toFixed(1)+'%');
    }
    node(main,'h2','Top 10 income deviations');
    grid(main,cells.sort((a,b)=>Math.abs(b.deviation)-Math.abs(a.deviation)).slice(0,10));
  }
  await safe(async()=>{
    admin = (await request('auth.php?action=status')).role==='admin';
    document.querySelector('a').hidden = !admin;
    const nav = document.querySelector('nav');
    for (const [title,open] of [['Economy',()=>settings('economy')],['Balance',()=>settings('balance')],['Mobs',mobs],['Report',report]]) {
      const tab = button(nav,title,async()=>{
        for (const other of nav.children) other.setAttribute('aria-selected',other===tab);
        main.replaceChildren();
        await open();
      });
    }
    nav.firstChild.click();
  })();
})();

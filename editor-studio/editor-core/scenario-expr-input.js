/**
 * editor-core/scenario-expr-input.js — formulas you can see.
 *
 * 1. `highlight(text, { event })` / `highlightText(text)` colour scenario
 *    formulas for read-only places (component summaries, graph rows, timers).
 * 2. Every input with `data-scenario-expr` (numbers or formulas) and every
 *    text field with `data-scenario-text-vars` (chat / broadcast text that the
 *    server expands with `${variable}`) gets, without any wiring at call
 *    sites:
 *      - live colouring under the caret (a mirror layer behind a
 *        transparent-text input — the input itself stays the real control);
 *      - completion while typing: names, functions and the variables of the
 *        open scenario (`$`/`${` or a letter, Ctrl+Space, or the ƒx badge);
 *      - only what works in that field: `event_value` only in triggers,
 *        only `${variable}` in plain texts.
 * 3. Every variable-name input (`data-scenario-var-name`: «Change variable»,
 *    routes, trigger actions) opens a list of the scenario variables with
 *    their descriptions on focus; picking one replaces the whole value.
 *
 * 4. Formulas also read groups of tagged mobs: `@boss` (how many are alive)
 *    and `hp(@boss)` (lowest health %). Tag inputs (`data-scenario-tag`:
 *    «spawn» where a group is created, «read» where one is used) list the
 *    groups of the scenario and mark a tag nobody spawns. Actor tag inputs
 *    (`data-scenario-tag-kind="actor"`) do the same for the actors of the
 *    scenario — a namespace of its own: formulas never read actors.
 *
 * The editor supplies the variables with `setVariableProvider(fn)`, where
 * fn() returns Map(name -> { writes, reads, description?, declared? }), and
 * the tags with `setTagProvider(fn)`, where fn(kind) returns
 * Map(tag -> { spawns, where?, keep? }) for kind 'mob' (default) or 'actor'.
 */
(() => {
  const root = typeof window === 'undefined' ? globalThis : window;
  const EC = (root.EditorCore ??= {});
  const t = (text, vars) => {
    const fn = EC.I18n?.t;
    return typeof fn === 'function' ? fn(text, vars)
      : String(text).replace(/\{(\d+)\}/g, (whole, i) => (vars?.[Number(i)] ?? whole));
  };
  const esc = value => String(value ?? '').replace(/[&<>"']/g, ch => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]));

  // What the game server understands (base/scenario_expr.cpp, scenario_events.cpp).
  const NAMES = {
    players: 'Participants of the scenario',
    alive: 'Participants alive right now',
    avg_level: 'Average level of the participants',
    max_level: 'Highest level among the participants',
    step_time: 'Seconds since the current step began'
  };
  const EVENT_NAME = 'Event value: damage dealt, items received, 1 for a death or a boss';
  const DAMAGE_NAMES = {
    target_hp: 'Current HP of the participant being hit (mob_attack.damage only)',
    target_max_hp: 'Maximum HP of the participant being hit (mob_attack.damage only)',
    target_hp_pct: 'Current HP percentage of the participant being hit (mob_attack.damage only)'
  };
  const FUNCTIONS = {
    min: ['min(a, b, …)', 'Smallest of the values'],
    max: ['max(a, b, …)', 'Largest of the values'],
    clamp: ['clamp(x, low, high)', 'Keeps x between low and high'],
    rand: ['rand(a, b)', 'Random whole number from a to b'],
    pct: ['pct(percent, base)', 'Integer percentage of a base value', 'Целочисленный процент от базового значения'],
    hp: ['hp(@tag)', 'Lowest health % of a tagged mob group (100 until it spawns)', 'hp(@)']
  };
  const TAG_HINT = 'Tagged mobs alive (and still spawning) in this group';
  const ACTOR_HINT = 'Actor of this scenario: it stays until «Remove actor» or the end of the scenario';
  const LOGIC = new Set(['&&', '||', '!']);
  const COMPARE = new Set(['==', '!=', '<=', '>=', '<', '>']);

  let variableProvider = () => new Map();
  const variables = () => {
    try { return variableProvider() || new Map(); } catch { return new Map(); }
  };
  let tagProvider = () => new Map();
  const tags = (kind = 'mob') => {
    try { return tagProvider(kind) || new Map(); } catch { return new Map(); }
  };
  const TAG_NAME = /^[A-Za-z0-9_]{1,48}$/;

  // ---- tokens ----------------------------------------------------------
  const TOKEN = /\s+|\$\{[A-Za-z0-9_.]*\}?|@[A-Za-z0-9_]*|\d+|[A-Za-z_][A-Za-z0-9_]*|\|\||&&|==|!=|<=|>=|[<>+\-*/%!(),]|./gy;
  function tokens(text) {
    const out = [];
    TOKEN.lastIndex = 0;
    let match;
    while (TOKEN.lastIndex < text.length && (match = TOKEN.exec(text))) out.push({ text: match[0], start: match.index });
    return out;
  }

  function tokenClass(tok, next, { event, damage, vars, groups }) {
    const s = tok.text;
    if (/^\s+$/.test(s)) return '';
    if (s.startsWith('@')) return s.length > 1 && groups.has(s.slice(1)) ? 'sx-tag' : 'sx-tag is-unknown';
    if (s.startsWith('${')) {
      const name = s.slice(2, s.endsWith('}') ? -1 : undefined);
      return vars.has(name) ? 'sx-var' : 'sx-var is-unknown';
    }
    if (/^\d/.test(s)) return 'sx-num';
    if (/^[A-Za-z_]/.test(s)) {
      if (FUNCTIONS[s] && next?.text === '(') return 'sx-fn';
      if (Object.hasOwn(NAMES, s) || (damage && Object.hasOwn(DAMAGE_NAMES, s))) return 'sx-name';
      if (s === 'event_value') return event ? 'sx-event' : 'sx-bad';
      return 'sx-bad';
    }
    if (LOGIC.has(s)) return 'sx-logic';
    if (COMPARE.has(s)) return 'sx-cmp';
    if ('+-*/%'.includes(s)) return 'sx-op';
    if ('(),'.includes(s)) return 'sx-punct';
    return 'sx-bad';
  }

  function nextSolid(list, index) {
    for (let i = index + 1; i < list.length; i++) if (!/^\s+$/.test(list[i].text)) return list[i];
    return null;
  }

  /** Coloured HTML of a formula. Numbers stay plain numbers. */
  function highlight(value, { event = false, damage = false, caret = -1, errors = true } = {}) {
    const text = String(value ?? '');
    const vars = variables();
    const groups = tags();
    const list = tokens(text);
    let errorAt = -1;
    if (errors && text.trim() && !/^-?\d+$/.test(text.trim())) {
      const parsed = EC.ScenarioExpr?.parse?.(text, { allowEventValue: event, allowMobAttackDamage: damage });
      if (parsed && !parsed.ok && Number.isInteger(parsed.pos)) errorAt = parsed.pos;
    }
    // the error is drawn on the one token where the server stops reading
    const errorToken = errorAt === -1 ? -1
      : list.findIndex(tok => !/^\s+$/.test(tok.text) && tok.start + tok.text.length > errorAt);
    let html = '';
    list.forEach((tok, i) => {
      if (caret >= tok.start && caret < tok.start + tok.text.length && caret !== -1) {
        // split the token at the caret so the completion popup can anchor there
        const cut = caret - tok.start;
        const cls = tokenClass(tok, nextSolid(list, i), { event, damage, vars, groups });
        const err = i === errorToken ? ' is-error' : '';
        html += `<span class="${cls}${err}">${esc(tok.text.slice(0, cut))}</span><span class="sx-caret"></span><span class="${cls}${err}">${esc(tok.text.slice(cut))}</span>`;
        return;
      }
      const cls = tokenClass(tok, nextSolid(list, i), { event, damage, vars, groups });
      const err = i === errorToken ? ' is-error' : '';
      html += cls || err ? `<span class="${cls}${err}">${esc(tok.text)}</span>` : esc(tok.text);
    });
    if (caret === text.length) html += '<span class="sx-caret"></span>';
    if (errorAt !== -1 && errorToken === -1) html += '<span class="sx-missing" aria-hidden="true">␣</span>';
    return html;
  }

  /** Plain text with `${variable}` placeholders coloured (message texts, step hints). */
  function highlightText(value, { caret = -1 } = {}) {
    const text = String(value ?? '');
    const vars = variables();
    let html = '';
    let last = 0;
    // `${name}`, or a whole formula `${@boss}`, `${${kills} * 10}` (one nested level)
    const re = /\$\{((?:[^{}]|\$\{[^{}]*\})*)\}?/g;
    const piece = (from, to) => {
      if (caret >= from && caret < to) return esc(text.slice(from, caret)) + '<span class="sx-caret"></span>' + esc(text.slice(caret, to));
      return esc(text.slice(from, to));
    };
    let m;
    while ((m = re.exec(text))) {
      html += piece(last, m.index);
      const closed = m[0].endsWith('}');
      const cls = !closed ? 'sx-var is-open' : vars.has(m[1]) ? 'sx-var'
        : !/^[A-Za-z0-9_.]*$/.test(m[1]) && EC.ScenarioExpr?.parse?.(m[1])?.ok ? 'sx-var is-formula' : 'sx-var is-unknown';
      html += `<span class="${cls}">${piece(m.index, m.index + m[0].length)}</span>`;
      last = m.index + m[0].length;
    }
    html += piece(last, text.length);
    if (caret === text.length) html += '<span class="sx-caret"></span>';
    // a trailing newline needs one more line box to keep the mirror aligned
    return text.endsWith('\n') ? html + ' ' : html;
  }

  /** A bare variable name: known (described or used), new, or not a valid name. */
  function highlightName(value, { caret = -1 } = {}) {
    const text = String(value ?? '');
    const name = text.trim();
    const cls = !name ? '' : !/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(name) ? 'sx-bad is-error'
      : variables().has(name) ? 'sx-var' : 'sx-var is-new';
    const body = caret >= 0 && caret <= text.length
      ? esc(text.slice(0, caret)) + '<span class="sx-caret"></span>' + esc(text.slice(caret))
      : esc(text);
    return cls ? `<span class="${cls}">${body}</span>` : body;
  }

  /** A tag of a mob group or an actor: known, created here, or used before anything creates it. */
  function highlightTag(value, { caret = -1, role = 'read', kind = 'mob' } = {}) {
    const text = String(value ?? '');
    const name = text.trim();
    const cls = !name ? '' : !TAG_NAME.test(name) ? 'sx-bad is-error'
      : tags(kind).has(name) ? 'sx-tag' : role === 'spawn' ? 'sx-tag is-new' : 'sx-tag is-unknown';
    const body = caret >= 0 && caret <= text.length
      ? esc(text.slice(0, caret)) + '<span class="sx-caret"></span>' + esc(text.slice(caret))
      : esc(text);
    return cls ? `<span class="${cls}">${body}</span>` : body;
  }

  /** HTML for a summary: numbers as numbers, formulas coloured in a chip. */
  function formulaHtml(value, opts = {}) {
    if (value === undefined || value === null || value === '') return '';
    if (typeof value === 'number' || /^-?\d+$/.test(String(value).trim())) return `<span class="sx-num">${esc(value)}</span>`;
    return `<code class="sx-formula" title="${esc(t('Formula — evaluated by the server'))}">${highlight(value, opts)}</code>`;
  }

  // ---- suggestions -------------------------------------------------------
  function contextAt(text, caret, mode) {
    const before = text.slice(0, caret);
    // a name field holds exactly one bare variable name
    if (mode === 'name') return { kind: 'var', prefix: text.trim(), from: 0, whole: true };
    if (mode === 'tag') return { kind: 'tag', prefix: text.trim(), from: 0, whole: true, bare: true };
    let m = before.match(/@([A-Za-z0-9_]*)$/);
    // in a text a group is read inside `${…}`: `${@boss}`, `${hp(@boss)}`
    if (m && (mode !== 'text' || /\$\{[^{}]*$/.test(before))) return { kind: 'tag', prefix: m[1], from: caret - m[0].length };
    m = before.match(/\$\{([A-Za-z0-9_.]*)$/);
    if (m) return { kind: 'var', prefix: m[1], from: caret - m[0].length };
    m = before.match(/\$$/);
    if (m) return { kind: 'var', prefix: '', from: caret - 1 };
    if (mode === 'text') return null;
    m = before.match(/[A-Za-z_][A-Za-z0-9_]*$/);
    if (m && !/\d$/.test(before.slice(0, caret - m[0].length))) return { kind: 'any', prefix: m[0], from: caret - m[0].length };
    return null;
  }

  // Described variables first (in the author's order), then the ones that are
  // only found in the data, alphabetically.
  function variableItems(bare = false) {
    const list = [...variables()];
    const declared = list.filter(([, info]) => info?.declared);
    const found = list.filter(([, info]) => !info?.declared).sort(([a], [b]) => a.localeCompare(b));
    return [...declared, ...found].map(([name, info]) => ({
      kind: 'var', label: bare ? name : `\${${name}}`, insert: bare ? name : `\${${name}}`, key: name,
      desc: info?.description || '',
      hint: info?.writes
        ? t('Scenario variable · set in {0} place(s)', [info.writes])
        : t('Never set in this scenario — reads 0')
    }));
  }

  function tagItems(bare = false, kind = 'mob') {
    const actor = kind === 'actor';
    return [...tags(kind)].sort(([a], [b]) => a.localeCompare(b)).map(([name, info]) => ({
      kind: 'tag', label: bare ? name : `@${name}`, insert: bare ? name : `@${name}`, key: name,
      desc: info?.where ? t(actor ? 'Created in: {0}' : 'Spawned in: {0}', [info.where]) : '',
      hint: actor ? t(ACTOR_HINT) : info?.keep === 'scenario' ? t('Lives until the end of the scenario') : t(TAG_HINT)
    }));
  }

  function suggestions(ctx, { mode, event, damage = false, tagKind = 'mob' }) {
    const prefix = (ctx?.prefix || '').toLowerCase();
    if (ctx?.kind === 'tag') {
      // only a tag field can ask for actors; `@` in a formula always means mobs
      const items = tagItems(mode === 'tag', mode === 'tag' ? tagKind : 'mob');
      if (!prefix) return items;
      return [...items.filter(item => item.key.toLowerCase().startsWith(prefix)),
        ...items.filter(item => !item.key.toLowerCase().startsWith(prefix) && item.key.toLowerCase().includes(prefix))];
    }
    let items = variableItems(mode === 'name');
    if (mode !== 'text' && ctx?.kind !== 'var') {
      items = [
        ...Object.entries(NAMES).map(([name, hint]) => ({ kind: 'name', label: name, insert: name, key: name, hint: t(hint) })),
        ...(damage ? Object.entries(DAMAGE_NAMES).map(([name, hint]) => ({ kind: 'name', label: name, insert: name, key: name, hint: t(hint) })) : []),
        ...(event ? [{ kind: 'event', label: 'event_value', insert: 'event_value', key: 'event_value', hint: t(EVENT_NAME) }] : []),
        ...Object.entries(FUNCTIONS).map(([name, [sig, hint, insert]]) => ({ kind: 'fn', label: sig, insert: insert || `${name}()`, caretBack: 1, key: name, hint: t(hint) })),
        ...items,
        ...tagItems()
      ];
    }
    if (!prefix) return items;
    const starts = items.filter(item => item.key.toLowerCase().startsWith(prefix));
    const inside = items.filter(item => !starts.includes(item) && item.key.toLowerCase().includes(prefix));
    return [...starts, ...inside];
  }

  const KEYS = ['↑↓', 'Enter', 'Tab', 'Esc'];
  const KIND_LABEL = { name: 'ƒ', fn: '( )', var: '$', event: 'e', tag: '@' };
  const HEAD = {
    text: 'Variables are substituted into this text',
    name: 'Scenario variables',
    tag: 'Mob groups of this scenario',
    actor: 'Actors of this scenario',
    event: 'Formula · numbers, names, functions, variables, event_value',
    expr: 'Formula · numbers, names, functions, variables'
  };

  // ---- the popup (one for the whole page) --------------------------------
  let popup = null;
  let active = null; // { field, items, index, ctx }

  function ensurePopup() {
    if (popup) return popup;
    popup = document.createElement('div');
    popup.className = 'sx-suggest';
    popup.setAttribute('role', 'listbox');
    popup.hidden = true;
    popup.addEventListener('mousedown', event => {
      const row = event.target.closest('[data-sx-index]');
      if (!row || !active) return;
      event.preventDefault();
      accept(Number(row.dataset.sxIndex));
    });
    document.body.appendChild(popup);
    return popup;
  }

  function closePopup() {
    if (popup) popup.hidden = true;
    if (active?.field?.input) active.field.input.removeAttribute('aria-activedescendant');
    active = null;
  }

  function renderPopup() {
    const box = ensurePopup();
    const { items, index, field } = active;
    const actor = active.ctx?.kind === 'tag' && field.mode === 'tag' && field.tagKind === 'actor';
    const where = t(HEAD[actor ? 'actor' : active.ctx?.kind === 'tag' ? 'tag' : field.mode === 'expr' && field.event ? 'event' : field.mode]);
    const empty = actor
      ? 'No actors yet: give «Create actor» a tag.'
      : active.ctx?.kind === 'tag'
      ? 'No mob groups yet: give «Spawn mobs» or «Kill mobs» a tag.'
      : field.mode === 'name'
        ? 'No variables yet: type a new name or add one in the Variables panel.'
        : 'No variables yet: set them with «Change variable» or a trigger.';
    box.dataset.mode = field.mode;
    box.innerHTML = `<div class="sx-suggest-head">${esc(where)}</div>` + items.slice(0, 9).map((item, i) => `
      <div class="sx-suggest-row${i === index ? ' is-active' : ''}${item.desc ? ' has-desc' : ''}" role="option" id="sx-opt-${i}" data-sx-index="${i}" aria-selected="${i === index}">
        <span class="sx-kind sx-kind-${item.kind}">${KIND_LABEL[item.kind]}</span>
        <span class="sx-suggest-label">${esc(item.label)}</span>
        <span class="sx-suggest-hint">${esc(item.desc || item.hint)}</span>
        ${item.desc ? `<span class="sx-suggest-meta">${esc(item.hint)}</span>` : ''}
      </div>`).join('') +
      (items.length ? '' : `<div class="sx-suggest-empty">${esc(t(empty))}</div>`) +
      `<div class="sx-suggest-foot">${KEYS.map(key => `<kbd>${key}</kbd>`).join(' ')}</div>`;
    box.hidden = false;
    if (items.length) field.input.setAttribute('aria-activedescendant', `sx-opt-${index}`);
    // anchor at the caret drawn by the mirror
    field.render(true);
    const caret = field.mirror.querySelector('.sx-caret');
    const rect = field.input.getBoundingClientRect();
    const cx = caret ? caret.getBoundingClientRect().left : rect.left;
    const viewport = document.documentElement.clientWidth || window.innerWidth;
    const width = Math.min(420, viewport - 16);
    const left = Math.max(8, Math.min(cx - 12, viewport - width - 8));
    const below = rect.bottom + 4;
    box.style.width = `${width}px`;
    box.style.left = `${left}px`;
    const height = box.offsetHeight;
    box.style.top = `${below + height > window.innerHeight - 8 ? Math.max(8, rect.top - height - 4) : below}px`;
  }

  function openFor(field, { force = false } = {}) {
    const input = field.input;
    const caret = input.selectionStart ?? input.value.length;
    let ctx = contextAt(input.value, caret, field.mode);
    if (!ctx && force) ctx = { kind: field.mode === 'text' ? 'var' : field.mode === 'tag' ? 'tag' : 'any', prefix: '', from: caret, bare: true };
    if (!ctx) return closePopup();
    // a name field opened on purpose (focus, badge) lists every variable
    if (force && ctx.whole) ctx = { ...ctx, prefix: '' };
    const items = suggestions(ctx, field);
    if (ctx.whole && items.length === 1 && items[0].insert === input.value.trim() && !force) return closePopup();
    if (!items.length && ['var', 'tag'].includes(ctx.kind) && (ctx.whole ? force : !ctx.prefix)) {
      // say why nothing is offered instead of staying silent
      active = { field, items: [], index: 0, ctx };
      return renderPopup();
    }
    if (!items.length || (items.length === 1 && items[0].insert === input.value.slice(ctx.from, caret))) return closePopup();
    active = { field, items, index: 0, ctx };
    renderPopup();
  }

  function accept(index) {
    if (!active) return;
    const { field, items, ctx } = active;
    const item = items[index];
    if (!item) return closePopup();
    const input = field.input;
    const caret = input.selectionStart ?? input.value.length;
    let insert = item.insert;
    let end = ctx.whole ? input.value.length : caret;
    // completing inside `${na|}` keeps one closing brace
    if (item.kind === 'var' && input.value[end] === '}') end++;
    // in a text, a bare `$` typed before a word still becomes `${name}`
    const value = input.value.slice(0, ctx.from) + insert + input.value.slice(end);
    field.setNative(value);
    const pos = ctx.from + insert.length - (item.caretBack || 0);
    input.setSelectionRange(pos, pos);
    closePopup();
    input.dispatchEvent(new Event('input', { bubbles: true }));
    field.render();
  }

  // ---- fields ------------------------------------------------------------
  const MIRROR_PROPS = ['fontFamily', 'fontSize', 'fontWeight', 'fontStyle', 'letterSpacing', 'lineHeight', 'textTransform',
    'textIndent', 'textAlign', 'tabSize', 'paddingTop', 'paddingRight', 'paddingBottom', 'paddingLeft',
    'borderTopWidth', 'borderRightWidth', 'borderBottomWidth', 'borderLeftWidth', 'borderRadius', 'boxSizing', 'wordSpacing'];

  class Field {
    constructor(input) {
      this.input = input;
      this.mode = input.matches('[data-scenario-var-name]') ? 'name'
        : input.matches('[data-scenario-tag]') ? 'tag'
          : input.matches('[data-scenario-text-vars]') ? 'text' : 'expr';
      this.role = input.dataset.scenarioTag || 'read';
      this.tagKind = input.dataset.scenarioTagKind || 'mob';
      this.event = input.dataset.eventExpr === 'true';
      this.damage = input.dataset.damageExpr === 'true';
      this.multiline = input.localName === 'textarea';
      const host = input.parentElement;
      host.classList.add('sx-host');
      this.mirror = document.createElement('div');
      this.mirror.className = `sx-mirror${this.multiline ? ' is-multiline' : ''}`;
      this.mirror.setAttribute('aria-hidden', 'true');
      this.badge = document.createElement('button');
      this.badge.type = 'button';
      this.badge.tabIndex = -1;
      this.badge.className = `sx-badge sx-badge-${this.mode}`;
      this.badge.textContent = { text: '${}', name: '$', expr: 'ƒx', tag: '@' }[this.mode];
      this.badge.title = t({
        text: 'Variables ${name} are replaced with their values in this text. Type $ to pick one.',
        name: 'Scenario variable: pick one from the list or type a new name.',
        tag: this.tagKind === 'actor'
          ? 'Actor: pick one of the scenario or type a new tag.'
          : 'Mob group: pick one of the scenario or type a new tag. Formulas read it as @tag and hp(@tag).',
        expr: 'Accepts a number or a formula. Type a letter or $, or press Ctrl+Space for suggestions.'
      }[this.mode]);
      this.badge.addEventListener('mousedown', event => {
        event.preventDefault();
        input.focus();
        openFor(this, { force: true });
      });
      input.before(this.mirror);
      input.after(this.badge);
      input.classList.add('sx-input', `sx-input-${this.mode}`);
      this.hookValue();
      for (const type of ['input', 'focus', 'blur', 'select', 'keyup', 'click', 'scroll']) {
        input.addEventListener(type, () => this.schedule(), { passive: true });
      }
      input.addEventListener('input', () => {
        if (document.activeElement === input) openFor(this);
      });
      input.addEventListener('blur', () => { if (active?.field === this) closePopup(); });
      if (this.mode === 'name' || this.mode === 'tag') {
        // the list is the point of a name field: show it as soon as it is entered
        input.addEventListener('focus', () => openFor(this, { force: true }));
        input.addEventListener('mousedown', () => { if (document.activeElement === input && !active) openFor(this, { force: true }); });
      }
      input.addEventListener('keydown', event => this.onKey(event));
      if (typeof ResizeObserver === 'function') {
        this.resize = new ResizeObserver(() => this.schedule());
        this.resize.observe(input);
      }
      this.schedule();
    }

    hookValue() {
      const proto = Object.getPrototypeOf(this.input);
      const desc = Object.getOwnPropertyDescriptor(proto, 'value')
        || Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value');
      this.setNative = value => desc.set.call(this.input, value);
      const self = this;
      try {
        Object.defineProperty(this.input, 'value', {
          configurable: true,
          get() { return desc.get.call(this); },
          set(value) { desc.set.call(this, value); self.schedule(); }
        });
      } catch { /* a frozen element keeps working without live refresh */ }
    }

    onKey(event) {
      if (event.key === ' ' && (event.ctrlKey || event.metaKey)) {
        event.preventDefault();
        openFor(this, { force: true });
        return;
      }
      if (!active || active.field !== this) return;
      if (!active.items.length) {
        if (event.key === 'Escape') { event.preventDefault(); event.stopPropagation(); }
        if (event.key === 'Escape' || event.key === 'Enter' || event.key === 'Tab') closePopup();
        return;
      }
      const count = Math.min(active.items.length, 9);
      if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        active.index = (active.index + (event.key === 'ArrowDown' ? 1 : count - 1)) % count;
        renderPopup();
      } else if (event.key === 'Enter' || event.key === 'Tab') {
        event.preventDefault();
        event.stopPropagation();
        accept(active.index);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closePopup();
      }
    }

    schedule() {
      if (this.pending) return;
      this.pending = true;
      (root.requestAnimationFrame || setTimeout)(() => { this.pending = false; this.render(); });
    }

    layout() {
      const input = this.input;
      const style = getComputedStyle(input);
      const mirror = this.mirror.style;
      for (const prop of MIRROR_PROPS) mirror[prop] = style[prop];
      mirror.borderStyle = 'solid';
      mirror.borderColor = 'transparent';
      mirror.left = `${input.offsetLeft}px`;
      mirror.top = `${input.offsetTop}px`;
      mirror.width = `${input.offsetWidth}px`;
      mirror.height = `${input.offsetHeight}px`;
      if (this.multiline) {
        const borders = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
        const scrollbar = Math.max(0, input.offsetWidth - input.clientWidth - borders);
        mirror.paddingRight = `${parseFloat(style.paddingRight) + scrollbar}px`;
      } else {
        // a single-line input centres its text vertically and clips it at the padding
        mirror.lineHeight = `${input.clientHeight - parseFloat(style.paddingTop) - parseFloat(style.paddingBottom)}px`;
        const left = parseFloat(style.borderLeftWidth) + parseFloat(style.paddingLeft);
        const right = parseFloat(style.borderRightWidth) + parseFloat(style.paddingRight);
        mirror.clipPath = 'inset(' + [0, right, 0, left - 1].map(edge => edge + 'px').join(' ') + ')';
      }
      const badge = this.badge.style;
      badge.top = `${input.offsetTop + (this.multiline ? 6 : (input.offsetHeight - 20) / 2)}px`;
      badge.left = `${input.offsetLeft + input.offsetWidth - 30 - (this.multiline ? Math.max(0, input.offsetWidth - input.clientWidth - 2) : 0)}px`;
    }

    render(withCaret = false) {
      if (!this.input.isConnected) return this.destroy();
      if (!this.input.offsetParent) return;
      this.layout();
      const caret = withCaret ? (this.input.selectionStart ?? -1) : -1;
      this.mirror.innerHTML = this.mode === 'text'
        ? highlightText(this.input.value, { caret })
        : this.mode === 'name' ? highlightName(this.input.value, { caret })
          : this.mode === 'tag' ? highlightTag(this.input.value, { caret, role: this.role, kind: this.tagKind })
            : highlight(this.input.value, { event: this.event, damage: this.damage, caret });
      this.mirror.scrollLeft = this.input.scrollLeft;
      this.mirror.scrollTop = this.input.scrollTop;
    }

    destroy() {
      this.resize?.disconnect();
      this.mirror.remove();
      this.badge.remove();
      if (active?.field === this) closePopup();
      fields.delete(this.input);
    }
  }

  const fields = new Map();
  const SELECTOR = 'input[data-scenario-expr], input[data-scenario-text-vars], textarea[data-scenario-text-vars], input[data-scenario-var-name], input[data-scenario-tag]';

  function attach(input) {
    if (!input || fields.has(input) || !input.parentElement) return null;
    const field = new Field(input);
    fields.set(input, field);
    return field;
  }

  function scan(scope = document) {
    if (!scope) return;
    scope.querySelectorAll?.(SELECTOR).forEach(attach);
    if (scope.matches?.(SELECTOR)) attach(scope);
  }

  function refreshAll() {
    fields.forEach(field => field.schedule());
  }

  function start() {
    if (typeof document === 'undefined' || start.done) return;
    start.done = true;
    scan();
    let queued = false;
    new MutationObserver(records => {
      // own repaints (mirror text, popup rows) are not page changes
      if (records.every(record => record.target.closest?.('.sx-mirror, .sx-suggest'))) return;
      if (queued) return;
      queued = true;
      Promise.resolve().then(() => {
        queued = false;
        fields.forEach(field => { if (!field.input.isConnected) field.destroy(); });
        scan();
        refreshAll();
      });
    }).observe(document.body, { childList: true, subtree: true });
    window.addEventListener('resize', refreshAll, { passive: true });
    // a scrolling form carries the popup along; the field's own text scroll
    // (typing past the edge) must not close it
    document.addEventListener('scroll', event => {
      if (!active) return;
      if (event.target === active.field.input) return;
      const rect = active.field.input.getBoundingClientRect();
      if (rect.bottom < 0 || rect.top > window.innerHeight) closePopup();
      else renderPopup();
    }, { passive: true, capture: true });
  }

  EC.ScenarioExprInput = {
    highlight,
    highlightText,
    highlightName,
    highlightTag,
    formulaHtml,
    suggestions: (text, caret, opts = {}) => suggestions(contextAt(text, caret, opts.mode || 'expr') || { kind: 'any', prefix: '' }, { mode: 'expr', ...opts }),
    damageNames: () => ({ ...DAMAGE_NAMES }),
    variables: () => new Map(variables()),
    names: () => ({ ...NAMES }),
    functions: () => Object.keys(FUNCTIONS),
    setVariableProvider(fn) { variableProvider = typeof fn === 'function' ? fn : () => new Map(); refreshAll(); },
    tags: (kind = 'mob') => new Map(tags(kind)),
    setTagProvider(fn) { tagProvider = typeof fn === 'function' ? fn : () => new Map(); refreshAll(); },
    attach,
    refresh: refreshAll
  };

  if (typeof document !== 'undefined') {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start);
    else start();
  }
})();

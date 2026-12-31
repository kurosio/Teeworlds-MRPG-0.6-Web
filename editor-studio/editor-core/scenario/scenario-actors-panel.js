(function () {
  'use strict';

  const types = Object.freeze({ create: 'actor_create', action: 'actor_action', remove: 'actor_remove' });
  // Помощники диалогов живут в utils: второй showModal на открытом диалоге
  // бросает InvalidStateError, а в старых webview его нет вовсе. Если ядро
  // собрано не полностью (заглушка в тестах, старая сборка), работаем по месту.
  const openDialog = (dialog) => window.EditorCore.utils?.openDialog?.(dialog)
    ?? (dialog?.setAttribute?.('open', ''), false);
  const closeDialog = (dialog) => window.EditorCore.utils?.closeDialog?.(dialog)
    ?? (dialog?.hasAttribute?.('open')
      ? (dialog.removeAttribute('open'), dialog.dispatchEvent(new Event('close')), true)
      : false);
  const actorTypes = new Set(Object.values(types));
  const tagPattern = /^[A-Za-z0-9_]{1,48}$/;
  const tagOf = (value) => typeof value === 'string' ? value.trim() : '';

  function references(component) {
    if (component?.type === 'message') return [[component, 'actor_tag']];
    if (component?.type === 'camera') return [[component, 'follow_tag']];
    if (!actorTypes.has(component?.type)) return [];
    const refs = [[component, 'tag']];
    if (component.target === 'actor') refs.push([component, 'target_tag']);
    if (component.type === types.action && component.action === 'talk' && Array.isArray(component.lines)) {
      for (const line of component.lines) if (line && typeof line === 'object') refs.push([line, 'tag']);
    }
    const hasDialog = component.type === types.create ||
      (component.type === types.action && ['dialog', 'hammer_dialog'].includes(component.action));
    if (hasDialog && Array.isArray(component.dialog)) {
      for (const line of component.dialog)
        if (line && (line.speaker ?? 'actor') === 'actor') refs.push([line, 'tag']);
    }
    return refs;
  }

  function collect(steps) {
    const actors = new Map();
    for (const step of steps) {
      for (const component of step.components || []) {
        const uses = new Map();
        for (const [owner, field] of references(component)) {
          const tag = tagOf(owner[field]);
          if (!tag) continue;
          const direct = owner === component && field === 'tag';
          uses.set(tag, uses.get(tag) || direct);
        }
        for (const [tag, direct] of uses) {
          if (!actors.has(tag)) actors.set(tag, { created: false, uses: [] });
          const actor = actors.get(tag);
          if (direct && component.type === types.create) actor.created = true;
          actor.uses.push({ step, component, direct });
        }
      }
    }
    return actors;
  }

  function rename(steps, previous, next) {
    if (!tagPattern.test(next)) return 'invalid';
    if (next === previous) return '';
    const actors = collect(steps);
    if (!actors.has(previous)) return 'missing';
    if (actors.has(next)) return 'exists';
    for (const { component } of actors.get(previous).uses) {
      for (const [owner, field] of references(component)) {
        if (tagOf(owner[field]) === previous) owner[field] = next;
      }
    }
    return '';
  }

  function freeTag(actors) {
    let tag = 'actor';
    for (let i = 2; actors.has(tag); i++) tag = `actor_${i}`;
    return tag;
  }

  // Conversations. An empty tag in a line means the component's own actor (server rule).
  const speakerOf = (line, own) => tagOf(line?.tag) || own;

  // Who is most likely on stage at the step: the actors named there and in the steps above it,
  // the latest first. Removed ones are left out, the rest of the roster follows.
  function nearby(steps, stepId, roster) {
    const order = [...roster];
    const seen = new Set();
    const near = [];
    for (let i = steps.findIndex((step) => step.id === stepId); i >= 0; i--) {
      for (const component of [...(steps[i].components || [])].reverse()) {
        for (const [owner, field] of references(component)) {
          const tag = tagOf(owner[field]);
          if (!tag || seen.has(tag)) continue;
          seen.add(tag);
          if (component.type !== types.remove && order.includes(tag)) near.push(tag);
        }
      }
    }
    return [...near, ...order.filter((tag) => !near.includes(tag))];
  }

  // A new talk, ready to type into. `near` is the roster from nearby(): without an actor of its
  // own it takes the two closest ones, and the one created first (`roster`) opens the talk.
  function seedTalk(component, near, roster = near) {
    const tags = [...near];
    const order = [...roster];
    component.action = 'talk';
    if (!tagOf(component.tag)) {
      component.tag = tags.slice(0, 2).sort((a, b) => order.indexOf(a) - order.indexOf(b))[0] || '';
    }
    const own = tagOf(component.tag);
    const other = tags.find((tag) => tag !== own);
    component.lines = [{ tag: own, text: '' }, ...(other ? [{ tag: other, text: '' }] : [])];
    return component;
  }

  // The line after `index`: the one who was talked to answers. In a dialogue window the voice
  // before the last one comes back; a list with one voice keeps the usual actor line.
  function nextLine(component, key, index, roster = []) {
    const lines = component[key] || [];
    if (key === 'dialog') {
      const voice = (line) => `${line?.speaker || 'actor'}/${tagOf(line?.tag)}`;
      const other = lines.slice(0, index).reverse().find((line) => voice(line) !== voice(lines[index]));
      const speaker = other?.speaker || 'actor';
      return { speaker, ...(speaker === 'actor' && tagOf(other?.tag) ? { tag: tagOf(other.tag) } : {}), text: '' };
    }
    const own = tagOf(component.tag);
    const last = speakerOf(lines[index], own);
    const before = lines.slice(0, index).reverse().map((line) => speakerOf(line, own));
    const reply = [...before, own, ...lines.map((line) => speakerOf(line, own)), ...roster]
      .find((tag) => tag && tag !== last);
    return { tag: reply || last, text: '' };
  }

  // A script pasted into line `index`: a chat line per row. «tag: text» of an actor of the run
  // names the speaker, the others answer in turns. Blank lines from there on are filled first.
  // Returns the index of the last pasted line.
  function pasteLines(component, index, rows, roster = []) {
    const lines = component.lines;
    const blank = (line) => Boolean(line) && !String(line.text ?? '').trim();
    const actorNamed = (name) => roster.find((tag) => tag === name)
      || roster.find((tag) => tag.toLowerCase() === name.toLowerCase());
    let at = blank(lines[index]) ? index : index + 1;
    rows.forEach((row, i) => {
      const named = /^([A-Za-z0-9_]{1,48})\s*:\s*(\S.*)$/.exec(row);
      const speaker = named && actorNamed(named[1]);
      const kept = blank(lines[at]) ? lines[at] : null;
      const tag = speaker || (i === 0 && kept ? kept.tag : nextLine(component, 'lines', at - 1, roster).tag);
      lines.splice(at, kept ? 1 : 0, { ...kept, tag, text: speaker ? named[2] : row });
      at++;
    });
    return at - 1;
  }

  function mount(editor, dialog, buttons) {
    const stepSelect = dialog.querySelector('[data-actors-step]');
    const actorSelect = dialog.querySelector('[data-actors-tag]');
    const controls = dialog.querySelector('[data-actors-controls]');
    const list = dialog.querySelector('[data-actors-uses]');
    const empty = dialog.querySelector('[data-actors-empty]');
    const renameForm = dialog.querySelector('[data-actors-rename]');
    const renameInput = renameForm.elements.namedItem('tag');
    const renameError = renameForm.querySelector('[role="alert"]');
    const t = (text, args) => editor.translateText(text, args);

    const steps = () => editor.scenarioData.steps;
    // Where the author is: the only selected graph node, or the step card in view.
    const contextStep = () => editor.viewMode !== 'graph' ? editor._activeNavStepId || ''
      : editor.blueprint?.selected.size === 1 ? [...editor.blueprint.selected][0] : '';
    let seenContext = '';
    const runSteps = () => {
      const current = stepSelect.value;
      if (!current) return [];
      const scope = editor.getStepEventKey(current);
      return steps().filter(step => editor.getStepEventKey(step.id) === scope);
    };
    const option = (value, label) => {
      const node = document.createElement('option');
      node.value = value;
      node.textContent = label;
      return node;
    };

    function resetRename() {
      renameForm.reset();
      renameError.textContent = '';
      renameInput.removeAttribute('aria-invalid');
    }

    function renderUses(actors) {
      const actor = actors.get(actorSelect.value);
      controls.hidden = !actor;
      for (const button of controls.querySelectorAll('[data-actors-add]')) button.disabled = !actor?.created;
      list.replaceChildren();
      for (const { step, component, direct } of actor?.uses || []) {
        const schema = editor.allComponentTypes[component.type];
        const action = schema.fields.action?.ui.options.find(entry => entry.value === (component.action ?? 'move_to'));
        const label = t(action?.label || schema.name);
        const row = document.createElement('li');
        const edit = document.createElement('button');
        edit.type = 'button';
        edit.className = 'editor-btn editor-btn-secondary';
        edit.textContent = t('Edit');
        edit.setAttribute('aria-label', t('Edit {0} in {1}', [label, step.id]));
        edit.addEventListener('click', () => {
          closeDialog(dialog);
          editor.openEditModal(step.id, component.component_id);
        });
        const title = document.createElement('span');
        title.textContent = `${step.id} · ${direct ? label : t('Referenced by {0}', [label])}`;
        row.append(title, edit);
        list.append(row);
      }
    }

    function renderActors(preferredTag = actorSelect.value) {
      const actors = collect(runSteps());
      actorSelect.replaceChildren(...Array.from(actors, ([tag, actor]) =>
        option(tag, actor.created ? tag : t('{0} (no creation in this block)', [tag]))));
      if (actors.has(preferredTag)) actorSelect.value = preferredTag;
      actorSelect.disabled = actors.size === 0;
      empty.hidden = actors.size !== 0;
      empty.textContent = t(stepSelect.value ? 'No actors in this block.' : 'Add a step before creating actors.');
      resetRename();
      renderUses(actors);
    }

    function open() {
      if (dialog.open) return;
      // Follow the author once they moved on; otherwise keep the step chosen last time.
      const context = contextStep();
      const exists = id => steps().some(step => step.id === id);
      const preferredStep = context !== seenContext && exists(context) ? context
        : exists(stepSelect.value) ? stepSelect.value : context;
      seenContext = context;
      stepSelect.replaceChildren(...steps().map(step => {
        const scope = editor.getStepEventKey(step.id);
        const name = scope ? editor.getEventStyle(scope).label : t('Main scenario');
        return option(step.id, `${name} · ${step.id}`);
      }));
      if (exists(preferredStep)) stepSelect.value = preferredStep;
      stepSelect.disabled = !stepSelect.value;
      dialog.querySelector('[data-actors-create]').disabled = !stepSelect.value;
      renderActors();
      openDialog(dialog);
    }

    for (const button of buttons) button.addEventListener('click', open);
    dialog.querySelector('[data-actors-close]').addEventListener('click', () => closeDialog(dialog));
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) closeDialog(dialog);
    });
    stepSelect.addEventListener('change', () => renderActors());
    actorSelect.addEventListener('change', () => {
      resetRename();
      renderUses(collect(runSteps()));
    });
    function add(type, tag, preset) {
      closeDialog(dialog);
      editor.openActorDraft(stepSelect.value, type, tag, preset);
    }
    dialog.querySelector('[data-actors-create]').addEventListener('click', () => {
      const tag = freeTag(collect(runSteps()));
      add(types.create, tag);
    });
    for (const button of controls.querySelectorAll('[data-actors-add]')) {
      const kind = button.dataset.actorsAdd;
      button.addEventListener('click', () => (kind === 'talk'
        ? add(types.action, actorSelect.value, 'talk')
        : add(types[kind], actorSelect.value)));
    }
    renameForm.addEventListener('submit', (event) => {
      event.preventDefault();
      const next = renameInput.value.trim();
      const error = rename(runSteps(), actorSelect.value, next);
      if (error) {
        renameError.textContent = t(error === 'exists' ? 'This actor tag is already in use in this block.' : 'Use up to 48 Latin letters, digits or _ in a tag.');
        renameInput.setAttribute('aria-invalid', 'true');
        renameInput.focus();
        return;
      }
      if (next !== actorSelect.value) {
        editor.dirty.markDirty();
        editor.renderAll();
      }
      renderActors(next);
      actorSelect.focus();
    });
    return dialog;
  }

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.ScenarioActorsPanel = { collect, rename, freeTag, nearby, seedTalk, nextLine, pasteLines, mount };
})();

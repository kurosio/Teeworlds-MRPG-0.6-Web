(function () {
  'use strict';

  const types = Object.freeze({ create: 'actor_create', action: 'actor_action', remove: 'actor_remove' });
  const actorTypes = new Set(Object.values(types));
  const tagPattern = /^[A-Za-z0-9_]{1,48}$/;
  const tagOf = (value) => typeof value === 'string' ? value.trim() : '';

  function references(component) {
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
          dialog.close();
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
      const preferredStep = stepSelect.value || editor._activeNavStepId;
      stepSelect.replaceChildren(...steps().map(step => {
        const scope = editor.getStepEventKey(step.id);
        const name = scope ? editor.getEventStyle(scope).label : t('Main scenario');
        return option(step.id, `${name} · ${step.id}`);
      }));
      if (steps().some(step => step.id === preferredStep)) stepSelect.value = preferredStep;
      stepSelect.disabled = !stepSelect.value;
      dialog.querySelector('[data-actors-create]').disabled = !stepSelect.value;
      renderActors();
      dialog.showModal();
    }

    for (const button of buttons) button.addEventListener('click', open);
    dialog.querySelector('[data-actors-close]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
    stepSelect.addEventListener('change', () => renderActors());
    actorSelect.addEventListener('change', () => {
      resetRename();
      renderUses(collect(runSteps()));
    });
    function add(type, tag) {
      dialog.close();
      editor.openActorDraft(stepSelect.value, type, tag);
    }
    dialog.querySelector('[data-actors-create]').addEventListener('click', () => {
      const tag = freeTag(collect(runSteps()));
      add(types.create, tag);
    });
    for (const button of controls.querySelectorAll('[data-actors-add]')) {
      button.addEventListener('click', () => add(types[button.dataset.actorsAdd], actorSelect.value));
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
  window.EditorCore.ScenarioActorsPanel = { collect, rename, freeTag, mount };
})();

/* ============================================================
   Scenario editor: event-block styles, mode palettes and the
   variables panel (definitions, usages, rename, navigation).
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        isKnownScenarioEvent(eventKey) {
            return typeof eventKey === 'string' && eventKey !== 'general' &&
                Object.prototype.hasOwnProperty.call(this.scenarioEvents || {}, eventKey);
        },

        normalizeGroup(group) {
            if (!group || typeof group !== 'object') {
                return null;
            }

            const normalized = {
                ...group,
                id: typeof group.id === 'string' && group.id ? group.id : `group_${this.generateUUID()}`,
                name: typeof group.name === 'string' && group.name ? group.name : 'Group',
                steps: Array.isArray(group.steps) ? group.steps.filter(stepId => typeof stepId === 'string' && stepId) : [],
                collapsed: Boolean(group.collapsed)
            };

            if (this.isKnownScenarioEvent(group.event_key)) {
                normalized.event_key = group.event_key;
            } else {
                delete normalized.event_key;
            }

            return normalized;
        },

        getGroupEventLabel(eventKey) {
            return this.isKnownScenarioEvent(eventKey) ? (this.scenarioEvents[eventKey] || eventKey) : 'No event';
        },

        // ==================================================
        // SCENARIO EVENTS (execution blocks)
        // ==================================================
        // The server starts every event block (`on_end`, `on_recieve_objectives`, …)
        // as its own, independent scenario. Steps of one block therefore can never
        // jump into steps of another one — such a link is dead data. The editor
        // shows that separation everywhere (colour + icon per event) and refuses
        // to create links that cross an event boundary.
        // One colour/icon per event so the same block always looks the same in
        // the step list, the navigator and the graph. The palette itself lives
        // in editor-core/scenario/scenario-events.js (shared with the graph preview).
        getEventStyles() {
            return window.EditorCore?.ScenarioEvents?.COLORS || {};
        },

        getEventStyle(eventKey) {
            const isEvent = this.isKnownScenarioEvent(eventKey);
            const meta = window.EditorCore?.ScenarioEvents
                ? window.EditorCore.ScenarioEvents.style(eventKey, this.scenarioEvents)
                : { isEvent, color: '#64748b', icon: 'fa-solid fa-layer-group' };
            return {
                key: isEvent ? eventKey : '',
                isEvent,
                color: meta.color,
                icon: meta.icon,
                label: isEvent ? this.getGroupEventLabel(eventKey) : 'No event'
            };
        },

        // The event block a step is executed in: the event of its group, or the
        // base block ('') for ungrouped steps and for groups without an event.
        // Memoised because the graph asks this once per wire on every redraw;
        // `rebuildDataIndexes()` (called by renderAll) drops the cache.
        getStepEventKey(stepId) {
            if (!this._stepEventKeyCache) {
                const cache = new Map();
                const groups = Array.isArray(this.scenarioData?.editor_data?.groups)
                    ? this.scenarioData.editor_data.groups
                    : [];
                groups.forEach((group) => {
                    const key = this.isKnownScenarioEvent(group?.event_key) ? group.event_key : '';
                    (group?.steps || []).forEach((id) => cache.set(id, key));
                });
                this._stepEventKeyCache = cache;
            }
            return this._stepEventKeyCache.get(stepId) || '';
        },

        getStepEventStyle(stepId) {
            return this.getEventStyle(this.getStepEventKey(stepId));
        },

        // Links are only meaningful inside one event block.
        stepsShareEvent(fromStepId, toStepId) {
            return this.getStepEventKey(fromStepId) === this.getStepEventKey(toStepId);
        },

        // Every link that crosses an event boundary (ignored by the editor,
        // still present in the data — the user can remove it from the graph).
        getCrossEventLinks() {
            const index = this.buildLinkIndex();
            if (index) return index.crossEvent;
            const broken = [];
            (this.scenarioData?.steps || []).forEach((step) => {
                const fromKey = this.getStepEventKey(step.id);
                (step.components || []).filter(Boolean).forEach((comp) => {
                    this.getComponentLinks(comp).forEach((link) => {
                        if (link.targetId !== '::end' && this.getStepEventKey(link.targetId) !== fromKey) {
                            broken.push({
                                stepId: step.id, componentId: comp.component_id,
                                field: link.field, targetId: link.targetId,
                                fromKey, toKey: this.getStepEventKey(link.targetId)
                            });
                        }
                    });
                });
            });
            return broken;
        },

        // Explain dead links right after the action that created them
        // (dragging a step into another event, changing a group's event).
        reportCrossEventLinks() {
            this._stepEventKeyCache = null;
            const broken = this.getCrossEventLinks();
            if (broken.length === 0) return 0;
            const pair = broken[0];
            const from = this.getEventStyle(pair.fromKey).label;
            const to = this.getEventStyle(pair.toKey).label;
            const msg = broken.length > 1
                ? `Link ignored: «${from}» → «${to}» are different events (+${broken.length - 1} more).`
                : `Link ignored: «${from}» → «${to}» are different events.`;
            this.showToast(msg, 'warning');
            return broken.length;
        },

        // Only the add menu is filtered. Existing components still use allComponentTypes
        // for display, editing and saving, even after changing mode or loading older files.
        getComponentTypesByMode(mode) {
            const types = this.scenarioModes[mode]?.componentTypes || this.scenarioModes.default?.componentTypes || [];
            return Object.fromEntries(types.filter(type => this.allComponentTypes[type]).map(type => [type, this.allComponentTypes[type]]));
        },

        // The server creates a component only inside its kind and form (scenario_kind.h), so a
        // stored component the current mode does not allow is reported instead of vanishing.
        componentAllowedInMode(type, mode = this.currentMode) {
            if (!type || !Object.prototype.hasOwnProperty.call(this.allComponentTypes, type)) return false;
            const availability = EditorCore.schemas.componentAvailability?.[type];
            if (!availability) return true;
            if (availability.kinds && !availability.kinds.includes(mode)) return false;
            const form = this.scenarioModes[mode]?.form || 'single';
            return !availability.form || availability.form === form;
        },

        countComponentsOutsideMode() {
            let count = 0;
            this.scenarioData.steps.forEach(step => {
                (Array.isArray(step?.components) ? step.components : []).forEach(component => {
                    if (!this.componentAllowedInMode(component?.type)) count++;
                });
            });
            return count;
        },

        variableError(c) {
            if (c.timeout !== undefined && typeof c.timeout !== 'string' && (!Number.isInteger(c.timeout) || c.timeout < 0 || c.timeout > (EditorCore.schemas.limits?.timeoutSeconds ?? 999999)))
                return 'Enter a timeout in whole seconds from 0 to 999999.';
            if (this.allComponentTypes[c.type]?.timedObjective && c.fail_step_id && !c.timeout)
                return 'Set a positive timeout to use the timeout path.';
            const keys = ['execution_time_variable', 'route_variable', 'route_source'];
            if (c.type === 'random_variable') {
                keys.push('variable');
                if (!c.variable) return 'Enter a variable name.';
                if (c.minimum === undefined || c.maximum === undefined ||
                    (Number.isInteger(c.minimum) && Number.isInteger(c.maximum) && c.minimum > c.maximum))
                    return 'Enter whole numbers with the minimum first.';
            }
            if (c.type === 'set_variable') {
                keys.push('variable', 'source_variable');
                if (!c.variable) return 'Enter a variable name.';
                if (c.operation !== undefined && !['set','add','sub','min','max'].includes(c.operation)) return 'Choose an operation.';
            }
            if (!c.route_variable && (c.type === 'branch_variable' || c.route_source || c.less_step_id || c.equal_step_id || c.greater_step_id))
                return 'Choose a variable to compare or clear the branches.';
            for (const key of keys) {
                if (c[key] !== undefined && c[key] !== '' && (typeof c[key] !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(c[key])))
                    return 'Use up to 48 letters (A–Z, a–z), digits or underscores. Start with a letter or underscore.';
            }
            for (const key of c.type === 'set_variable' && typeof c.value !== 'string' ? ['value','route_value'] : ['route_value']) {
                if (c[key] !== undefined && (!Number.isInteger(c[key]) || c[key] < -2147483648 || c[key] > 2147483647))
                    return 'Enter an integer from −2147483648 to 2147483647.';
            }
            return '';
        },

        // Every variable the scenario writes (set/random components, trigger
        // actions) or reads (routes, timers, ${name} in formulas and texts):
        // feeds the formula colouring and completion of every input.
        // Every expression field asks for the variables while it paints; a full render paints
        // hundreds of them. One scan serves the whole task; any edit drops it (markDirty).
        cachedScenarioVariables() {
            if (!this._variablesCache) {
                this._variablesCache = this.collectScenarioVariables();
                queueMicrotask(() => { this._variablesCache = null; });
            }
            return this._variablesCache;
        },

        collectScenarioVariables() {
            const found = new Map();
            const note = (name, kind) => {
                if (typeof name !== 'string' || !/^[A-Za-z_][A-Za-z0-9_.]{0,47}$/.test(name)) return;
                const entry = found.get(name) || { writes: 0, reads: 0 };
                entry[kind]++;
                found.set(name, entry);
            };
            const scanText = value => {
                if (typeof value !== 'string') return;
                for (const match of value.matchAll(/\$\{([A-Za-z0-9_.]+)\}/g)) note(match[1], 'reads');
            };
            const scanDeep = value => {
                if (typeof value === 'string') scanText(value);
                else if (Array.isArray(value)) value.forEach(scanDeep);
                else if (value && typeof value === 'object') Object.values(value).forEach(scanDeep);
            };
            for (const step of this.scenarioData?.steps || []) {
                scanText(step?.msg_info);
                scanText(step?.timeout);
                for (const c of step?.components || []) {
                    if (!c) continue;
                    if (['set_variable', 'random_variable'].includes(c.type)) note(c.variable, 'writes');
                    for (const key of ['route_variable', 'source_variable', 'route_source', 'execution_time_variable']) note(c[key], 'reads');
                    scanDeep(c);
                }
            }
            const triggerBlocks = [this.scenarioData?.triggers, ...Object.values(this.scenarioData?.eventTriggers || {})];
            for (const block of triggerBlocks) {
                for (const trigger of Array.isArray(block) ? block : []) {
                    note(trigger?.do?.variable, 'writes');
                    scanText(trigger?.when);
                    scanText(trigger?.do?.value);
                }
            }
            const defs = typeof this.getVariableDefs === 'function' ? this.getVariableDefs() : [];
            if (!defs.length) return found;
            // described variables first, in the author's order, with their text
            const ordered = new Map();
            for (const def of defs) {
                ordered.set(def.name, { ...(found.get(def.name) || { writes: 0, reads: 0 }), declared: true, description: def.description || '' });
            }
            for (const [name, info] of found) if (!ordered.has(name)) ordered.set(name, info);
            return ordered;
        },

        //==================================================
        // SCENARIO VARIABLES (descriptions live in editor_data.variables)
        //==================================================
        // The server needs no declaration: a variable exists once something
        // writes it and reads 0 before that. The list only gives authors a
        // place to name and describe them; completion, the panel and the
        // graph column read it. Event blocks are separate runs on the
        // server, but a name keeps its meaning across them, so one list.
        getVariableDefs() {
            const list = this.scenarioData?.editor_data?.variables;
            return Array.isArray(list)
                ? list.filter(item => item && typeof item === 'object' && typeof item.name === 'string')
                : [];
        },

        setVariableDefs(list) {
            const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = { groups: [] });
            const clean = list.map(item => {
                const def = { name: item.name };
                if (item.description) def.description = item.description;
                return def;
            });
            if (clean.length) ed.variables = clean; else delete ed.variables;
        },

        isVariableName(name) {
            return typeof name === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(name);
        },

        // Adds a described variable and returns its name ('' when the name is taken).
        addVariableDef(name = '', description = '') {
            const defs = this.getVariableDefs();
            const taken = new Set(defs.map(def => def.name));
            let next = name;
            if (!next) {
                let index = defs.length + 1;
                while (taken.has(`var${index}`)) index++;
                next = `var${index}`;
            }
            if (!this.isVariableName(next) || taken.has(next)) return '';
            this.setVariableDefs([...defs, { name: next, description }]);
            this.afterVariablesChange();
            return next;
        },

        deleteVariableDef(name) {
            const defs = this.getVariableDefs();
            const next = defs.filter(def => def.name !== name);
            if (next.length === defs.length) return false;
            this.setVariableDefs(next);
            this.afterVariablesChange();
            return true;
        },

        describeVariable(name, description) {
            const defs = this.getVariableDefs();
            const def = defs.find(item => item.name === name);
            if (!def || (def.description || '') === description) return false;
            def.description = description;
            this.setVariableDefs(defs);
            this.dirty.markDirty();
            return true;
        },

        // Renames a variable everywhere it is written, read or interpolated.
        // Returns the number of changed references (the description counts too).
        renameVariable(from, to) {
            if (!this.isVariableName(from) || !this.isVariableName(to) || from === to) return 0;
            let count = 0;
            const token = new RegExp(`\\$\\{${from}\\}`, 'g');
            const text = value => value.replace(token, () => { count++; return '${' + to + '}'; });
            const deep = object => {
                for (const [key, value] of Object.entries(object)) {
                    if (typeof value === 'string') object[key] = text(value);
                    else if (value && typeof value === 'object') deep(value);
                }
            };
            const nameKeys = ['variable', 'source_variable', 'route_variable', 'route_source', 'execution_time_variable'];
            for (const step of this.scenarioData.steps || []) {
                if (!step || typeof step !== 'object') continue;
                for (const component of step.components || []) {
                    if (!component) continue;
                    for (const key of nameKeys) {
                        if (key === 'variable' && !['set_variable', 'random_variable'].includes(component.type)) continue;
                        if (component[key] === from) { component[key] = to; count++; }
                    }
                }
                deep(step);
            }
            for (const scope of ['', ...Object.keys(this.scenarioData.eventTriggers || {})]) {
                for (const trigger of this.getRunTriggers(scope) || []) {
                    if (!trigger || typeof trigger !== 'object') continue;
                    if (trigger.do?.variable === from) { trigger.do.variable = to; count++; }
                    deep(trigger);
                }
            }
            const defs = this.getVariableDefs();
            const def = defs.find(item => item.name === from);
            if (def && !defs.some(item => item.name === to)) { def.name = to; count++; }
            this.setVariableDefs(defs);
            return count;
        },

        // Where a variable is written or read: steps / components / triggers.
        variableUsages(name) {
            const uses = [];
            const token = '${' + name + '}';
            const reads = value => typeof value === 'string' && value.includes(token);
            const deep = value => typeof value === 'string' ? reads(value)
                : Array.isArray(value) ? value.some(deep)
                    : value && typeof value === 'object' ? Object.values(value).some(deep) : false;
            for (const step of this.scenarioData?.steps || []) {
                if (!step) continue;
                if (reads(step.msg_info) || reads(step.timeout)) uses.push({ stepId: step.id, kind: 'reads' });
                for (const c of step.components || []) {
                    if (!c) continue;
                    const writes = ['set_variable', 'random_variable'].includes(c.type) && c.variable === name;
                    const read = ['route_variable', 'source_variable', 'route_source', 'execution_time_variable']
                        .some(key => c[key] === name) || deep(c);
                    if (writes || read) uses.push({ stepId: step.id, componentId: c.component_id, kind: writes ? 'writes' : 'reads' });
                }
            }
            for (const scope of ['', ...Object.keys(this.scenarioData?.eventTriggers || {})]) {
                (this.getRunTriggers(scope) || []).forEach((trigger, index) => {
                    if (!trigger) return;
                    if (trigger.do?.variable === name) uses.push({ trigger: index, scope, kind: 'writes' });
                    else if (reads(trigger.when) || reads(trigger.do?.value)) uses.push({ trigger: index, scope, kind: 'reads' });
                });
            }
            return uses;
        },

        afterVariablesChange() {
            this.dirty.markDirty();
            this.updateVariableCount();
            if (this.variablePanel?.open) this.renderVariables();
            EditorCore.ScenarioExprInput?.refresh?.();
            this.refreshBlueprint?.();
        },

        updateVariableCount() {
            const count = this.variablePanel?.querySelector('[data-variable-count]');
            if (!count) return;
            const total = this.collectScenarioVariables().size;
            count.hidden = !total;
            count.textContent = total || '';
        },

        renderVariables() {
            const body = this.variablePanel?.querySelector('#sc-variable-body');
            if (!body) return;
            const E = value => this.escapeHtml(value);
            const T = text => this.translateText(text);
            const all = this.collectScenarioVariables();
            const defs = this.getVariableDefs();
            const usage = name => {
                const info = all.get(name) || { writes: 0, reads: 0 };
                const title = this.translateText('Set in {0} place(s), read in {1}', [info.writes, info.reads]);
                const cls = !info.writes && info.reads ? ' is-unset' : !info.writes && !info.reads ? ' is-unused' : '';
                return `<button type="button" class="sc-var-usage${cls}" data-var-action="show" title="${E(title)}" ${info.writes + info.reads ? '' : 'disabled'}>
                    <i class="fa-solid fa-pen" aria-hidden="true"></i>${info.writes}<i class="fa-regular fa-eye" aria-hidden="true"></i>${info.reads}</button>`;
            };
            const rows = defs.map(def => `<li class="sc-var-row" data-var="${E(def.name)}">
                    <span class="sx-kind sx-kind-var" aria-hidden="true">$</span>
                    <input class="form-input sc-var-name" data-var-name value="${E(def.name)}" maxlength="48" spellcheck="false" autocomplete="off" aria-label="${E(T('Variable name'))}">
                    <input class="form-input sc-var-desc" data-var-desc value="${E(def.description || '')}" maxlength="160" placeholder="${E(T('What it counts or stores'))}" aria-label="${E(T('Description'))}">
                    ${usage(def.name)}
                    <button type="button" class="sc-var-delete" data-var-action="delete" title="${E(T('Delete the description (the uses stay)'))}"><i class="fa-regular fa-trash-can" aria-hidden="true"></i></button>
                </li>`).join('');
            const loose = [...all.keys()].filter(name => !defs.some(def => def.name === name));
            const found = loose.length ? `<div class="sc-var-found"><span>${E(T('Used but not described:'))}</span>${loose.map(name =>
                `<button type="button" class="sx-formula" data-var-describe="${E(name)}" title="${E(T('Add a description'))}"><span class="sx-var">\${${E(name)}}</span> <i class="fa-solid fa-plus" aria-hidden="true"></i></button>`).join('')}</div>` : '';
            body.innerHTML = `${rows ? `<ul class="sc-var-list">${rows}</ul>` : `<p class="sc-var-empty">${E(T('Describe the counters of the scenario once — every formula, text and variable field then offers them with the description.'))}</p>`}
                ${found}
                <div class="sc-var-foot"><button type="button" class="editor-btn editor-btn-secondary text-sm" data-var-action="add"><i class="fa-solid fa-plus" aria-hidden="true"></i> <span>${E(T('Add variable'))}</span></button>
                <span class="sc-var-note">${E(T('Variables start at 0 in every run. Set them with «Change variable», «Roll a number» or a trigger.'))}</span></div>
                <p data-var-error role="alert"></p>`;
        },

        openVariablePanel(name = '') {
            const panel = this.variablePanel;
            if (!panel) return;
            // the async «toggle» event would re-render and steal the focus
            if (!panel.open) this.skipVariableToggle = true;
            panel.open = true;
            this.renderVariables();
            panel.scrollIntoView?.({ block: 'nearest' });
            const row = name && [...panel.querySelectorAll('[data-var]')].find(item => item.dataset.var === name);
            (row?.querySelector('[data-var-desc]') || panel.querySelector('[data-var-action="add"]'))?.focus({ preventScroll: true });
        },

        // Shows where a variable is used: the graph lights the steps up,
        // the list scrolls to the first one.
        revealVariable(name) {
            const uses = this.variableUsages(name);
            if (!uses.length) return false;
            if (this.viewMode === 'graph') {
                this.blueprint?.highlightVariable?.(name, { flash: true });
                return true;
            }
            const first = uses.find(use => use.stepId);
            if (!first) { this.openTriggerPanel(uses[0].scope, uses[0].trigger); return true; }
            const target = (first.componentId && document.getElementById(`component-item-${first.componentId}`))
                || document.getElementById(`step-card-${first.stepId}`);
            target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
            target?.classList.add('ring-2', 'ring-teal-400');
            setTimeout(() => target?.classList.remove('ring-2', 'ring-teal-400'), 1600);
            return true;
        },

        setupVariables() {
            const panel = document.getElementById('sc-variable-panel');
            if (!panel) return;
            this.variablePanel = panel;
            this.updateVariableCount();
            panel.addEventListener('toggle', () => {
                if (this.skipVariableToggle) { this.skipVariableToggle = false; return; }
                if (panel.open && panel.isConnected) this.renderVariables();
            });
            const body = panel.querySelector('#sc-variable-body');
            const error = text => { const p = body.querySelector('[data-var-error]'); if (p) p.textContent = text || ''; };
            body.addEventListener('input', ({ target }) => {
                const row = target.closest('[data-var]');
                if (!row) return;
                if (target.matches('[data-var-desc]')) {
                    this.describeVariable(row.dataset.var, target.value.trim());
                    EditorCore.ScenarioExprInput?.refresh?.();
                } else if (target.matches('[data-var-name]')) {
                    const ok = this.isVariableName(target.value.trim());
                    target.setAttribute('aria-invalid', ok ? 'false' : 'true');
                }
            });
            body.addEventListener('change', ({ target }) => {
                const row = target.closest('[data-var]');
                if (row && target.matches('[data-var-desc]') && this.viewMode === 'graph') this.refreshBlueprint();
                if (!row || !target.matches('[data-var-name]')) return;
                const from = row.dataset.var;
                const to = target.value.trim();
                if (to === from) return;
                if (!this.isVariableName(to)) {
                    error(this.translateText('Use up to 48 letters (A–Z, a–z), digits or underscores. Start with a letter or underscore.'));
                    target.value = from;
                    return;
                }
                if (this.getVariableDefs().some(def => def.name === to)) {
                    error(this.translateText('A variable with this name is already described.'));
                    target.value = from;
                    return;
                }
                const changed = this.renameVariable(from, to);
                error('');
                this.renderAll();
                this.afterVariablesChange();
                if (changed > 1) this.showToast(this.translateText('Variable renamed in {0} place(s).', [changed - 1]), 'success');
                [...body.querySelectorAll('[data-var]')].find(item => item.dataset.var === to)?.querySelector('[data-var-desc]')?.focus();
            });
            body.addEventListener('click', async event => {
                const describe = event.target.closest('[data-var-describe]');
                if (describe) {
                    const name = this.addVariableDef(describe.dataset.varDescribe);
                    if (name) this.openVariablePanel(name);
                    return;
                }
                const button = event.target.closest('[data-var-action]');
                if (!button) return;
                const name = button.closest('[data-var]')?.dataset.var;
                if (button.dataset.varAction === 'add') {
                    const added = this.addVariableDef();
                    if (added) {
                        const input = [...body.querySelectorAll('[data-var]')].find(item => item.dataset.var === added)?.querySelector('[data-var-name]');
                        input?.focus();
                        input?.select();
                    }
                } else if (button.dataset.varAction === 'delete' && name) {
                    const uses = this.variableUsages(name).length;
                    if (uses && !await EditorCore.Page.confirm(this.translateText(
                        'Delete the description of «{0}»? It is still used in {1} place(s); those uses stay.', [name, uses]))) return;
                    this.deleteVariableDef(name);
                } else if (button.dataset.varAction === 'show' && name) {
                    this.revealVariable(name);
                }
            });
        }
    });
})();

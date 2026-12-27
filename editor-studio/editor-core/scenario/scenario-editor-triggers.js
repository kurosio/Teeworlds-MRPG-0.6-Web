/* ============================================================
   Scenario editor: run-triggers panel, group policy form,
   field-error reporting for actors/components and the variable
   panel bindings.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        //==================================================
        // TRIGGERS FROM THE GRAPH
        //==================================================
        // Adds a trigger to the run of `scope` and returns its index.
        addTrigger(scope = '', patch = {}) {
            const rows = (this.getRunTriggers(scope) || []).slice();
            const trigger = { ...EditorCore.utils.cloneData(EditorCore.schemas.triggerDefault), ...patch };
            if (trigger.goto !== undefined) delete trigger.do;
            rows.push(trigger);
            this.setRunTriggers(scope, rows);
            this.updateTriggerCount();
            this.dirty.markDirty();
            if (this.triggerPanel?.open) this.renderTriggers();
            return rows.length - 1;
        },

        removeTrigger(scope, index) {
            const rows = (this.getRunTriggers(scope) || []).slice();
            if (!rows[index]) return false;
            rows.splice(index, 1);
            this.setRunTriggers(scope, rows);
            this.updateTriggerCount();
            this.dirty.markDirty();
            if (this.triggerPanel?.open) this.renderTriggers();
            return true;
        },

        openTriggerPanel(scope = '', index = 0) {
            const panel = this.triggerPanel;
            if (!panel) return;
            panel.open = true;
            this.triggerScope = scope;
            this.renderTriggers();
            panel.scrollIntoView?.({ block: 'nearest' });
            const input = [...panel.querySelectorAll('[name]')].find(field => field.name === `triggers.${index}.event`);
            input?.closest('[data-list-item]')?.scrollIntoView?.({ block: 'nearest' });
            input?.focus({ preventScroll: true });
        },

        // Formula of a summary: plain numbers stay numbers, formulas are coloured.
        formulaHtml(value, options) {
            const view = typeof EditorCore !== 'undefined' ? EditorCore.ScenarioExprInput : null;
            return view ? view.formulaHtml(value, options) : this.escapeHtml(value);
        },

        scenarioMobTags(scope) {
            return this.collectMobTagsByRun(scope).get(scope) || new Set();
        },

        scenarioActorTags(scope) {
            return this.collectActorTagsByRun(scope).get(scope) || new Set();
        },

        /**
         * Mob groups for the tag pickers and `@tag` in formulas, or the
         * actors for the actor tag pickers (`kind` 'actor'): only the run
         * being edited (a component form or the trigger list of a run),
         * because neither crosses from one run to another.
         * Map(tag -> { spawns, where, keep }).
         */
        collectScenarioTags(kind = 'mob') {
            const stepId = this.modal?.context?.stepId;
            const scope = stepId ? this.getStepEventKey(stepId)
                : this.triggerPanel?.open ? (this.triggerScope || '') : undefined;
            // every formula and tag field asks while it paints: one scan per task, as for variables
            if (!this._tagsCache) {
                this._tagsCache = new Map();
                queueMicrotask(() => { this._tagsCache = null; });
            }
            const cacheKey = `${kind} ${scope ?? '*'}`;
            if (this._tagsCache.has(cacheKey)) return this._tagsCache.get(cacheKey);
            const creators = kind === 'actor' ? ['actor_create'] : ['defeat_mobs', 'spawn_mobs'];
            const tags = new Map();
            for (const [index, step] of (this.scenarioData?.steps || []).entries()) {
                if (scope !== undefined && this.getStepEventKey(step.id) !== scope) continue;
                for (const component of step.components || []) {
                    if (!creators.includes(component?.type) || !component.tag) continue;
                    const entry = tags.get(component.tag) || { spawns: 0, where: [], keep: 'step' };
                    entry.spawns++;
                    entry.where.push(`#${index + 1} ${step.id}`);
                    if (component.keep === 'scenario') entry.keep = 'scenario';
                    tags.set(component.tag, entry);
                }
            }
            for (const entry of tags.values()) entry.where = entry.where.slice(0, 3).join(', ') + (entry.where.length > 3 ? ' …' : '');
            this._tagsCache.set(cacheKey, tags);
            return tags;
        },

        collectMobTagsByRun(scope) {
            return this.collectTagsByRun(scope, ['defeat_mobs', 'spawn_mobs']);
        },

        // an actor lives in the run that created it, like a mob group
        collectActorTagsByRun(scope) {
            return this.collectTagsByRun(scope, ['actor_create']);
        },

        // `edited` {stepId, component}: the open card stands in for its stored version (or is new)
        collectTagsByRun(scope, creators, edited) {
            const runs = new Map();
            for (const step of this.scenarioData.steps) {
                const key = this.getStepEventKey(step.id);
                if (scope !== undefined && key !== scope) continue;
                let components = step.components || [];
                if (edited?.stepId === step.id) {
                    components = components.filter(c => c.component_id !== edited.component.component_id)
                        .concat(edited.component);
                }
                for (const component of components) {
                    if (!creators.includes(component?.type) || !component.tag) continue;
                    if (!runs.has(key)) runs.set(key, new Set());
                    runs.get(key).add(component.tag);
                }
            }
            return runs;
        },

        getRunTriggers(scope) {
            return scope ? this.scenarioData.eventTriggers?.[scope] : this.scenarioData.triggers;
        },

        setRunTriggers(scope, triggers) {
            if (scope) {
                const blocks = this.scenarioData.eventTriggers ??= {};
                if (triggers.length) blocks[scope] = triggers; else delete blocks[scope];
            } else if (triggers.length) this.scenarioData.triggers = triggers;
            else delete this.scenarioData.triggers;
        },

        fillDatalist(root, id, values) {
            const list = root.querySelector(`#${id}`);
            if (list) list.replaceChildren(...[...values].sort().map(value => new Option(value, value)));
        },

        triggerFieldError(scope, ids) {
            const triggers = this.getRunTriggers(scope);
            if (triggers === undefined) return null;
            if (!Array.isArray(triggers)) return ['triggers', this.translateText('Triggers must be a list.')];
            const schema = EditorCore.schemas;
            const expressionError = EditorCore.FieldRenderer?.expressionError;
            for (const [index, trigger] of triggers.entries()) {
                const at = (field, message) => [`triggers.${index}.${field}`, this.translateText(message)];
                if (!schema.triggerEvents.includes(trigger?.event)) return at('event', 'Choose a game event.');
                for (const key of [...schema.triggerIdFilterFields, 'bot_id']) {
                    const id = trigger.filter?.[key];
                    // match the server contract: item_id/quest_id must be
                    // positive, bot_id accepts any non-negative integer
                    if (id !== undefined && (!Number.isInteger(id) || id < (key === 'bot_id' ? 0 : 1) || id > 2147483647))
                        return at(`filter.${key}`, 'Enter a whole ID.');
                }
                for (const key of schema.triggerIdFilterFields) {
                    if (trigger.filter?.[key] !== undefined && schema.triggerEventIdFields[trigger.event] !== key)
                        return at('event', 'The selected event does not support this ID filter.');
                }
                const when = expressionError?.(trigger.when, { textOnly: true, eventExpr: true });
                if (when) return at('when', when);
                // a filter or formula on a group this run never spawns never matches
                const runTags = this.scenarioMobTags(scope);
                const filterTag = trigger.filter?.tag;
                if (filterTag && !runTags.has(filterTag))
                    return [`triggers.${index}.filter.tag`, this.translateText('No mob group declares “{0}” in this run.').replace('{0}', () => filterTag)];
                for (const [key, value] of [['when', trigger.when], ['do.value', trigger.do?.value]]) {
                    const tag = typeof value === 'string' && value.includes('@')
                        ? (EditorCore.ScenarioExpr?.parse?.(value)?.tags || []).find(name => !runTags.has(name)) : null;
                    if (tag) return [`triggers.${index}.${key}`, this.translateText('No mob group declares “{0}” in this run.').replace('{0}', () => tag)];
                }
                if (trigger.goto !== undefined) {
                    if (trigger.do !== undefined || !ids.has(trigger.goto) || this.getStepEventKey(trigger.goto) !== scope)
                        return at('goto', 'Choose an existing trigger target in this run.');
                } else {
                    if (typeof trigger.do?.variable !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,47}$/.test(trigger.do.variable))
                        return at('do.variable', 'Enter a variable name starting with a Latin letter or underscore.');
                    if (trigger.do.operation !== undefined && !schema.triggerOperations.includes(trigger.do.operation))
                        return at('do.operation', 'Choose a variable operation.');
                    const value = expressionError?.(trigger.do.value, { eventExpr: true });
                    if (value) return at('do.value', value);
                }
            }
            return null;
        },

        renderTriggers() {
            const body = this.triggerPanel?.querySelector('#sc-trigger-body');
            if (!body) return;
            const scopes = ['', ...new Set([
                ...Object.keys(this.scenarioData.eventTriggers || {}),
                ...this.scenarioData.steps.map(step => this.getStepEventKey(step.id)).filter(Boolean)
            ])];
            const scope = scopes.includes(this.triggerScope) ? this.triggerScope : '';
            this.triggerScope = scope;
            const escape = value => this.escapeHtml(value);
            const triggers = this.getRunTriggers(scope);
            const draft = (Array.isArray(triggers) ? triggers : []).map(trigger => ({
                ...trigger, _action: trigger?.goto !== undefined ? 'goto' : 'do'
            }));
            const steps = this.scenarioData.steps.filter(step => this.getStepEventKey(step.id) === scope);
            const options = [{ value: '', label: escape(this.translateText('Choose a step')) }, ...steps.map(step => ({ value: step.id, label: escape(step.id) }))];
            for (const trigger of draft) {
                if (trigger.goto && !options.some(option => option.value === trigger.goto))
                    options.push({ value: trigger.goto, label: escape(this.translateText('{0} ⚠ missing').replace('{0}', () => trigger.goto)) });
            }
            const types = EditorCore.schemas.triggerField(options);
            const scopeSelect = scopes.length > 1 ? `<label class="sc-trigger-scope">Scenario block
                <select class="form-input" data-trigger-scope>${scopes.map(key =>
                    `<option value="${escape(key)}" ${key === scope ? 'selected' : ''}>${escape(key ? this.getEventStyle(key).label : 'Main scenario')}</option>`
                ).join('')}</select></label>` : '';
            const html = EditorCore.FieldRenderer.renderField({
                path: 'triggers', field: types, data: { triggers: draft }, options: EditorCore.defaults.getFieldRenderOptions()
            });
            const scroll = body.scrollTop;
            const expanded = body.dataset.scope === scope
                ? [...body.querySelectorAll('.editor-list-advanced[open]')].map(section => section.closest('[data-list-item]').dataset.listItem)
                : [];
            body.dataset.scope = scope;
            body.innerHTML = `${scopeSelect}${html}<datalist id="sc-trigger-tags"></datalist>
                <p data-trigger-error role="alert"></p>`;
            body.querySelectorAll('[data-list-item]').forEach(row => {
                if (expanded.includes(row.dataset.listItem)) row.querySelector('.editor-list-advanced')?.setAttribute('open', '');
            });
            body.scrollTop = scroll;
            this.fillDatalist(body, 'sc-trigger-tags', this.scenarioMobTags(scope));
            // db_select filters are rendered into this dynamic body: init them like the modal
            window.EditorCore?.DB?.init?.(body);
        },

        setupTriggers() {
            const panel = document.getElementById('sc-trigger-panel');
            if (!panel) return;
            this.triggerPanel = panel;
            this.updateTriggerCount();
            panel.addEventListener('toggle', () => { if (panel.open && panel.isConnected) this.renderTriggers(); });
            const body = panel.querySelector('#sc-trigger-body');
            const field = EditorCore.FieldRenderer;
            const drafts = new WeakMap();
            const currentRows = () => {
                const rows = this.getRunTriggers(this.triggerScope);
                return Array.isArray(rows) ? rows : [];
            };
            const inputAt = name => [...body.querySelectorAll('[name]')].find(input => input.name === name);
            const update = input => {
                const match = input.name?.match(/^triggers\.(\d+)\.(.+)$/);
                if (!match) return false;
                const trigger = currentRows()[Number(match[1])];
                if (!trigger || typeof trigger !== 'object') return false;
                const [, , path] = match;
                const value = field.getInputValue(input);
                if (path === '_action' || path === 'event') {
                    let draft = drafts.get(trigger);
                    if (!draft) {
                        draft = {};
                        drafts.set(trigger, draft);
                    }
                    if (path === '_action' && value === 'goto' && trigger.goto === undefined) {
                        draft.do = trigger.do;
                        trigger.goto = draft.goto ?? '';
                        delete trigger.do;
                    } else if (path === '_action' && value === 'do' && trigger.goto !== undefined) {
                        draft.goto = trigger.goto;
                        trigger.do = draft.do ?? EditorCore.utils.cloneData(EditorCore.schemas.triggerDefault.do);
                        delete trigger.goto;
                    } else if (path === 'event' && trigger.event !== value) {
                        const { triggerEventIdFields, triggerIdFilterFields } = EditorCore.schemas;
                        for (const key of triggerIdFilterFields) {
                            if (triggerEventIdFields[value] === key) {
                                if (trigger.filter?.[key] === undefined && draft[key] !== undefined)
                                    (trigger.filter ??= {})[key] = draft[key];
                            } else if (trigger.filter?.[key] !== undefined) {
                                draft[key] = trigger.filter[key];
                                delete trigger.filter[key];
                            }
                        }
                        trigger.event = value;
                    } else return false;
                } else {
                    const optional = path === 'when' || path === 'once' || path.startsWith('filter.');
                    const next = optional && (value === '' || value === false || value === 0) ? undefined : value;
                    if (Object.is(field.getValueAtPath(trigger, path), next)) return false;
                    if (next === undefined) {
                        if (path.startsWith('filter.')) delete trigger.filter?.[path.slice(7)];
                        else delete trigger[path];
                    } else field.setValueAtPath(trigger, path, next);
                }
                if (trigger.filter && !Object.keys(trigger.filter).length) delete trigger.filter;
                if (input.dataset.scenarioExpr) field.updateExpressionError(input);
                else input.removeAttribute('aria-invalid');
                if (path.startsWith('filter.')) {
                    const summary = input.closest('.editor-list-advanced')?.querySelector('summary');
                    if (summary) {
                        const count = Object.values(trigger.filter || {}).filter(Boolean).length;
                        let badge = summary.querySelector('span');
                        if (count && !badge) {
                            badge = document.createElement('span');
                            summary.append(badge);
                        }
                        if (badge) {
                            badge.textContent = count || '';
                            badge.setAttribute('aria-label', EditorCore.I18n?.t?.('Active filters') || 'Active filters');
                        }
                    }
                }
                body.querySelector('[data-trigger-error]').textContent = '';
                this.dirty.markDirty();
                return true;
            };
            body.addEventListener('input', ({ target }) => {
                if (target.tagName !== 'SELECT') update(target);
            });
            body.addEventListener('change', ({ target }) => {
                if (target.matches('[data-trigger-scope]')) {
                    this.triggerScope = target.value;
                    this.renderTriggers();
                    body.querySelector('[data-trigger-scope]')?.focus({ preventScroll: true });
                } else if (update(target) && /\.(?:event|_action)$/.test(target.name)) {
                    this.renderTriggers();
                    inputAt(target.name)?.focus({ preventScroll: true });
                }
            });
            body.addEventListener('click', event => {
                const button = event.target.closest('[data-list-action][data-list-path="triggers"]');
                if (!button) return;
                const rows = currentRows().slice();
                const add = button.dataset.listAction === 'add';
                const index = add ? rows.length : Number(button.dataset.listIndex);
                if (add) rows.push(EditorCore.utils.cloneData(EditorCore.schemas.triggerDefault));
                else rows.splice(index, 1);
                this.setRunTriggers(this.triggerScope, rows);
                this.updateTriggerCount();
                this.dirty.markDirty();
                this.renderTriggers();
                const next = inputAt(`triggers.${Math.min(index, rows.length - 1)}.event`);
                (next || body.querySelector('[data-list-action="add"]'))?.focus();
            });
        },

        updateTriggerCount() {
            const count = this.triggerPanel?.querySelector('[data-trigger-count]');
            if (!count) return;
            const rows = [this.scenarioData.triggers, ...Object.values(this.scenarioData.eventTriggers || {})];
            const total = rows.reduce((sum, row) => sum + (Array.isArray(row) ? row.length : 0), 0);
            count.hidden = !total;
            count.textContent = total || '';
        },

        // Actors: a tag, a bot, and what the chosen action needs; an action or a removal
        // needs an actor created in the same run (the server would skip it).
        actorFieldError(component, step, actorTagsByRun, tagsByRun) {
            if (!['actor_create', 'actor_action', 'actor_remove'].includes(component.type)) return null;
            const T = (text, value) => this.translateText(text).replace('{0}', () => value);
            const TAG = /^[A-Za-z0-9_]{1,48}$/;
            const tag = typeof component.tag === 'string' ? component.tag.trim() : '';
            if (!tag) return ['tag', T('Enter an actor tag.')];
            if (!TAG.test(tag)) return ['tag', T('Use up to 48 Latin letters, digits or _ in a tag.')];
            if (component.camera_smooth !== undefined && typeof component.camera_smooth !== 'boolean')
                return ['camera_smooth', T('Choose a camera transition.')];
            const scope = this.getStepEventKey(step.id);
            const known = (actorTagsByRun ? actorTagsByRun.get(scope) : this.scenarioActorTags(scope)) || new Set();
            const missing = other => T('No actor is created with “{0}” in this run.', other);
            // another actor named in a line or a target: optional, but it must exist in this run
            const otherIssue = (key, value) => {
                const other = typeof value === 'string' ? value.trim() : '';
                if (!other) return null;
                return known.has(other) ? null : [key, missing(other)];
            };
            const wholeIn = (key, min, max, message) => {
                const value = component[key];
                return value !== undefined && (!Number.isInteger(value) || value < min || value > max) ? [key, T(message)] : null;
            };
            const numberIn = (key, min, max, message) => {
                const value = component[key];
                return value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max) ? [key, T(message)] : null;
            };
            const dialogIssue = (lines, needed) => {
                if (lines !== undefined && !Array.isArray(lines)) return ['dialog', T('The dialogue must be a list of lines.')];
                const list = lines || [];
                for (const [index, line] of list.entries()) {
                    if (!['actor', 'player', 'author'].includes(line?.speaker ?? 'actor'))
                        return [`dialog.${index}.speaker`, T('Choose who speaks.')];
                    if (typeof line?.text !== 'string' || !line.text.trim())
                        return [`dialog.${index}.text`, T('Enter the line or remove it.')];
                    if ((line.speaker ?? 'actor') === 'actor') {
                        const issue = otherIssue(`dialog.${index}.tag`, line.tag);
                        if (issue) return issue;
                    }
                }
                return needed && !list.length ? ['dialog', T('Add at least one line.')] : null;
            };
            // the target of a walk, a look or a follower: an actor target needs its tag
            const targetIssue = () => {
                const target = component.target ?? 'point';
                if (!['point', 'group', 'player', 'actor'].includes(target)) return ['target', T('Choose a target.')];
                if (target === 'actor') {
                    if (!String(component.target_tag ?? '').trim()) return ['target_tag', T('Choose the target actor.')];
                    return otherIssue('target_tag', component.target_tag);
                }
                return null;
            };
            const behaviorIssue = () => {
                const behavior = component.behavior ?? 'idle';
                if (!['idle', 'patrol', 'follow'].includes(behavior)) return ['behavior', T('Choose a role.')];
                const fightIssue = () => {
                    if (component.fight !== true) return null;
                    const fightTag = String(component.fight_tag ?? '').trim();
                    if (fightTag && !(tagsByRun ? tagsByRun.get(scope) : this.scenarioMobTags(scope))?.has(fightTag))
                        return ['fight_tag', T('No mob group is tagged “{0}” in this run.', fightTag)];
                    return numberIn('radius', 64, 3000, 'Enter a radius from 64 to 3000.');
                };
                if (behavior === 'patrol') {
                    if (!Array.isArray(component.points) || !component.points.length) return ['points', T('Add at least one patrol point.')];
                    for (const [index, point] of component.points.entries()) {
                        if (point?.wait !== undefined && (!Number.isInteger(point.wait) || point.wait < 0 || point.wait > 3600))
                            return [`points.${index}.wait`, T('Enter whole seconds from 0 to 3600.')];
                    }
                }
                if (behavior === 'follow') {
                    const issue = targetIssue() || numberIn('distance', 24, 2000, 'Enter a distance from 24 to 2000.') ||
                        numberIn('catch_up', 0, 10000, 'Enter a distance from 0 to 10000.');
                    if (issue) return issue;
                }
                return fightIssue();
            };
            if (component.type === 'actor_create') {
                if (!Number.isInteger(component.bot_id) || component.bot_id < 1) return ['bot_id', T('Choose a bot.')];
                return behaviorIssue() || dialogIssue(component.dialog, false);
            }
            if (!known.has(tag)) return ['tag', missing(tag)];
            if (component.type !== 'actor_action') return null;
            const action = component.action ?? 'move_to';
            if (!EditorCore.schemas.componentSchemas.actor_action.fields.action.ui.options.some(option => option.value === action))
                return ['action', T('Choose an action.')];
            if (['move_to', 'teleport', 'look_at'].includes(action)) {
                const issue = targetIssue() || (action !== 'look_at' ? numberIn('distance', 24, 2000, 'Enter a distance from 24 to 2000.') : null);
                if (issue) return issue;
            }
            if (action === 'say' && !String(component.text ?? '').trim()) return ['text', T('Enter the text.')];
            if (action === 'dialog' || action === 'hammer_dialog') return dialogIssue(component.dialog, action === 'dialog');
            if (action === 'behavior') {
                // neither a role nor «fight»: the server refuses the whole component
                if (component.behavior === undefined && component.fight !== true)
                    return ['behavior', T('Set a role: without one the server skips this action.')];
                return behaviorIssue();
            }
            if (action === 'talk') {
                if (!Array.isArray(component.lines) || !component.lines.length) return ['lines', T('Add at least one line.')];
                for (const [index, line] of component.lines.entries()) {
                    if (typeof line?.text !== 'string' || !line.text.trim()) return [`lines.${index}.text`, T('Enter the line or remove it.')];
                    const issue = otherIssue(`lines.${index}.tag`, line.tag);
                    if (issue) return issue;
                }
                return wholeIn('interval', 1, 60, 'Enter whole seconds from 1 to 60.');
            }
            // 0 or an omitted timeout saves as the server default (10 seconds)
            if (action === 'move_to') {
                if (component.on_move_timeout !== undefined && !['teleport', 'stop'].includes(component.on_move_timeout))
                    return ['on_move_timeout', T('Choose what happens when time runs out.')];
                if (typeof component.timeout !== 'string')
                    return wholeIn('timeout', 0, EditorCore.schemas.limits?.timeoutSeconds ?? 999999, 'Enter a timeout in whole seconds from 0 to 999999.');
            }
            if (action === 'emote') return wholeIn('duration', 1, 3600, 'Enter whole seconds from 1 to 3600.');
            return null;
        },

        // group_policy is stored as a fraction (0..1); the panel edits percent.
        // A stored value above 1 is read back as percent too (50 -> 0.5), like the server.
        getGroupPolicy() {
            const policy = this.scenarioData.group_policy;
            if (!policy || typeof policy !== 'object' || Array.isArray(policy)) return null;
            const seconds = Math.floor(Number(policy.resolve_after));
            const minimum = Math.floor(Number(policy.min_participants));
            let ratio = Number(policy.min_ratio);
            if (!Number.isFinite(seconds) || !Number.isFinite(minimum) || !Number.isFinite(ratio)) return null;
            if (ratio > 1 && ratio <= 100) ratio /= 100;
            if (seconds < 1 || seconds > 86400 || minimum < 1 || minimum > 64 || ratio < 0 || ratio > 1) return null;
            return { resolve_after: seconds, min_participants: minimum, min_ratio: ratio };
        },

        updateGroupPolicyCount() {
            const count = this.groupPolicyPanel?.querySelector('[data-group-policy-count]');
            if (!count) return;
            count.hidden = !this.getGroupPolicy();
            count.textContent = count.hidden ? '' : '•';
        },

        renderGroupPolicy() {
            const body = this.groupPolicyPanel?.querySelector('#sc-group-policy-body');
            if (!body) return;
            const policy = this.getGroupPolicy();
            const t = text => this.escapeHtml(this.translateText(text));
            const number = (name, value, attrs) =>
                `<input class="form-input" type="number" name="${name}" value="${value}" ${attrs}>`;
            body.innerHTML = `
                <label><input type="checkbox" name="enabled" ${policy ? 'checked' : ''}> ${t('Require only part of the group after the deadline')}</label>
                <p>${t('Until the deadline every "whole group" check needs all participants. Afterwards it needs the larger of the minimum participants and the percent of the current roster — never more than the roster itself, so a smaller group than planned still finishes when everyone present passes.')}</p>
                <label>${t('Deadline after start (seconds)')}
                    ${number('resolve_after', policy ? policy.resolve_after : 60, 'min="1" max="86400" step="1"')}</label>
                <label>${t('Minimum participants')}
                    ${number('min_participants', policy ? policy.min_participants : 2, 'min="1" max="64" step="1"')}</label>
                <label>${t('Minimum share of the roster (%)')}
                    ${number('min_ratio_percent', policy ? Math.round(policy.min_ratio * 100) : 50, 'min="0" max="100" step="1"')}</label>`;
        },

        applyGroupPolicyForm(body) {
            const field = name => body.querySelector(`[name="${name}"]`);
            const enabled = field('enabled')?.checked;
            if (!enabled) {
                if (this.scenarioData.group_policy !== undefined) {
                    delete this.scenarioData.group_policy;
                    this.dirty.markDirty();
                }
            } else {
                const seconds = Math.min(86400, Math.max(1, Math.floor(Number(field('resolve_after')?.value) || 60)));
                const minimum = Math.min(64, Math.max(1, Math.floor(Number(field('min_participants')?.value) || 1)));
                const percent = Math.min(100, Math.max(0, Number(field('min_ratio_percent')?.value) || 0));
                this.scenarioData.group_policy = {
                    resolve_after: seconds,
                    min_participants: minimum,
                    min_ratio: percent / 100
                };
                this.dirty.markDirty();
            }
            this.updateGroupPolicyCount();
        },

        setupGroupPolicy() {
            const panel = document.getElementById('sc-group-policy-panel');
            if (!panel) return;
            this.groupPolicyPanel = panel;
            this.updateGroupPolicyCount();
            panel.addEventListener('toggle', () => { if (panel.open && panel.isConnected) this.renderGroupPolicy(); });
            const body = panel.querySelector('#sc-group-policy-body');
            body.addEventListener('input', () => this.applyGroupPolicyForm(body));
            body.addEventListener('change', () => this.applyGroupPolicyForm(body));
        },

        componentFieldError(component, step, tagsByRun, actorTagsByRun) {
            const expressions = [];
            const collect = (fields, data, prefix = '') => {
                for (const [key, field] of Object.entries(fields)) {
                    const value = data?.[key];
                    const path = prefix + key;
                    if (field.expr) expressions.push({ path, field, value });
                    if (field.itemFields && Array.isArray(value))
                        value.forEach((item, index) => collect(field.itemFields, item, `${path}.${index}.`));
                }
            };
            const fields = this.allComponentTypes[component.type]?.fields || {};
            collect(fields, component);
            const expressionError = EditorCore.FieldRenderer?.expressionError;
            if (expressionError) {
                for (const { path, field, value } of expressions) {
                    if (component.type === 'actor_action' && path === 'timeout' && typeof value === 'number') continue;
                    const error = expressionError(value, { ...field, textOnly: field.expr === 'text' });
                    if (error || (component.type === 'check' && path === 'expr' && value === undefined))
                        return [path, error || this.translateText('Enter a condition expression.')];
                }
            }
            if (component.type === 'choice') {
                if (component.mode !== undefined && !['first', 'all', 'vote'].includes(component.mode))
                    return ['mode', 'Choose a voting mode.'];
                if (Array.isArray(component.options) && (component.options.length < 2 || component.options.length > 4))
                    return ['options', 'Add between 2 and 4 options.'];
                if (component.mode === 'vote' && (!Number.isInteger(component.timeout) || component.timeout < 5))
                    return ['timeout', 'Voting needs a timeout of at least 5 seconds.'];
                if (component.mode === 'vote' && component.tie_break === 'fail_step' && !component.fail_step_id)
                    return ['fail_step_id', 'Specify a step for a tie.'];
            }
            if (component.type === 'camera') {
                const cameraError = EditorCore.ScenarioCutscenes.cameraError(component);
                if (cameraError) return cameraError;
                const tags = actorTagsByRun?.get(this.getStepEventKey(step.id)) || this.scenarioActorTags(this.getStepEventKey(step.id));
                if (component.follow_tag && !tags.has(component.follow_tag)) return ['follow_tag', 'Actor tag not found.'];
            }
            if (component.type === 'choice' && Array.isArray(component.options) && component.options.length &&
                component.options.every(option => option?.when))
                return ['options', this.translateText('Leave at least one option unconditional.')];
            if (['spawn_mobs', 'mob_condition', 'mob_control', 'mob_attack', 'mob_distance'].includes(component.type) && !component.tag?.trim?.())
                return ['tag', this.translateText('Enter a mob tag.')];
            // the server tracks only tagged mobs, so «until the end of the scenario» needs a tag
            if (component.keep === 'scenario' && !component.tag?.trim?.())
                return ['tag', this.translateText('Keeping mobs until the end of the scenario needs a mob tag.')];
            // `@tag` / `hp(@tag)` of a group nobody spawns in this run would read 0 / 100 forever
            const parse = EditorCore.ScenarioExpr?.parse;
            if (parse) {
                let known;
                for (const { path, value } of expressions) {
                    if (typeof value !== 'string' || !value.includes('@')) continue;
                    known ??= tagsByRun ? (tagsByRun.get(this.getStepEventKey(step.id)) || new Set())
                        : this.scenarioMobTags(this.getStepEventKey(step.id));
                    const tag = parse(value)?.tags?.find(name => !known.has(name));
                    if (tag) return [path, this.translateText('No mob group declares “{0}” in this run.').replace('{0}', () => tag)];
                }
            }
            const actorIssue = this.actorFieldError(component, step, actorTagsByRun, tagsByRun);
            if (actorIssue) return actorIssue;
            const world = component.type === 'world_objective';
            if (world) {
                const { mode, position, destination } = component;
                if (!fields.mode.ui.options.some(item => item.value === mode))
                    return ['mode', this.translateText('Choose an objective mode.')];
                for (const key of mode === 'escort' ? ['position', 'destination'] : ['position']) {
                    const { min, max } = fields[key].ui;
                    if (!['x', 'y'].every(axis => Number.isFinite(component[key]?.[axis]) &&
                        component[key][axis] >= min && component[key][axis] <= max))
                        return [key, this.translateText('Enter valid map coordinates.')];
                }
                if (mode === 'escort' && position.x === destination.x && position.y === destination.y)
                    return ['destination', this.translateText('Choose a destination different from the start.')];
                for (const key of mode === 'boss' ? ['hp_target'] : ['radius', 'duration']) {
                    const { min, max } = fields[key].ui;
                    const value = key === 'hp_target' && component[key] === undefined ? 0 : component[key];
                    if (!Number.isInteger(value) || value < min || value > max)
                        return [key, this.translateText('Enter a whole number from {0} to {1}.')
                            .replace('{0}', min).replace('{1}', max)];
                }
            }
            if (['mob_condition', 'mob_control', 'mob_distance'].includes(component.type) || (world && component.mode !== 'escort')) {
                const scope = this.getStepEventKey(step.id);
                const tags = tagsByRun ? tagsByRun.get(scope) : this.scenarioMobTags(scope);
                if (!tags?.has(component.tag))
                    return ['tag', this.translateText('No mob group declares “{0}” in this run.').replace('{0}', () => component.tag)];
            }
            if (component.type === 'mob_condition') {
                const keys = EditorCore.schemas.activeMobConditions(component);
                const key = keys[0];
                if (keys.length !== 1) return ['_condition', this.translateText('Choose exactly one mob condition.')];
                const range = EditorCore.schemas.mobThreshold(key);
                if (range && (!Number.isInteger(component[key]) || component[key] < range.min || component[key] > range.max))
                    return [key, this.translateText('Enter a whole number from {0} to {1}.')
                        .replace('{0}', range.min).replace('{1}', range.max)];
            }
            if (component.type === 'mob_control' && !component.despawn && component.hp_percent !== undefined && component.hp_percent !== '') {
                if (typeof component.hp_percent === 'number' && (!Number.isInteger(component.hp_percent) || component.hp_percent < 0 || component.hp_percent > 100)) {
                    return ['hp_percent', this.translateText('Enter a whole number from {0} to {1}.')
                        .replace('{0}', 0).replace('{1}', 100)];
                }
            }
            if (component.type === 'mob_distance') {
                const mode = component.target_mode ?? 'participants';
                if (!['participants', 'mob_tag'].includes(mode))
                    return ['target_mode', this.translateText('Choose a target type.')];
                if (mode === 'participants' && component.target_tag)
                    return ['target_tag', this.translateText('A target tag is only used when measuring to another mob group.')];
                if (mode === 'mob_tag') {
                    if (!component.target_tag?.trim?.())
                        return ['target_tag', this.translateText('Enter a target mob tag.')];
                    if (component.target_tag === component.tag)
                        return ['target_tag', this.translateText('Source and target mob tags must be different.')];
                    if (!tagsByRun?.get(this.getStepEventKey(step.id))?.has(component.target_tag))
                        return ['target_tag', this.translateText('No mob group declares “{0}” in this run.').replace('{0}', () => component.target_tag)];
                }
                const ranges = component.ranges;
                if (!Array.isArray(ranges) || ranges.length < 1 || ranges.length > 8)
                    return ['ranges', this.translateText('Add between 1 and 8 distance branches.')];
                let previousRadius = 0;
                for (let index = 0; index < ranges.length; index++) {
                    const range = ranges[index];
                    if (!Number.isInteger(range?.radius) || range.radius < 1 || range.radius > 99999 || range.radius <= previousRadius)
                        return [`ranges.${index}.radius`, this.translateText('Distance radii must be whole numbers and strictly increase.')];
                    if (typeof range.step_id !== 'string' || !range.step_id.trim())
                        return [`ranges.${index}.step_id`, this.translateText('Choose a target step for this distance branch.')];
                    previousRadius = range.radius;
                }
            }
            return null;
        },

        showComponentFieldError(issue) {
            const [path, message] = issue;
            const target = Array.from(this.modal.formContainer.querySelectorAll('[name]')).find(input => input.name === path);
            if (target) {
                const field = target.closest('[data-field-path]');
                field?.closest('details')?.setAttribute('open', '');
                target.setAttribute('aria-invalid', 'true');
                let error = field?.querySelector('[data-expression-error], [data-trigger-error]');
                if (!error && field) {
                    error = document.createElement('p');
                    error.dataset.triggerError = '';
                    error.setAttribute('role', 'alert');
                    field.append(error);
                }
                if (error) error.textContent = message;
                target.focus();
            }
            this.showToast(message, 'error');
        },

        bindVariablePanel(body, step) {
            const panel = body.querySelector('[data-variable-panel]');
            if (!panel) return;
            const form = panel.closest('form');
            const field = name => form.elements.namedItem(name);
            const names = new Set();
            const scope = this.getStepEventKey(step?.id);
            for (const item of this.scenarioData.steps) {
                if (this.getStepEventKey(item.id) !== scope) continue;
                for (const c of item.components || []) {
                    if (['set_variable','random_variable'].includes(c.type) && c.variable) names.add(c.variable);
                }
            }
            for (const trigger of this.getRunTriggers(scope) || []) {
                if (trigger?.do?.variable) names.add(trigger.do.variable);
            }
            for (const def of this.getVariableDefs()) names.add(def.name);
            const list = panel.querySelector('datalist');
            const tokens = form.querySelector('[data-variable-tokens]');
            for (const name of names) {
                list.appendChild(new Option(name, name));
                if (!tokens) continue;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'editor-btn editor-btn-secondary';
                button.textContent = '${' + name + '}';
                button.addEventListener('click', () => {
                    const text = field('text');
                    text.setRangeText(button.textContent, text.selectionStart, text.selectionEnd, 'end');
                    text.focus();
                    text.dispatchEvent(new Event('input', {bubbles:true}));
                });
                tokens.appendChild(button);
            }
            // variable names come from the scenario list (with descriptions)
            for (const key of ['variable','source_variable','route_variable','route_source','execution_time_variable']) {
                const input = field(key);
                if (input) {
                    input.dataset.scenarioVarName = 'true';
                    input.setAttribute('autocomplete', 'off');
                }
            }
            const t = (text, vars) => {
                const translated = EditorCore.I18n?.t?.(text, vars);
                if (translated) return translated;
                return String(text).replace(/\{(\d+)\}/g, (whole, index) => (vars?.[Number(index)] ?? whole));
            };
            const preview = panel.querySelector('output');
            const sample = panel.querySelector('[data-sample]');
            const right = panel.querySelector('[data-right]');
            const outcomes = form.querySelector('[data-outcomes]');
            const refresh = () => {
                if (outcomes) {
                    const timeoutValue = field('timeout')?.value?.trim() || '';
                    const timeout = /^-?\d+$/.test(timeoutValue) ? Number(timeoutValue) > 0 : !!timeoutValue;
                    const once = (field('expr') && !timeout) || !!field('check_once')?.checked;
                    const timed = outcomes.dataset.outcomes === 'timed';
                    const failure = field('fail_step_id')?.value;
                    const hint = outcomes.querySelector('p');
                    if (timed && !field('pass_step_id')) hint.textContent = t(failure && !timeout
                        ? 'Set a positive timeout to use the timeout path.'
                        : 'Each answer leads to its own step. This path is used only on timeout.');
                    else if (timed) hint.textContent = t(failure && !timeout ? 'Set a timeout in seconds for the second output.' :
                        'Success takes the first path. The second runs only when time expires.');
                    else if (field('true_step_id')) hint.textContent = t('Roll once. A linked result exits the step immediately. An empty path uses the normal transition.');
                    else hint.textContent = t(once ? 'Check once. An empty path uses the normal transition.' :
                        timeout ? 'Wait until success or timeout. A matching link exits the entire step.' :
                        failure ? 'Check now. A matching link exits the entire step. Otherwise continue normally.' :
                        'Wait until the check passes. Without a success link the normal chain continues.');
                    for (const select of outcomes.querySelectorAll('select')) {
                        const missing = select.name === 'fail_step_id';
                        const end = select.querySelector('option[value="::end"]');
                        if (end) end.textContent = t('End scenario');
                        const defaultLabel = t(missing && !once && (timed || !timeout) ? 'Keep waiting' : 'Continue chain');
                        select.options[0].textContent = defaultLabel;
                        select.title = select.selectedOptions[0]?.textContent || '';
                        // Spell out what the empty choice means on this card
                        // and make the reset button say where it leads back to.
                        const row = select.closest('.sc-modal-nav-row');
                        const cardHint = row?.querySelector('[data-nav-default-hint]');
                        if (cardHint) cardHint.textContent = t('Empty: {0}', [defaultLabel]);
                        const reset = row?.querySelector('[data-nav-reset]');
                        if (reset) {
                            const resetTitle = t('Reset to {0}', [defaultLabel]);
                            reset.title = resetTitle;
                            reset.setAttribute('aria-label', resetTitle);
                        }
                    }
                }
                // Keep every transition row in sync: reset button visibility
                // and the red invalid-link state follow the live select value
                // (options carry data-link-state from populateStepDropdown).
                for (const select of form.querySelectorAll('.sc-modal-nav-row select')) {
                    const row = select.closest('.sc-modal-nav-row');
                    if (!row) continue;
                    const reset = row.querySelector('[data-nav-reset]');
                    if (reset) reset.hidden = !select.value;
                    const linkState = select.selectedOptions?.[0]?.dataset?.linkState || '';
                    row.classList.toggle('is-invalid-link', !!linkState);
                    row.classList.toggle('is-missing-link', linkState === 'missing');
                    const warning = row.querySelector('[data-nav-warning]');
                    if (warning) {
                        warning.hidden = !linkState;
                        if (linkState) warning.textContent = '⚠ ' + t(linkState === 'missing'
                            ? 'Step no longer exists. Reset it to the default transition.'
                            : 'Step is in another event. Reset it to the default transition.');
                    }
                }
                const key = field('route_variable')?.value;
                const source = field('route_source')?.value;
                if (field('source_variable')) field('value').disabled = !!field('source_variable').value;
                if (!sample) return;
                field('route_value').disabled = !!source;
                right.parentElement.hidden = !source;
                right.previousElementSibling.textContent = source;
                sample.previousElementSibling.textContent = key || t('Value');
                const a = Number(sample.value), b = Number(source ? right.value : field('route_value').value);
                const branch = a < b ? 'less_step_id' : a > b ? 'greater_step_id' : 'equal_step_id';
                for (const row of panel.querySelectorAll('.sc-modal-nav-row'))
                    row.classList.toggle('sc-match', !!key && row.dataset.fieldPath === branch);
                const target = field(branch).value || field('next_step_id').value;
                preview.textContent = key ? a + (a < b ? ' < ' : a > b ? ' > ' : ' = ') + b + ' → ' +
                    (target === '::end' ? t('End scenario') : target || t('Normal transition')) : t('Enter a variable to compare');
            };
            form.addEventListener('input', refresh);
            form.addEventListener('change', refresh);
            refresh();
        }
    });
})();

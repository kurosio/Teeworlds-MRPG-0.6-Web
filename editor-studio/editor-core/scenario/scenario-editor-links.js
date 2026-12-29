/* ============================================================
   Scenario editor: link indexing/rerouting helpers, step-id and
   group-membership validation, door-key collection, component
   defaults and the component card summaries.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        showToast(message, type = 'success') {
            // Unified toast for all editors.
            EditorCore.utils.showToast(message, type);
        },

        showValidationReport(errors, warnings) {
            const lines = [];
            for (const issue of errors) {
                lines.push(`✗ ${String(issue?.message || '')}` + (issue?.field ? ` [${issue.field}]` : ''));
            }
            for (const issue of warnings) {
                lines.push(`! ${String(issue?.message || '')}` + (issue?.field ? ` [${issue.field}]` : ''));
            }
            if (!lines.length) return;
            EditorCore.Page.alert(lines.join('\n'), { title: 'Scenario validation' });
        },

        rebuildDataIndexes() {
            this.stepIndex = new Map();
            this.componentStepIndex = new Map();
            // Group membership / event keys may have changed → drop the memo.
            this._stepEventKeyCache = null;

            this.scenarioData.steps.forEach(step => {
                this.stepIndex.set(step.id, step);
                (step.components || []).forEach(component => {
                    if (component?.component_id) {
                        this.componentStepIndex.set(component.component_id, step.id);
                    }
                });
            });

            // One pass over every link: render consumers (badges, flags,
            // navigator counts, arrows) read from this instead of each
            // re-scanning the whole document per step.
            this.linkIndex = this.buildLinkIndex(this.scenarioData.steps);
        },

        // Fresh single-pass link index over the given steps (or the whole
        // scenario). Returns null when the ScenarioLinks module is absent
        // (legacy harness), letting callers fall back to direct scans.
        scenarioLinksModule() {
            return typeof EditorCore !== 'undefined' ? (EditorCore.ScenarioLinks || null) : null;
        },

        buildLinkIndex(steps) {
            const links = this.scenarioLinksModule();
            if (!links) return null;
            return links.buildIndex(steps || this.scenarioData?.steps || [], {
                fieldsOf: (component) => this.getStepLinkFields(component),
                schemaFieldsOf: (component) => this.getComponentLinkFields(component),
                nestedRefsOf: (component) => this.getNestedStepLinks(component),
                eventKeyOf: (stepId) => this.getStepEventKey(stepId)
            });
        },

        // The index built by the last rebuildDataIndexes(); builds a fresh
        // one when none exists yet (direct createStepElement calls in tests).
        getLinkIndex() {
            return this.linkIndex || this.buildLinkIndex();
        },

        // Inbound links to a step from OTHER steps (self-links excluded):
        // what the header badge and the delete dialog count.
        getInboundLinks(stepId) {
            const index = this.getLinkIndex();
            if (!index) return this.findLinksToStepIds(stepId, { excludeStepIds: new Set([stepId]) });
            return (index.inbound.get(stepId) || []).filter((link) => link.stepId !== stepId);
        },

        // Schema-declared links of one component (the display semantics
        // getComponentLinks always had), served from the index when built.
        getComponentSchemaLinks(component) {
            const index = this.linkIndex;
            if (index) return index.linksOfComponent(component).filter((link) => link.schema);
            return this.getComponentLinks(component);
        },

        findStep(stepId) { return this.stepIndex.get(stepId) || null; },

        findComponent(stepId, componentId) { return this.findStep(stepId)?.components.find(c => c.component_id === componentId); },

        findComponentStepId(componentId) {
            return this.componentStepIndex.get(componentId) || null;
        },

        getComponentLinkFields(component) {
            if (!component || typeof component !== 'object') {
                return ['next_step_id'];
            }

            // The field list depends only on the schema and on whether the
            // routing trio applies, so cache it per type+shape: this runs
            // once per component per scan. The schema identity check makes
            // a registry/mode swap recompute instead of serving stale data.
            // Callers must not mutate the returned array.
            const schema = this.componentTypes[component.type] || this.allComponentTypes[component.type] || {};
            const route = !!(component.route_variable || component.less_step_id || component.equal_step_id || component.greater_step_id);
            const cache = this._linkFieldCache || (this._linkFieldCache = new Map());
            const key = `${component.type || ''}|${route ? 1 : 0}`;
            const cached = cache.get(key);
            if (cached && cached.schema === schema) return cached.fields;

            const schemaLinks = Array.isArray(schema.linkTargets) ? schema.linkTargets.filter(Boolean) : [];
            const fallbackLinks = ['next_step_id'];
            if (route) fallbackLinks.push('less_step_id', 'equal_step_id', 'greater_step_id');
            const knownFields = [...new Set([...schemaLinks, ...fallbackLinks])];
            cache.set(key, { schema, fields: knownFields });
            return knownFields;
        },

        getComponentLinks(component, fields = this.getComponentLinkFields(component)) {
            const direct = fields
                .map((field) => ({
                    field,
                    label: field === 'next_step_id' ? '' : field.replace('_step_id', '').replaceAll('_', ' '),
                    targetId: String(component?.[field] || '').trim()
                }))
                .filter((link) => !!link.targetId);
            const nested = this.getNestedStepLinks(component)
                .filter(ref => typeof ref.owner[ref.field] === 'string' && ref.owner[ref.field].trim())
                .map(ref => ({
                    field: ref.path,
                    label: ref.label,
                    targetId: ref.owner[ref.field].trim()
                }));
            return [...direct, ...nested];
        },

        // Placeholder-aware translation for messages built in code (the
        // confirm dialog and toasts only translate whole ready strings).
        translateText(text, vars) {
            const t = typeof EditorCore !== 'undefined' ? EditorCore.I18n?.t : null;
            if (typeof t === 'function') return t(text, vars);
            return String(text).replace(/\{(\d+)\}/g, (whole, index) => (vars?.[Number(index)] ?? whole));
        },

        // Every field that can hold a step reference on a component: the
        // schema links plus any other *_step_id a stored/legacy component
        // may carry, so a reset never leaves a stray reference behind.
        getStepLinkFields(component) {
            const known = this.getComponentLinkFields(component);
            const extra = component && typeof component === 'object'
                ? Object.keys(component).filter((key) => /_step_id$/.test(key))
                : [];
            return [...new Set([...known, ...extra])];
        },

        // All links pointing at the given step(s). `excludeStepIds` skips
        // the steps being deleted themselves: their own links disappear
        // with them and must not be reported as resets.
        findLinksToStepIds(stepIds, { excludeStepIds = new Set() } = {}) {
            // Fresh index: callers run between mutations (delete dialogs,
            // resets), so a cached index could be stale by one deletion.
            const index = this.buildLinkIndex();
            const wanted = stepIds instanceof Set ? stepIds : new Set([].concat(stepIds || []));
            const links = index ? this.scenarioLinksModule().linksTo(index, stepIds, { excludeStepIds }) : [];
            (this.scenarioData?.steps || []).forEach((step) => {
                if (!step || excludeStepIds.has(step.id)) return;
                if (wanted.has(step.call_step_id)) links.push({ stepId: step.id, field: 'call_step_id',
                    owner: step, key: 'call_step_id', targetId: step.call_step_id, stepTarget: true });
                (step.components || []).filter(Boolean).forEach((component) => {
                    if (!index) this.getStepLinkFields(component).forEach((field) => {
                        const targetId = String(component[field] || '').trim();
                        if (wanted.has(targetId)) {
                            links.push({
                                stepId: step.id, componentId: component.component_id || '',
                                componentType: component.type || '', field, targetId, component
                            });
                        }
                    });
                    if (!index) for (const ref of this.getNestedStepLinks(component)) {
                        const targetId = String(ref.owner[ref.field] || '').trim();
                        if (wanted.has(targetId)) links.push({ stepId: step.id, componentId: component.component_id || '',
                            componentType: component.type || '', component, field: ref.path, owner: ref.owner, key: ref.field, targetId });
                    }
                });
            });
            return links;
        },

        // Reset every link to the given step(s) to its initial value: the
        // field is removed, so the server applies the default transition
        // (Continue chain / Keep waiting) exactly as for an empty select.
        resetLinksToStepIds(stepIds, options = {}) {
            const { keepTriggerGotos = false, ...linkOptions } = options;
            const links = this.findLinksToStepIds(stepIds, linkOptions);
            const reset = this.scenarioLinksModule()?.resetLinks;
            const result = reset ? reset(links) : (links.forEach(link => {
                if (link.owner && !link.stepTarget) link.owner[link.key] = '';
                else if (link.owner) delete link.owner[link.key];
                else delete link.component[link.field];
            }), links);
            return [...(Array.isArray(result) ? result : links), ...this.resetStepTargetsTo(stepIds, { keepTriggerGotos })];
        },

        // Step timers and trigger jumps name steps too: a deleted target
        // falls back to the default (time out → next step, trigger → nothing).
        resetStepTargetsTo(stepIds, { keepTriggerGotos = false } = {}) {
            const gone = stepIds instanceof Set ? stepIds : new Set([].concat(stepIds));
            const reset = [];
            for (const step of this.scenarioData?.steps || []) {
                for (const field of ['timeout_step_id', 'call_step_id']) {
                    if (step && gone.has(step[field])) {
                        reset.push({ stepId: step.id, field, targetId: step[field] });
                        delete step[field];
                    }
                }
            }
            // Manual deletion keeps a dangling goto visible so its owner can be
            // repointed before saving. Automatic cleanup/load repair clears it instead.
            for (const scope of ['', ...Object.keys(this.scenarioData?.eventTriggers || {})]) {
                (this.getRunTriggers(scope) || []).forEach((trigger) => {
                    if (trigger && gone.has(trigger.goto)) {
                        const targetId = trigger.goto;
                        if (!keepTriggerGotos) trigger.goto = '';
                        reset.push({ trigger: true, scope, field: 'goto', targetId, kept: keepTriggerGotos });
                    }
                });
            }
            return reset;
        },

        findDanglingLinks() {
            const index = this.buildLinkIndex();
            if (index) return index.dangling;
            const ids = new Set((this.scenarioData?.steps || []).map((step) => step?.id).filter(Boolean));
            const links = [];
            (this.scenarioData?.steps || []).forEach((step) => {
                if (!step) return;
                (step.components || []).filter(Boolean).forEach((component) => {
                    this.getStepLinkFields(component).forEach((field) => {
                        const targetId = String(component[field] || '').trim();
                        if (targetId && targetId !== '::end' && !ids.has(targetId)) {
                            links.push({
                                stepId: step.id, componentId: component.component_id || '',
                                componentType: component.type || '', field, targetId, component
                            });
                        }
                    });
                });
            });
            return links;
        },

        // Self-heal a document whose links point at steps that are gone
        // (saved by an older editor, hand-written or AI-written): reset
        // them to the default transition instead of stranding the author
        // with a "step missing" select and an unsavable scenario.
        pruneDanglingLinks() {
            const links = this.findDanglingLinks();
            links.forEach((link) => { delete link.component[link.field]; });
            return links;
        },

        formatLinkFieldLabel(field) {
            const map = {
                less_step_id: '< Less',
                equal_step_id: '= Equal',
                greater_step_id: '> Greater',
                next_step_id: 'Go to step (if needed)',
                target_step_id: 'Target step',
                true_step_id: 'Step for TRUE',
                false_step_id: 'Step for FALSE',
                in_range_step_id: 'Step in range',
                out_of_range_step_id: 'Step out of range',
                pass_step_id: 'Transition on completion',
                fail_step_id: 'Transition on timeout'
            };
            return map[field] || field.replaceAll('_', ' ');
        },

        generateUniqueId(base) {
            const normalizedBase = String(base || '').replace(/[^a-zA-Z0-9_]/g, '') || 'step';
            let newId = normalizedBase;
            let counter = 1;
            const allIds = new Set(this.scenarioData.steps.map(s => s.id));
            while (allIds.has(newId)) newId = `${normalizedBase}_${counter++}`;
            return newId;
        },

        generateUUID() { return EditorCore.utils.uuid(); },

        /**
         * Options for a link field. `eventKey` (when given, including the empty
         * string of the base block) limits the list to steps of that event —
         * a link into another event would never run. An already stored value
         * from another event is kept in the list (and marked), so opening the
         * form never silently rewrites the data.
         */
        populateStepDropdown(select, selectedValue, excludeId = null, eventKey = null) {
            const all = this.scenarioData.steps.filter(s => s.id !== excludeId);
            const options = eventKey === null
                ? all.slice()
                : all.filter(s => this.getStepEventKey(s.id) === eventKey);
            if (selectedValue && !options.some(s => s.id === selectedValue)) {
                const current = all.find(s => s.id === selectedValue);
                if (current) options.push(current);
                else if (selectedValue !== '::end') options.push({id:selectedValue, missing:true});
            }
            const optionLabel = (stepId) => {
                const style = this.getStepEventStyle(stepId);
                return style.isEvent ? `${stepId} · ${style.label}` : stepId;
            };
            select.innerHTML = `<option value="">-- Not selected --</option><option value="::end" ${selectedValue === '::end' ? 'selected' : ''}>Stop scenario (::end)</option>` + options
                .map((s) => {
                    const foreign = eventKey !== null && this.getStepEventKey(s.id) !== eventKey;
                    const linkState = s.missing ? 'missing' : foreign ? 'foreign' : '';
                    return `<option value="${EditorCore.utils.escapeHtml(s.id)}" ${linkState ? `data-link-state="${linkState}"` : ''} ${s.id === selectedValue ? 'selected' : ''}>${EditorCore.utils.escapeHtml(optionLabel(s.id))}${s.missing ? ' ⚠ missing' : foreign ? ' ⚠ other event' : ''}</option>`;
                })
                .join('');
        },

        validateAllStepIds(report = false) {
            // Validate the document model first: the DOM is only a projection and may
            // contain no step inputs in graph/embedded/headless contexts.
            const ids = new Map();
            let allValid = true;
            const steps = Array.isArray(this.scenarioData?.steps) ? this.scenarioData.steps : [];
            for (const step of steps) {
                const id = typeof step?.id === 'string' ? step.id.trim() : '';
                if (!id || id !== step.id || !/^[a-zA-Z0-9_]+$/.test(id) || ids.has(id)) {
                    allValid = false;
                    if (id && ids.has(id)) ids.get(id).invalid = true;
                    else if (id) ids.set(id, { invalid: true });
                } else {
                    ids.set(id, { invalid: false });
                }
            }

            // Preserve inline feedback for currently rendered inputs, including a value
            // that has not yet been committed by the debounced editor handler.
            const inputIds = new Map();
            const inputs = this.editorContainer?.querySelectorAll?.('.step-id-input') || [];
            inputs.forEach(input => {
                const currentId = input.value.trim();
                input.classList.remove('ring-2', 'ring-red-500');
                if (!currentId || !/^[a-zA-Z0-9_]+$/.test(currentId) || inputIds.has(currentId)) {
                    input.classList.add('ring-2', 'ring-red-500');
                    allValid = false;
                    if (inputIds.has(currentId)) inputIds.get(currentId).classList.add('ring-2', 'ring-red-500');
                } else {
                    inputIds.set(currentId, input);
                }
            });
            if (report && !allValid) {
                this.showToast('Use unique step IDs containing Latin letters, digits and underscores.', 'error');
                if (this.viewMode === 'graph') this.switchViewMode('list');
                this.editorContainer?.querySelector?.('.step-id-input.ring-red-500')?.focus();
            }
            return allValid;
        },

        validateGroupMembership() {
            const steps = Array.isArray(this.scenarioData?.steps) ? this.scenarioData.steps : [];
            const ids = new Set(steps.map(step => step?.id).filter(id => typeof id === 'string' && id));
            const groups = Array.isArray(this.scenarioData?.editor_data?.groups)
                ? this.scenarioData.editor_data.groups : [];
            const groupIds = new Set();
            // Base steps and event-run steps are independent executions. A step ID may
            // appear once in the base block and once in one event block, but not twice
            // inside the same execution block.
            const membershipByEvent = new Map();

            for (const [groupIndex, group] of groups.entries()) {
                if (!group || typeof group !== 'object' || Array.isArray(group)) {
                    this.showToast(EditorCore.I18n?.t?.('Group #{0} is invalid.', [groupIndex + 1]) || `Group #${groupIndex + 1} is invalid.`, 'error');
                    return false;
                }

                // Legacy event-only blocks can be represented as {event_key, steps}.
                // They still participate in the event membership index, but don't need
                // a graph-frame ID. Each event execution owns its own disjoint step set.
                const hasVisualGroupIdentity = typeof group.id === 'string' && group.id.length > 0;
                const eventKey = this.isKnownScenarioEvent(group.event_key) ? group.event_key : '';
                const membership = membershipByEvent.get(eventKey) || new Map();
                membershipByEvent.set(eventKey, membership);
                const groupLabel = hasVisualGroupIdentity ? group.id.trim() : `#${groupIndex + 1}`;
                if (!hasVisualGroupIdentity) {
                    if (Array.isArray(group.steps)) {
                        const local = new Set();
                        for (const stepId of group.steps) {
                            if (typeof stepId !== 'string' || !ids.has(stepId) || local.has(stepId)) {
                                this.showToast(EditorCore.I18n?.t?.('Group #{0} contains an invalid or repeated step reference.', [groupIndex + 1]) || `Group #${groupIndex + 1} contains an invalid or repeated step reference.`, 'error');
                                return false;
                            }
                            local.add(stepId);
                            const previous = membership.get(stepId);
                            if (previous) {
                                this.showToast(EditorCore.I18n?.t?.('Step “{0}” appears in both group “{1}” and group “{2}” of the same event.', [stepId, previous, groupLabel]) || `Step “${stepId}” appears in both group “${previous}” and group “${groupLabel}” of the same event.`, 'error');
                                return false;
                            }
                            membership.set(stepId, groupLabel);
                        }
                    } else if (group.steps !== undefined) {
                        this.showToast(EditorCore.I18n?.t?.('Group #{0} must contain a step list.', [groupIndex + 1]) || `Group #${groupIndex + 1} must contain a step list.`, 'error');
                        return false;
                    }
                    continue;
                }

                const groupId = group.id.trim();
                if (groupIds.has(groupId)) {
                    this.showToast(EditorCore.I18n?.t?.('Group #{0} has a missing or duplicate ID.', [groupIndex + 1]) || `Group #${groupIndex + 1} has a missing or duplicate ID.`, 'error');
                    return false;
                }
                groupIds.add(groupId);
                if (groupId !== group.id) {
                    this.showToast(EditorCore.I18n?.t?.('Group #{0} has surrounding whitespace in its ID; normalize it before saving.', [groupIndex + 1]) || `Group #${groupIndex + 1} has surrounding whitespace in its ID; normalize it before saving.`, 'error');
                    return false;
                }
                if (!Array.isArray(group.steps)) {
                    this.showToast(EditorCore.I18n?.t?.('Group “{0}” must contain a step list.', [groupId]) || `Group “${groupId}” must contain a step list.`, 'error');
                    return false;
                }
                const local = new Set();
                for (const stepId of group.steps) {
                    if (typeof stepId !== 'string' || !ids.has(stepId)) {
                        this.showToast(EditorCore.I18n?.t?.('Group “{0}” references a missing step.', [groupId]) || `Group “${groupId}” references a missing step.`, 'error');
                        return false;
                    }
                    if (local.has(stepId)) {
                        this.showToast(EditorCore.I18n?.t?.('Step “{0}” appears more than once in group “{1}”.', [stepId, groupId]) || `Step “${stepId}” appears more than once in group “${groupId}”.`, 'error');
                        return false;
                    }
                    local.add(stepId);
                    const previous = membership.get(stepId);
                    if (previous) {
                        this.showToast(EditorCore.I18n?.t?.('Step “{0}” belongs to both “{1}” and “{2}”. A step can belong to only one group within the same event.', [stepId, previous, groupId]) || `Step “${stepId}” belongs to both “${previous}” and “${groupId}”. A step can belong to only one group within the same event.`, 'error');
                        return false;
                    }
                    membership.set(stepId, groupId);
                }
            }
            return true;
        },

        collectAllDoorKeys() {
            const keys = new Set();
            this.scenarioData.steps.forEach(step => {
                (step.components || []).forEach(data => {
                    if (data.type === 'door_control' && data.action === 'create' && data.key) {
                        keys.add(data.key);
                    }
                });
            });
            return Array.from(keys);
        },

        // A loaded blueprint may still use a name the server dropped; normalisation turns it
        // into the component that replaced it before the defaults of that component apply.
        applyComponentDefaults(component) {
            if (EditorCore.schemas.normalizeComponent(component)) {
                this.convertedComponentCount = (this.convertedComponentCount || 0) + 1;
            }

            const schema = this.componentTypes[component.type] || this.allComponentTypes[component.type];
            if (['check', 'spawn_mobs', 'world_objective', 'mob_condition', 'mob_control', 'actor_create', 'actor_action', 'actor_remove'].includes(component.type)) return component;
            if (schema?.fields) {
                // Form defaults for newly created components are deliberately convenient.
                // Loaded blueprints must instead retain the server meaning of omitted fields.
                const zeroPosition = { x: 0, y: 0 };
                const loadDefaults = {
                    message: { text: '', mode: '' },
                    follow_camera: { execution_time: 0 },
                    door_control: { position: zeroPosition },
                    group_set_spawn: { position: zeroPosition },
                    group_set_lives: { value: 0 },
                    teleport: { position: zeroPosition },
                    use_chat_code: { code: '' },
                    activate_point: { position: zeroPosition, duration: 0, action_text: 'Activating Point' },
                    defeat_mobs: { mobs: [], kill_target: 0, duration: 0 }
                };
                for (const [key, value] of Object.entries(loadDefaults[component.type] || {})) {
                    if (component[key] === undefined) component[key] = EditorCore.utils.cloneData(value);
                }
                if (component.type === 'defeat_mobs' && Array.isArray(component.mobs)) {
                    for (const mob of component.mobs) {
                        if (mob && typeof mob === 'object' && mob.count === undefined) mob.count = 1;
                    }
                }
                EditorCore.schemas.applyDefaults(component, schema.fields);
            }
            return component;
        },

        createComponentDefaults(type) {
            const schema = this.componentTypes[type] || this.allComponentTypes[type];
            const defaults = schema?.fields ? EditorCore.schemas.buildDefaults(schema.fields) : {};
            if (type === 'mob_condition') defaults.all_dead = true;
            if (type === 'camera') defaults.keys = EditorCore.utils.cloneData(schema.fields.keys.default);
            // an actor component starts with the fields of its default action and behaviour only
            if (type === 'actor_action' || type === 'actor_create') {
                const { type: _, ...pruned } = EditorCore.schemas.pruneActorComponent({ type, ...defaults });
                return { type, ...pruned };
            }
            // a preset always carries the values that keep its old meaning
            return { type, ...defaults, ...(schema?.preset?.forced || {}) };
        },

        escapeHtml(value) {
            return EditorCore.utils.escapeHtml(value ?? '');
        },

        // Short suffix describing dynamic branching/timeout for condition components.
        // Outcome chips: ✓ success (green), ✗ failure (red), ⏱ timer (amber).
        // The graph draws the same outcomes as pins, so it hides these chips.
        formatBranchSuffix(data) {
            const E = (v) => this.escapeHtml(v);
            const chip = (kind, icon, body) => `<span class="sc-link is-${kind}">${icon} ${body}</span>`;
            const parts = [];
            if (data?.pass_step_id) parts.push(chip('pass', '✓', `<b>${E(data.pass_step_id)}</b>`));
            const to = data?.timeout || 0;
            if (!to && data?.fail_step_id) parts.push(chip('fail', '✗', `<b>${E(data.fail_step_id)}</b>`));
            if (typeof to === 'string' || to > 0) {
                parts.push(chip('timer', '⏱', `${this.formulaHtml(to)}<small>s</small>`));
                if (data.fail_step_id) parts.push(chip('fail', '✗', `<b>${E(data.fail_step_id)}</b>`));
            }
            return parts.length ? ` <span class="sc-links">${parts.join('')}</span>` : '';
        },

        getComponentSummary(data) {
            // Подпись собирается одной фразой через I18n.t. Если склеивать её
            // из кусков, служебные слова («на», «включен», «нет») остаются
            // русскими в английском интерфейсе: автоперевод работает только
            // с целыми текстовыми узлами.
            const E = (v) => this.escapeHtml(v);
            const T = (text, vars) => (window.EditorCore?.I18n?.t
                ? EditorCore.I18n.t(text, vars)
                : String(text).replace(/\{(\d+)\}/g, (whole, index) => (vars?.[Number(index)] ?? whole)));
            try {
                let actorTag = String(data.tag || '').trim() ? `<b>${E(String(data.tag).trim())}</b> · ` : '';
                if (data.type === 'actor_action' && data.action === 'talk') {
                    const speakers = [...new Set((Array.isArray(data.lines) ? data.lines : [])
                        .map(line => String(line?.tag || data.tag || '').trim()).filter(Boolean))];
                    if (speakers.length) actorTag = `${speakers.map(tag => `<b>${E(tag)}</b>`).join(speakers.length === 2 ? ' ↔ ' : ', ')} · `;
                }
                // what an actor does on its own; on actor_create «stand» is the default and says nothing
                const actorBehavior = (data, always = false) => {
                    const behavior = data.behavior ?? 'idle';
                    const phrase = {
                        idle: () => T('Stands'),
                        patrol: () => T(data.loop === false ? 'Patrols {0} point(s) back and forth' : 'Patrols {0} point(s) around', [data.points?.length || 0]),
                        follow: () => (data.target === 'actor' ? T('Follows <b>{0}</b>', [E(data.target_tag || '?')])
                            : data.target === 'player' ? T('Follows the nearest player') : T('Follows the group'))
                    }[behavior];
                    if (!phrase) return always ? E(behavior) : '';
                    const fights = data.fight === true
                        ? (data.fight_tag ? T('fights <b>{0}</b>', [E(data.fight_tag)]) : T('fights the scenario mobs')) : '';
                    // on actor_create a plain «stand» is the default and says nothing
                    const parts = [behavior === 'idle' && !always && fights ? '' : phrase(), fights].filter(Boolean);
                    if (behavior === 'idle' && !always && !fights) return '';
                    return always ? parts.join(' · ') : ` · ${parts.join(' · ')}`;
                };
                switch (data.type) {
                    case 'message': {
                        const text = String(data.text || '');
                        const short = text.length > 60 ? `${text.slice(0, 60)}…` : text;
                        const view = typeof EditorCore !== 'undefined' ? EditorCore.ScenarioExprInput : null;
                        return `<span class="sc-quote">${view ? view.highlightText(short) : E(short)}</span>`;
                    }
                    case 'random_variable': return `⚄ <span class="sx-var">${E(data.variable)}</span> ∈ [<span class="sx-num">${E(data.minimum)}</span>, <span class="sx-num">${E(data.maximum)}</span>]`;
                    case 'set_variable': return `<span class="sx-var">${E(data.variable)}</span> <span class="sx-op">${E(({set:'=',add:'+=',sub:'−=',min:'min',max:'max'})[data.operation] || '=')}</span> ${data.source_variable ? `<span class="sx-var">${E(data.source_variable)}</span>` : this.formulaHtml(data.value ?? 0)}`;
                    case 'branch_variable': return `<span class="sx-var">${E(data.route_variable)}</span> ⇄ ${data.route_source ? `<span class="sx-var">${E(data.route_source)}</span>` : `<span class="sx-num">${E(data.route_value ?? 0)}</span>`}`;
                    case 'branch_random': return T('Random branch: <b>{0}%</b> (T → <b>{1}</b>, F → <b>{2}</b>)', [E(data.chance_percent ?? 50), E(data.true_step_id || '?'), E(data.false_step_id || '?')]);
                    case 'door_control': return T('Action: <b>{0}</b>, Key: <b>{1}</b>', [E(data.action), E(data.key || T('none'))]);
                    case 'use_chat_code': return T('Code: "<b>{0}</b>", go to → <b>{1}</b>', [E(data.code), E(data.next_step_id || '?')]);
                    case 'restore_resources': return T('Resources: HP <b>{0}</b>, MP <b>{1}</b>, Ammo <b>{2}</b>', [data.restore_hp ? 'ON' : 'OFF', data.restore_mp ? 'ON' : 'OFF', data.restore_ammo ? 'ON' : 'OFF']);
                    case 'group_set_lives': return T('Group lives: <b>{0}</b> → <b>{1}</b>', [E(data.action || 'set'), E(data.value ?? 0)]);
                    case 'group_set_spawn': return T('Group respawn (<b>{0}, {1}</b>), {2}', [E(data.position?.x), E(data.position?.y), data.enable_spawn ? T('on') : T('off')]);
                    case 'item_condition': return T('Item: <b>{0}</b>, required: <b>{1}</b>', [E(data.item_id || '?'), E(data.required || 1)]) + this.formatBranchSuffix(data);
                    case 'quest_action': return T('Quest: <b>{0}</b>, action: <b>{1}</b>', [E(data.quest_id || '?'), E(data.action || '?')]);
                    case 'dynamic_condition': {
                        const labels = {
                            players_count: T('participants'),
                            alive_players_count: T('living participants'),
                            item_count: T('items'),
                            quest_state: T('quest')
                        };
                        const suffix = this.formatBranchSuffix(data);
                        if (data.condition_type === 'item_count') return T('Condition: <b>{0}</b>, item <b>{1}</b>, <b>{2}</b> {3} <b>{4}</b>', [E(labels[data.condition_type]), E(data.item_id || '?'), E(data.item_scope || 'any_player'), E(data.compare || '>='), E(data.value ?? 1)]) + suffix;
                        if (data.condition_type === 'quest_state') return T('Condition: <b>quest {0}</b>, state <b>{1}</b>{2}', [E(data.quest_id || '?'), E(data.quest_state || 'accepted'), data.entire_group ? T(', the whole group') : '']) + suffix;
                        return T('Condition: <b>{0}</b> {1} <b>{2}</b>{3}', [E(labels[data.condition_type] || data.condition_type || 'players_count'), E(data.compare || '>='), E(data.value ?? 1), data.invert ? T(', inverted') : '']) + suffix;
                    }
                    case 'pick_item_task': return T('Pick up item: <b>{0}</b> x <b>{1}</b>', [E(data.item?.id || '?'), E(data.item?.value || 0)]);
                    case 'world_objective': {
                        const modes = EditorCore.schemas.componentSchemas.world_objective.fields.mode.ui.options;
                        const label = T(modes.find(item => item.value === data.mode)?.label || 'World objective');
                        const goal = data.mode === 'boss' ? `${E(data.hp_target ?? 0)}%` : T('{0} seconds', [E(data.duration)]);
                        return `${data.mode === 'escort' ? '' : actorTag}${label} · ${goal}${this.formatBranchSuffix(data)}`;
                    }
                    case 'shootmarkers': return T('Markers: <b>{0}</b>', [E(data.markers?.length || 0)]);
                    case 'check': return `${this.formulaHtml(data.expr)}${this.formatBranchSuffix(data)}`;
                    case 'spawn_mobs': return `<b>${E(data.tag)}</b> · ${T('Mob templates: {0}', [data.mobs?.length || 0])} · ${data.keep === 'scenario' ? T('Kept until the end of the scenario') : T('Kept until the end of the step')}`;
                    case 'mob_condition': {
                        const key = EditorCore.schemas.activeMobConditions(data)[0];
                        const options = EditorCore.schemas.componentSchemas.mob_condition.fields._condition.ui.options;
                        const label = T(options.find(item => item.value === key)?.label || 'Condition');
                        const detail = key === 'count_alive_below' ? T('Fewer than {0} mobs alive', [E(data[key])])
                            : key?.startsWith('hp_') ? `${label} · ${E(data[key])}%` : label;
                        return `<b>${E(data.tag)}</b> · ${detail}${this.formatBranchSuffix(data)}`;
                    }
                    case 'mob_control': return `<b>${E(data.tag)}</b> · ${data.despawn ? T('Remove mobs') : [data.invulnerable === true ? T('Enable shield') : data.invulnerable === false ? T('Remove shield') : '', data.hp_percent !== undefined && data.hp_percent !== '' ? T('HP: {0}%', [this.formulaHtml(data.hp_percent)]) : '', ...(data.behavior || []).map(E)].filter(Boolean).join(' · ')}`;
                    case 'mob_attack': {
                        const shape = data.shape || 'circle';
                        const shapeLabel = T({ circle: 'Circle', rect: 'Rectangle', line: 'Straight line', cone: 'Cone' }[shape] || 'Circle');
                        const strikes = Number(data.strikes ?? 1);
                        const repeat = strikes === 0 ? T('Repeating') : strikes > 1 ? T('{0} strikes', [E(strikes)]) : '';
                        const warn = data.prepare > 0 ? ` · ${T('Warns {0} sec.', [E(data.prepare)])}` : '';
                        const pin = data.freeze === true ? ` · ${T('Frozen')}` : '';
                        return `<b>${E(data.tag)}</b> · ${shapeLabel}${warn}${repeat ? ` · ${repeat}` : ''}${pin} · ${T('Damage: {0}', [this.formulaHtml(data.damage)])}`;
                    }
                    case 'defeat_mobs': {
                        const mode = data.mode || 'annihilation';
                        const options = EditorCore.schemas.componentSchemas.defeat_mobs.fields.mode.ui.options;
                        const goal = mode === 'wave' ? (data.kill_target > 0 ? T('Kills required: {0}', [E(data.kill_target)]) : T('One kill per spawned mob'))
                            : mode === 'survival' ? T('Survive for {0} seconds', [E(data.duration ?? 0)])
                            : T(options.find(item => item.value === mode)?.label || 'Defeat all mobs');
                        return `${actorTag}${goal} · ${T('Mob templates: {0}', [data.mobs?.length || 0])}`;
                    }
                    case 'wait': return T('Wait: <b>{0}</b> sec.', [this.formulaHtml(data.duration)]);
                    case 'choice':
                    case 'rank_ending': {
                        const entries = data.type === 'choice' ? data.options : data.ranks;
                        if (!Array.isArray(entries) || !entries.length) return '';
                        const shown = entries.slice(0, 3).map(entry => {
                            const label = entry?.label || (entry?.min_score ?? '?');
                            return `${E(label)} → <b>${E(entry?.step_id || '?')}</b>`;
                        });
                        if (entries.length > shown.length) shown.push(`+${entries.length - shown.length}`);
                        return shown.join(' · ') + this.formatBranchSuffix(data);
                    }
                    case 'follow_camera': return T('To the point (<b>{0}, {1}</b>), {2}', [E(data.position?.x), E(data.position?.y), data.smooth ? T('smoothly') : T('instantly')]);
                    case 'condition_movement': return T('Reach the point (<b>{0}, {1}</b>), {2}', [E(data.position?.x), E(data.position?.y), data.entire_group ? T('the whole group') : T('one player')]) + this.formatBranchSuffix(data);
                    case 'teleport': return T('To the point (<b>{0}, {1}</b>)', [E(data.position?.x), E(data.position?.y)]);
                    case 'activate_point': return T('Text: "<b>{0}</b>", Time: <b>{1}</b> sec.', [E(data.action_text || ''), E(data.duration)]);
                    case 'dungeon_complete': return T('Dungeon completion');
                    // an untagged actor component is flagged by validation; the summary just skips the tag
                    case 'actor_create': return `${actorTag}${T('Bot <b>{0}</b> at (<b>{1}, {2}</b>)', [E(data.bot_id || '?'), E(data.position?.x), E(data.position?.y)])}${actorBehavior(data)}${data.dialog?.length ? ` · ${T('Dialogue: {0} line(s)', [data.dialog.length])}` : ''}`;
                    case 'actor_remove': return `${actorTag}${T('Remove actor')}`;
                    case 'actor_action': {
                        const at = [E(data.position?.x), E(data.position?.y)];
                        const target = data.target ?? 'point';
                        // a point keeps its coordinates; an actor or a player gets its own phrase
                        const to = (point, actor, player, group) => target === 'actor' ? T(actor, [E(data.target_tag || '?')])
                            : target === 'player' ? T(player) : target === 'group' ? T(group) : T(point, at);
                        const what = {
                            move_to: () => (data.run
                                ? to('Runs to (<b>{0}, {1}</b>)', 'Runs to <b>{0}</b>', 'Runs to the nearest player', 'Runs to the group')
                                : to('Walks to (<b>{0}, {1}</b>)', 'Walks to <b>{0}</b>', 'Walks to the nearest player', 'Walks to the group'))
                                + (data.wait === false ? ` · ${T('in the background')}` : ''),
                            wait_move: () => T('Waits until it arrives'),
                            teleport: () => to('Appears at (<b>{0}, {1}</b>)', 'Appears next to <b>{0}</b>', 'Appears next to the nearest player', 'Appears next to the group'),
                            look_at: () => to('Looks at (<b>{0}, {1}</b>)', 'Looks at <b>{0}</b>', 'Looks at the nearest player', 'Looks at the group'),
                            say: () => T('Says “{0}”', [E(String(data.text || '').slice(0, 60))]),
                            talk: () => {
                                const first = String(data.lines?.[0]?.text || '');
                                const short = first.length > 48 ? `${first.slice(0, 48)}…` : first;
                                const view = typeof EditorCore !== 'undefined' ? EditorCore.ScenarioExprInput : null;
                                return T('Talk: {0} line(s), every {1} sec.', [data.lines?.length || 0, E(data.interval ?? 3)])
                                    + (short ? ` · <span class="sc-quote">${view ? view.highlightText(short) : E(short)}</span>` : '');
                            },
                            emote: () => T('Eyes: <b>{0}</b>, {1} sec.', [E(['normal', 'pain', 'happy', 'surprise', 'angry', 'blink'][data.emote_type] ?? data.emote_type), E(data.duration ?? 2)]),
                            emoticon: () => T('Emoticon <b>{0}</b>', [E(data.emoticon_type ?? 1)]),
                            dialog: () => T('Dialogue: {0} line(s)', [data.dialog?.length || 0]),
                            hammer_dialog: () => T('Hammer dialogue: {0} line(s)', [data.dialog?.length || 0]),
                            behavior: () => actorBehavior(data, true)
                        }[data.action || 'move_to'];
                        return `${actorTag}${what ? what() : E(data.action)}`;
                    }
                    default: return ``;
                }
            } catch { return "Data error"; }
        }
    });
})();

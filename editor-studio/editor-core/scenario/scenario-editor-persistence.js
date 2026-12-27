/* ============================================================
   Scenario editor: loading and saving scenarios, building the
   runtime content and blueprint block, flushing pending edits,
   and JSON preview/import with link remapping.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        async loadScenarioList() {
            try {
                const response = await EditorCore.Http.json(this.apiUrl('action=list'));
                if (!response.ok) throw new Error(response.error || `HTTP ${response.status}`);
                const data = response.data || {};
                if (data.success && data.files.length > 0) {
                    this.scenarioSelect.innerHTML = data.files.map(file => `<option value="${EditorCore.utils.escapeHtml(file)}">${EditorCore.utils.escapeHtml(file)}</option>`).join('');
                    await this.loadScenario(data.files[0]);
                } else this.loadScenarioData({ steps: [], editor_data: { groups: [] } }, 'new_scenario.json');
            } catch (error) {
                this.showToast(`Loading the list failed: ${error.message}`, 'error');
            }
        },

        async loadScenario(filename) {
            if (!filename) return false;
            // Only the newest request may replace the document: a slow answer for a file
            // picked earlier must not land under the name of the file picked after it.
            const request = (this._loadRequest = (this._loadRequest || 0) + 1);
            try {
                const response = await EditorCore.Http.json(this.apiUrl(`file=${encodeURIComponent(filename)}`));
                if (request !== this._loadRequest) return false;
                if (!response.ok) throw new Error(response.error || `HTTP ${response.status}`);
                const data = response.data || {};
                if (data.error) throw new Error(data.error);
                this.loadScenarioData(data, filename);
                if (this.scenarioSelect) this.scenarioSelect.value = filename;
                this.showToast(`Scenario "${filename}" loaded.`, 'success');
                return true;
            } catch (error) {
                if (request !== this._loadRequest) return false;
                this.showToast(`Loading the scenario failed: ${error.message}`, 'error');
                // Keep the previous document intact when loading fails, and point the file
                // picker back at it: Save and Delete act on the picked file name.
                if (this.scenarioSelect) {
                    const known = [...this.scenarioSelect.options].some(option => option.value === this.currentFilename);
                    // nothing is open yet (the first file of the list failed): pick no file, so
                    // Save asks for a name instead of writing an empty scenario over that file
                    if (this.currentFilename && known) this.scenarioSelect.value = this.currentFilename;
                    else this.scenarioSelect.selectedIndex = -1;
                }
                return false;
            }
        },

        loadScenarioData(data, filename) {
            const raw = data;
            this.debouncedUpdate?.cancel?.();
            // Refuse malformed component entries rather than crashing halfway through loading
            // or silently deleting data on the next save.
            const blocks = [raw, ...Object.keys(this.scenarioEvents || {}).map(key => raw?.[key])];
            for (const block of blocks) {
                if (!Array.isArray(block?.steps)) continue;
                if (block.triggers !== undefined && (!Array.isArray(block.triggers) ||
                    block.triggers.some(trigger => !trigger || typeof trigger !== 'object' || Array.isArray(trigger)))) {
                    throw new Error('Invalid scenario: triggers must be an array of objects.');
                }
                for (const step of block.steps) {
                    if (!step || typeof step !== 'object' || Array.isArray(step) ||
                        (step.components !== undefined && (!Array.isArray(step.components) ||
                        step.components.some(c => !c || typeof c !== 'object' || Array.isArray(c))))) {
                        throw new Error('Invalid scenario: steps and components must be objects, and components must be an array.');
                    }
                }
            }
            const isObjectPayload = raw && typeof raw === 'object' && !Array.isArray(raw);
            const eventEntries = isObjectPayload
                ? Object.keys(this.scenarioEvents)
                    .filter((key) => key !== 'general' && Array.isArray(raw?.[key]?.steps))
                    .map((eventKey) => [eventKey, raw[eventKey]])
                : [];

            let payload = raw;
            const eventStepIdMaps = new Map();
            const baseIdMap = new Map();
            const eventTriggers = {};

            if (eventEntries.length > 0) {
                const basePayload = (isObjectPayload && Array.isArray(raw.steps))
                    ? raw
                    : { scenario_mode: null, steps: [], editor_data: { groups: [] } };

                const mergedSteps = [];
                const mergedGroups = [];
                const seenIds = new Set();

                const pushStepWithUniqueId = (sourceStep, fallbackBaseId) => {
                    const clonedStep = EditorCore.utils.cloneData(sourceStep);
                    const baseId = typeof clonedStep.id === 'string' && clonedStep.id.trim() ? clonedStep.id.trim() : fallbackBaseId;
                    let finalId = baseId;
                    let counter = 1;
                    while (seenIds.has(finalId)) {
                        finalId = `${baseId}_${counter++}`;
                    }
                    seenIds.add(finalId);
                    clonedStep.id = finalId;
                    mergedSteps.push(clonedStep);
                    return { originalId: baseId, finalId };
                };

                (Array.isArray(basePayload.steps) ? basePayload.steps : []).forEach((step, index) => {
                    if (!step || typeof step !== 'object') {
                        return;
                    }
                    const mapped = pushStepWithUniqueId(step, `step_${index + 1}`);
                    baseIdMap.set(mapped.originalId, mapped.finalId);
                });

                const baseGroups = EditorCore.ScenarioCutscenes.mergeGroups(basePayload);
                baseGroups.forEach((group) => {
                    const normalizedGroup = this.normalizeGroup(group);
                    if (!normalizedGroup) {
                        return;
                    }
                    delete normalizedGroup.event_key;
                    mergedGroups.push(normalizedGroup);
                });

                eventEntries.forEach(([eventKey, eventPayload]) => {
                    const safeEventPayload = eventPayload && typeof eventPayload === 'object' ? eventPayload : {};
                    const sourceSteps = Array.isArray(safeEventPayload.steps) ? safeEventPayload.steps : [];
                    const idMap = new Map();
                    eventStepIdMaps.set(eventKey, idMap);
                    const eventSteps = [];

                    sourceSteps.forEach((sourceStep, index) => {
                        if (!sourceStep || typeof sourceStep !== 'object') {
                            return;
                        }
                        const mapped = pushStepWithUniqueId(sourceStep, `${eventKey}_step_${index + 1}`);
                        idMap.set(mapped.originalId, mapped.finalId);
                        eventSteps.push(mergedSteps[mergedSteps.length - 1]);
                    });

                    if (Array.isArray(safeEventPayload.triggers)) {
                        eventTriggers[eventKey] = EditorCore.utils.cloneData(safeEventPayload.triggers);
                        this.remapTriggerLinks(eventTriggers[eventKey], idMap);
                    }
                    eventSteps.forEach(step => this.remapStepLinks(step, idMap));

                    const eventIds = new Set(eventSteps.map(step => step.id));
                    const sourceGroups = EditorCore.ScenarioCutscenes.mergeGroups(safeEventPayload);
                    sourceGroups.forEach((group) => {
                        const normalizedGroup = this.normalizeGroup(group);
                        if (!normalizedGroup) {
                            return;
                        }
                        normalizedGroup.event_key = eventKey;
                        if (idMap.has(normalizedGroup.skip_to)) normalizedGroup.skip_to = idMap.get(normalizedGroup.skip_to);
                        normalizedGroup.steps = normalizedGroup.steps
                            .map((stepId) => idMap.get(stepId) || stepId)
                            .filter((stepId) => eventIds.has(stepId));
                        mergedGroups.push(normalizedGroup);
                    });
                    // Hand-written server blueprints need no editor groups. Without one,
                    // these steps would be exported into the base block instead of the event.
                    const grouped = new Set(mergedGroups.filter(group => group.event_key === eventKey)
                        .flatMap(group => group.steps));
                    const missing = eventSteps.map(step => step.id).filter(id => !grouped.has(id));
                    if (missing.length) {
                        mergedGroups.push(this.normalizeGroup({event_key: eventKey, name: eventKey, steps: missing}));
                    }
                });

                payload = {
                    scenario_mode: basePayload.scenario_mode || eventEntries[0]?.[1]?.scenario_mode || null,
                    steps: mergedSteps,
                    triggers: basePayload.triggers,
                    editor_data: {
                        ...(basePayload.editor_data || {}),
                        groups: mergedGroups
                    }
                };
            }

            // Not a scenario (a bare list, null, text): refuse it before touching the document.
            // Loading an empty scenario under this name would let Save wipe the file.
            if (!payload || typeof payload !== 'object' || !Array.isArray(payload.steps)) {
                throw new Error(this.translateText('The scenario file format is invalid.'));
            }
            this.currentFilename = filename || '';

            let danglingLinks = [];
            this.scenarioData = {
                steps: payload.steps,
                ...(payload.triggers === undefined ? {} : { triggers: payload.triggers }),
                ...(payload.group_policy === undefined ? {} : { group_policy: payload.group_policy }),
                ...(Object.keys(eventTriggers).length ? { eventTriggers } : {}),
                editor_data: {
                    ...(payload.editor_data || {}),
                    groups: EditorCore.ScenarioCutscenes.mergeGroups(payload)
                        .map((group) => this.normalizeGroup(group))
                        .filter(Boolean)
                }
            };
            this.convertedComponentCount = 0;
            // Step IDs are text. A number written by hand becomes its text (links included),
            // and a repeated ID gets a free name: two steps under one ID would show as one card
            // and the save would drop the other.
            const asStepId = value => typeof value === 'number' && Number.isFinite(value) ? String(value) : value;
            const seenIds = new Set();
            let renamedIds = 0;
            this.scenarioData.steps.forEach((step, index) => {
                if (!step || typeof step !== 'object') {
                    step = { id: `invalid_step_${index}`, components: [] };
                    this.scenarioData.steps[index] = step;
                }
                step.id = asStepId(step.id);
                if (typeof step.id !== 'string' || !step.id.trim()) step.id = this.generateUniqueId(`step_${index}`);
                if (seenIds.has(step.id)) {
                    step.id = this.generateUniqueId(step.id);
                    renamedIds++;
                }
                seenIds.add(step.id);
                step.timeout_step_id = asStepId(step.timeout_step_id);
                if (step.timeout_step_id === undefined) delete step.timeout_step_id;
                if (!Array.isArray(step.components)) {
                    step.components = [];
                }
                step.components.forEach(c => {
                    this.applyComponentDefaults(c);
                    if (!c.component_id) c.component_id = this.generateUUID();
                    for (const field of this.getStepLinkFields(c)) c[field] = asStepId(c[field]);
                });
            });
            for (const scope of ['', ...Object.keys(this.scenarioData.eventTriggers || {})]) {
                for (const trigger of this.getRunTriggers(scope) || []) {
                    if (trigger && typeof trigger === 'object' && trigger.goto !== undefined) trigger.goto = asStepId(trigger.goto);
                }
            }
            // A file saved by an older editor (or written by hand) may
            // still link to steps that were deleted back then. Reset
            // those links to the default transition right away instead
            // of leaving "step missing" selects that block saving.
            danglingLinks = this.pruneDanglingLinks();
            // the same for step timers and trigger jumps
            const stepIds = new Set(this.scenarioData.steps.map(step => step.id));
            const missingTargets = new Set();
            for (const step of this.scenarioData.steps) missingTargets.add(step.timeout_step_id);
            for (const scope of ['', ...Object.keys(this.scenarioData.eventTriggers || {})]) {
                for (const trigger of this.getRunTriggers(scope) || []) missingTargets.add(trigger?.goto);
            }
            for (const id of missingTargets) {
                if (typeof id !== 'string' || !id || id === '::end' || stepIds.has(id)) missingTargets.delete(id);
            }
            if (missingTargets.size) danglingLinks.push(...this.resetStepTargetsTo(missingTargets));

            // Load the graph layout. Preferred source is the separate
            // top-level `blueprint` block; fall back to a legacy
            // editor_data.blueprint for older files. This never affects
            // the steps/components structure.
            this.applyBlueprintBlock(raw, payload, eventStepIdMaps, baseIdMap);
            this.triggerScope = '';
            this.applyMode(this.detectModeFromScenarioData(payload));

            const outsideMode = this.countComponentsOutsideMode();
            if (outsideMode > 0) {
                const label = this.scenarioModes[this.currentMode]?.label || this.currentMode;
                this.showToast(`${outsideMode} component(s) do not belong to the "${label}" scenario type: the server will not create them. Move the scenario to its own type or replace them.`, 'warning');
            }
            this.uiState.collapsedSteps.clear(); // Clear old state on new scenario load
            this.renderAll();
            this.dirty.setClean();

            if (renamedIds) {
                this.showToast(this.translateText(
                    '{0} step(s) repeated the ID of another step and were renamed. Check the links to them and save the scenario.',
                    [renamedIds]), 'warning');
                this.dirty.markDirty();
            }
            if (danglingLinks.length) {
                const danglingResets = danglingLinks.filter(link => !link.kept).length;
                const danglingGotos = danglingLinks.filter(link => link.kept).length;
                const messages = [];
                if (danglingResets) {
                    messages.push(this.translateText(
                        'Reset {0} broken link(s) to steps that no longer exist. The default transition is used; save the scenario to keep this fix.',
                        [danglingResets]));
                }
                if (danglingGotos) {
                    messages.push(this.translateText(
                        '{0} trigger jump(s) point at steps that no longer exist. Repoint them before saving.',
                        [danglingGotos]));
                }
                this.showToast(messages.join(' '), 'warning');
                this.dirty.markDirty();
            }

            // A converted file differs from the one on disk, so it has to be saved again.
            if (this.convertedComponentCount > 0) {
                this.showToast(`${this.convertedComponentCount} legacy component(s) were updated to the current format. Save the scenario to keep them.`, 'warning');
                this.dirty.markDirty();
            }
            this.resetHistory();
        },

        buildScenarioContent() {
            const stepMap = new Map(this.scenarioData.steps.map(s => [s.id, s]));
            const ed = this.scenarioData.editor_data || {};
            const groups = (Array.isArray(ed.groups) ? ed.groups : [])
                .map((group) => this.normalizeGroup(group))
                .filter(Boolean);
            const ungroupedOrder = Array.isArray(ed.ungrouped_steps) ? ed.ungrouped_steps : [];

            const cloneSteps = (steps) => {
                const stepsToSave = EditorCore.utils.cloneData(steps);
                stepsToSave.forEach(step => {
                    (step.components || []).forEach(c => {
                        delete c.component_id;
                        this.getComponentLinkFields(c).forEach((field) => {
                            if (!c[field]) {
                                delete c[field];
                            }
                        });
                        // Dynamic-condition branching: keep JSON minimal.
                        if (c.timeout === undefined || (typeof c.timeout === 'number' && c.timeout <= 0)) {
                            delete c.timeout;
                            // Keep fail_step_id even without a timeout: it may be used after editing the mode.
                        }
                        if (!c.execution_time) {
                            delete c.execution_time;
                        }
                        if (c.type === 'message' && !c.actor_tag) delete c.actor_tag;
                        delete c.delay;
                    });
                    if (!step.delay) {
                        delete step.delay;
                    }
                    if (step.completion_logic === 'all_of') {
                        delete step.completion_logic;
                    }
                    if (!step.msg_info) {
                        delete step.msg_info;
                    }
                });
                return stepsToSave;
            };

            const collectPayloadForGroups = (targetGroups, includeUngrouped) => {
                const orderedSteps = [];
                const orderedStepIds = new Set();

                targetGroups.forEach((group) => {
                    group.steps.forEach((stepId) => {
                        const step = stepMap.get(stepId);
                        if (step && !orderedStepIds.has(step.id)) {
                            orderedSteps.push(step);
                            orderedStepIds.add(step.id);
                        }
                    });
                });

                if (includeUngrouped) {
                    const allGroupedStepIds = new Set();
                    groups.forEach((group) => (group.steps || []).forEach((stepId) => allGroupedStepIds.add(stepId)));

                    ungroupedOrder.forEach((stepId) => {
                        if (orderedStepIds.has(stepId) || allGroupedStepIds.has(stepId)) {
                            return;
                        }
                        const step = stepMap.get(stepId);
                        if (step) {
                            orderedSteps.push(step);
                            orderedStepIds.add(step.id);
                        }
                    });

                    this.scenarioData.steps.forEach((step) => {
                        if (!orderedStepIds.has(step.id) && !allGroupedStepIds.has(step.id)) {
                            orderedSteps.push(step);
                            orderedStepIds.add(step.id);
                        }
                    });
                }

                // editor_data must NOT carry the blueprint block — keep its
                // shape exactly (groups + ungrouped_steps + any legacy keys).
                const { blueprint: _bpIgnored, ...edRest } = ed;
                // the variable descriptions are stored once, with the main block
                if (!includeUngrouped) delete edRest.variables;
                const runtimeGroups = EditorCore.ScenarioCutscenes.runtimeGroups(targetGroups);
                return {
                    scenario_mode: this.currentMode,
                    ...(runtimeGroups.length ? { groups: runtimeGroups } : {}),
                    editor_data: {
                        ...edRest,
                        groups: targetGroups.map((group) => {
                            const cloned = { ...group };
                            delete cloned.event_key;
                            for (const key of EditorCore.ScenarioCutscenes.settings) delete cloned[key];
                            return cloned;
                        }),
                        ungrouped_steps: orderedSteps.map((step) => step.id)
                    },
                    steps: cloneSteps(orderedSteps)
                };
            };

            const eventKeysFromGroups = [...new Set([
                ...groups.map(group => group.event_key),
                ...Object.keys(this.scenarioData.eventTriggers || {})
            ].filter(eventKey => this.isKnownScenarioEvent(eventKey)))];

            const baseGroups = groups.filter((group) => !this.isKnownScenarioEvent(group.event_key));
            const basePayload = collectPayloadForGroups(baseGroups, true);
            if (this.scenarioData.triggers !== undefined)
                basePayload.triggers = EditorCore.utils.cloneData(this.scenarioData.triggers);
            if (this.scenarioData.group_policy !== undefined)
                basePayload.group_policy = EditorCore.utils.cloneData(this.scenarioData.group_policy);

            const blueprintBlock = this.buildBlueprintBlock();

            if (eventKeysFromGroups.length === 0) {
                if (blueprintBlock) basePayload.blueprint = blueprintBlock;
                return basePayload;
            }

            const content = { ...basePayload };
            eventKeysFromGroups.forEach((eventKey) => {
                const eventGroups = groups.filter((group) => group.event_key === eventKey);
                content[eventKey] = collectPayloadForGroups(eventGroups, false);
                const triggers = this.getRunTriggers(eventKey);
                if (triggers !== undefined) content[eventKey].triggers = EditorCore.utils.cloneData(triggers);
            });

            if (blueprintBlock) content.blueprint = blueprintBlock;
            return content;
        },

        // Build the standalone, top-level "blueprint" block (graph layout).
        // It is intentionally kept OUT of editor_data / steps so the main
        // structure is untouched. Only known steps/groups are persisted.
        buildBlueprintBlock() {
            const ed = this.scenarioData.editor_data || {};
            const bp = ed.blueprint;
            if (!bp || typeof bp !== 'object') return null;

            const stepIds = new Set((this.scenarioData.steps || []).map(s => s.id));
            const groupIds = new Set((Array.isArray(ed.groups) ? ed.groups : []).map(g => g.id));

            const positions = {};
            Object.entries(bp.positions || {}).forEach(([id, p]) => {
                if (stepIds.has(id) && p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                    positions[id] = { x: Math.round(p.x), y: Math.round(p.y) };
                }
            });

            const groupRects = {};
            Object.entries(bp.groupRects || {}).forEach(([id, r]) => {
                if (groupIds.has(id) && r && Number.isFinite(r.x) && Number.isFinite(r.y)) {
                    groupRects[id] = {
                        x: Math.round(r.x), y: Math.round(r.y),
                        w: Math.round(r.w), h: Math.round(r.h)
                    };
                }
            });

            // Free-floating graph comments (editor-only metadata).
            const comments = (Array.isArray(bp.comments) ? bp.comments : [])
                .filter(c => c && typeof c === 'object' && Number.isFinite(c.x) && Number.isFinite(c.y))
                .map(c => ({
                    id: String(c.id || `cmt_${this.generateUUID()}`),
                    x: Math.round(c.x), y: Math.round(c.y),
                    w: Math.round(c.w) || 220, h: Math.round(c.h) || 120,
                    text: String(c.text || ''),
                    color: typeof c.color === 'string' ? c.color : undefined
                }));

            // Where the graph keeps the trigger and variable columns.
            const frames = {};
            Object.entries(bp.frames || {}).forEach(([key, p]) => {
                if (['triggers', 'variables'].includes(key) && p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                    frames[key] = { x: Math.round(p.x), y: Math.round(p.y) };
                }
            });

            // Reroute knots of wires. In the editor a key is
            // `${stepId}:${componentId}:${field}` or `@${scope}#${index}`; a
            // component id is not saved in the file, so the file key stores
            // the component's position in its step instead (`s1:0:next_step_id`).
            const reroutes = {};
            Object.entries(bp.reroutes || {}).forEach(([editorKey, list]) => {
                const key = this.rerouteKeyForFile(editorKey);
                if (!key) return;
                const from = key.startsWith('@') ? null : key.split(':')[0];
                if (from !== null && !stepIds.has(from)) return;
                const knots = (Array.isArray(list) ? list : [])
                    .filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y))
                    .slice(0, 32)
                    .map(p => ({ x: Math.round(p.x), y: Math.round(p.y) }));
                if (knots.length) reroutes[key] = knots;
            });

            if (Object.keys(positions).length === 0 && Object.keys(groupRects).length === 0 && comments.length === 0 && !Object.keys(frames).length && !Object.keys(reroutes).length) {
                return null;
            }
            const block = { version: 1, positions, groupRects };
            if (comments.length) block.comments = comments;
            if (Object.keys(frames).length) block.frames = frames;
            if (Object.keys(reroutes).length) block.reroutes = reroutes;
            return block;
        },

        // Read graph layout into editor_data.blueprint (in-memory only).
        // Sources, in priority order:
        //   1) top-level `blueprint` block (new separate format)
        //   2) per-event `blueprint` blocks
        //   3) legacy `editor_data.blueprint`
        // Direct lookup: the step index map is rebuilt only on render.
        stepById(stepId) {
            return (this.scenarioData?.steps || []).find(s => s?.id === stepId) || null;
        },

        // `s1:<component id>:field` -> `s1:<index>:field` (null if the component is gone).
        rerouteKeyForFile(key) {
            const parts = key.startsWith('@') ? null : key.split(':');
            if (!parts || parts.length !== 3 || !parts[1]) return key;
            const index = (this.stepById(parts[0])?.components || []).findIndex(c => c?.component_id === parts[1]);
            return index < 0 ? null : `${parts[0]}:${index}:${parts[2]}`;
        },

        // `s1:<index>:field` -> `s1:<component id>:field` for the loaded steps.
        rerouteKeyFromFile(stepId, rest) {
            const m = rest.match(/^:(\d+):(.+)$/);
            if (!m) return `${stepId}${rest}`;
            const comp = this.stepById(stepId)?.components?.[Number(m[1])];
            return comp?.component_id ? `${stepId}:${comp.component_id}:${m[2]}` : null;
        },

        applyBlueprintBlock(raw, payload, eventStepIdMaps = null, baseIdMap = null) {
            const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
            const positions = {};
            const groupRects = {};
            const frames = {};
            const reroutes = {};
            let comments = [];

            const merge = (block, stepIdMap = null) => {
                if (!block || typeof block !== 'object') return;
                if (block.reroutes && typeof block.reroutes === 'object' && !Array.isArray(block.reroutes)) {
                    Object.entries(block.reroutes).forEach(([key, list]) => {
                        if (!Array.isArray(list)) return;
                        const cut = key.indexOf(':');
                        const mapped = key.startsWith('@') || cut < 0 ? key
                            : this.rerouteKeyFromFile(stepIdMap?.get(key.slice(0, cut)) || key.slice(0, cut), key.slice(cut));
                        if (!mapped) return;
                        const knots = list.filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)).map(p => ({ x: p.x, y: p.y }));
                        if (knots.length) reroutes[mapped] = knots;
                    });
                }
                if (block.frames && typeof block.frames === 'object') {
                    Object.entries(block.frames).forEach(([key, p]) => {
                        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) frames[key] = { x: p.x, y: p.y };
                    });
                }
                if (block.positions && typeof block.positions === 'object') {
                    Object.entries(block.positions).forEach(([id, p]) => {
                        if (p && Number.isFinite(p.x) && Number.isFinite(p.y)) {
                            const mappedId = stepIdMap?.get(id) || id;
                            positions[mappedId] = { x: p.x, y: p.y };
                        }
                    });
                }
                if (block.groupRects && typeof block.groupRects === 'object') {
                    Object.entries(block.groupRects).forEach(([id, r]) => {
                        if (r && Number.isFinite(r.x) && Number.isFinite(r.y)) {
                            groupRects[id] = { x: r.x, y: r.y, w: r.w, h: r.h };
                        }
                    });
                }
                if (Array.isArray(block.comments)) {
                    comments = block.comments
                        .filter(c => c && typeof c === 'object' && Number.isFinite(c.x) && Number.isFinite(c.y))
                        .map(c => ({
                            id: String(c.id || `cmt_${this.generateUUID()}`),
                            x: c.x, y: c.y,
                            w: Number.isFinite(c.w) ? c.w : 220,
                            h: Number.isFinite(c.h) ? c.h : 120,
                            text: String(c.text || ''),
                            color: typeof c.color === 'string' ? c.color : undefined
                        }));
                }
            };

            const isObj = raw && typeof raw === 'object' && !Array.isArray(raw);
            // legacy first (lowest priority), then event blocks, then top-level
            merge(payload?.editor_data?.blueprint, baseIdMap);
            if (isObj) {
                Object.keys(this.scenarioEvents).forEach((key) => {
                    if (key !== 'general' && raw[key] && typeof raw[key] === 'object') {
                        merge(raw[key].blueprint, eventStepIdMaps?.get(key));
                    }
                });
                merge(raw.blueprint);
            }

            ed.blueprint = { positions, groupRects, comments, frames, reroutes };
        },

        /** Applies edits that still wait for their debounce (a step ID being typed). */
        flushPendingEdits() {
            this.debouncedUpdate?.flush?.();
        },

        async saveScenario() {
            if (this._saving) return;
            this.flushPendingEdits();
            if (!this.validateAllStepIds(true)) return;
            if (!this.validateComponentsForSave()) return;
            let filename = this.saveAsInput.value.trim() || this.scenarioSelect.value;
            if (!filename) return this.showToast('Enter a file name to save!', 'error');
            if (!filename.endsWith('.json')) filename += '.json';
            
            const contentToSave = this.buildScenarioContent();
            const savedSnapshot = this.snapshotScenario();
            this._saving = true;
            
            try {
                const response = await EditorCore.Http.json(this.apiUrl(), { method: 'POST', body: { filename, content: contentToSave } });
                const result = response.data || {};
                if (Array.isArray(result.errors) && result.errors.length)
                    this.cutscenes.showIssues(result.errors, result.warnings || []);
                if (!response.ok) throw new Error(response.error || `HTTP ${response.status}`);
                if (result.success) {
                    this.showToast(result.message, 'success');
                    const isNewFile = !Array.from(this.scenarioSelect.options).some(opt => opt.value === filename);
                    if (isNewFile) {
                        const option = document.createElement('option');
                        option.value = filename;
                        option.textContent = filename;
                        this.scenarioSelect.appendChild(option);
                    }
                    this.scenarioSelect.value = filename;
                    this.currentFilename = filename;
                    this.saveAsInput.value = '';
                    this.saveButton?.removeAttribute('data-save-as');
                    // edits made while the request was on its way are not in the file yet
                    if (this.snapshotScenario() === savedSnapshot) this.dirty.setClean();
                } else this.showToast(result.error || 'Save failed', 'error');
            } catch (error) {
                this.showToast(`Save failed: ${error.message}`, 'error');
            } finally {
                this._saving = false;
            }
        },

        async deleteScenario() {
            const filename = this.scenarioSelect.value;
            if (!filename || !await EditorCore.Page.confirm(`Are you sure you want to delete the scenario "${filename}"? This cannot be undone.`)) return;

            try {
                const response = await EditorCore.Http.json(this.apiUrl(), { method: 'POST', body: { action: 'delete', filename } });
                if (!response.ok) throw new Error(response.error || `HTTP ${response.status}`);
                const result = response.data || {};
                if (result.success) {
                    this.showToast(result.message, 'success');
                    await this.resolveApiBase();
                    await this.loadScenarioList();
                } else {
                    this.showToast(result.error, 'error');
                }
            } catch (error) {
                this.showToast(`Delete failed: ${error.message}`, 'error');
            }
        },

        openJsonPreview() {
            if (!this.jsonPreviewModal.backdrop || !this.jsonPreviewModal.output) {
                return;
            }

            this.jsonPreviewModal.output.value = JSON.stringify(this.buildScenarioContent(), null, 2);
            this.jsonPreviewModal.backdrop.classList.remove('hidden');
        },

        closeJsonPreview() {
            this.jsonPreviewModal.backdrop?.classList.add('hidden');
        },

        async copyJsonPreview() {
            const value = this.jsonPreviewModal.output?.value || '';
            if (!value) {
                return;
            }

            try {
                if (navigator.clipboard?.writeText) {
                    await navigator.clipboard.writeText(value);
                } else {
                    this.jsonPreviewModal.output.focus();
                    this.jsonPreviewModal.output.select();
                    document.execCommand('copy');
                }

                this.showToast('JSON copied.', 'success');
            } catch (error) {
                this.showToast(`Could not copy the JSON: ${error.message}`, 'error');
            }
        },

        openJsonImport() {
            if (!this.jsonImportModal.backdrop || !this.jsonImportModal.input) {
                return;
            }

            this.jsonImportModal.input.value = '';
            this.jsonImportModal.mode.value = 'replace';
            this.jsonImportModal.backdrop.classList.remove('hidden');
            this.jsonImportModal.input.focus();
        },

        closeJsonImport() {
            this.jsonImportModal.backdrop?.classList.add('hidden');
        },

        normalizeImportedPayload(raw) {
            if (Array.isArray(raw)) return [{ scope: '', steps: raw }];
            if (!raw || typeof raw !== 'object') return [];
            return [
                ...(Array.isArray(raw.steps) ? [{ ...raw, scope: '' }] : []),
                ...Object.keys(this.scenarioEvents || {})
                    .filter(scope => this.isKnownScenarioEvent(scope) && Array.isArray(raw[scope]?.steps))
                    .map(scope => ({ ...raw[scope], scope }))
            ];
        },

        remapStepLinks(step, ids) {
            const remap = (owner, field) => {
                if (owner && owner[field] !== '::end' && ids.has(owner[field])) owner[field] = ids.get(owner[field]);
            };
            for (const field of ['timeout_step_id', 'call_step_id']) remap(step, field);
            for (const component of step.components || []) {
                for (const field of this.getStepLinkFields(component)) {
                    remap(component, field);
                }
                for (const ref of this.getNestedStepLinks(component)) remap(ref.owner, ref.field);
            }
        },

        getNestedStepLinks(component) {
            const listName = component?.type === 'choice' ? 'options'
                : component?.type === 'rank_ending' ? 'ranks'
                : component?.type === 'mob_distance' ? 'ranges' : null;
            const rows = listName && component[listName];
            if (!Array.isArray(rows)) return [];
            return rows.flatMap((owner, index) => {
                if (!owner || typeof owner !== 'object' || Array.isArray(owner)) return [];
                const label = typeof owner.label === 'string' && owner.label.trim()
                    ? owner.label.trim()
                    : `${listName === 'ranges' ? 'Range' : listName} ${index + 1}`;
                return [{ owner, field: 'step_id', path: `${listName}.${index}.step_id`, label }];
            });
        },

        getGraphComponentFields(component) {
            return [...this.getComponentLinkFields(component), ...this.getNestedStepLinks(component).map(ref => ref.path)];
        },

        getGraphComponentLinks(component) {
            return this.getComponentLinks(component);
        },

        setGraphComponentLink(component, field, target) {
            const ref = this.getNestedStepLinks(component).find(item => item.path === field);
            if (ref) ref.owner[ref.field] = target || '';
            else if (this.getComponentLinkFields(component).includes(field)) {
                if (target) component[field] = target;
                else delete component[field];
            } else return false;
            return true;
        },

        remapTriggerLinks(triggers, ids) {
            for (const trigger of triggers) {
                if (trigger && ids.has(trigger.goto)) trigger.goto = ids.get(trigger.goto);
            }
        },

        applyJsonImport() {
            const text = this.jsonImportModal.input?.value?.trim();
            if (!text) {
                this.showToast('Paste the JSON to import.', 'warning');
                return;
            }

            let parsed;
            try {
                parsed = JSON.parse(text);
            } catch (error) {
                this.showToast(`Invalid JSON: ${error.message}`, 'error');
                return;
            }

            const blocks = this.normalizeImportedPayload(parsed);
            if (!blocks.some(block => block.steps.length)) {
                this.showToast('Import cancelled: the step list is empty.', 'warning');
                return;
            }
            for (const block of blocks) {
                const ids = new Set();
                for (const step of block.steps) {
                    if (!step || typeof step !== 'object' || Array.isArray(step) ||
                        (step.components !== undefined && (!Array.isArray(step.components) ||
                        step.components.some(c => !c || typeof c !== 'object' || Array.isArray(c))))) {
                        this.showToast('Import cancelled: each step must be an object with a component array.', 'error');
                        return;
                    }
                    const id = typeof step.id === 'string' ? step.id.trim() : '';
                    if (id && ids.has(id)) {
                        this.showToast(`Import cancelled: duplicate step ID "${id}".`, 'error');
                        return;
                    }
                    if (id) ids.add(id);
                }
                if (block.triggers !== undefined && (!Array.isArray(block.triggers) ||
                    block.triggers.some(trigger => !trigger || typeof trigger !== 'object' || Array.isArray(trigger)))) {
                    this.showToast('Import cancelled: triggers must be an array of objects.', 'error');
                    return;
                }
            }

            const append = this.jsonImportModal.mode?.value === 'append';
            const baseSteps = append ? this.scenarioData.steps : [];
            const baseEditor = append ? this.scenarioData.editor_data : blocks.find(block => !block.scope)?.editor_data;
            const groups = append ? [...(baseEditor?.groups || [])] : [];
            const groupIds = new Set(groups.map(group => group.id));
            const usedIds = new Set(baseSteps.map(step => step.id));
            const importedSteps = [];
            const importedTriggers = new Map();
            const eventIdMaps = new Map();
            for (const block of blocks) {
                const ids = new Map();
                eventIdMaps.set(block.scope, ids);
                const steps = EditorCore.utils.cloneData(block.steps);
                for (const step of steps) {
                    const original = typeof step.id === 'string' ? step.id.trim() : '';
                    const base = original.replace(/[^a-zA-Z0-9_]/g, '') || 'step';
                    let id = base;
                    for (let suffix = 1; usedIds.has(id); ++suffix) id = `${base}_${suffix}`;
                    usedIds.add(id);
                    if (original) ids.set(original, id);
                    step.id = id;
                    step.components ??= [];
                    for (const component of step.components) {
                        this.applyComponentDefaults(component);
                        component.component_id = this.generateUUID();
                    }
                }
                steps.forEach(step => this.remapStepLinks(step, ids));
                importedSteps.push(...steps);

                if (block.triggers !== undefined) {
                    const triggers = EditorCore.utils.cloneData(block.triggers);
                    this.remapTriggerLinks(triggers, ids);
                    importedTriggers.set(block.scope, triggers);
                }
                const grouped = new Set();
                const addGroup = input => {
                    const group = this.normalizeGroup(input);
                    if (!group || !group.steps.length) return;
                    while (groupIds.has(group.id)) group.id = `group_${this.generateUUID()}`;
                    groupIds.add(group.id);
                    if (block.scope) group.event_key = block.scope;
                    else delete group.event_key;
                    group.steps.forEach(id => grouped.add(id));
                    groups.push(group);
                };
                {
                    for (const group of EditorCore.ScenarioCutscenes.mergeGroups(block)) {
                        if (!group || !Array.isArray(group.steps)) continue;
                        addGroup({ ...group, ...(ids.has(group.skip_to) ? { skip_to: ids.get(group.skip_to) } : {}),
                            steps: group.steps.map(id => ids.get(id)).filter(Boolean) });
                    }
                }
                if (block.scope) {
                    addGroup({ name: this.scenarioEvents[block.scope], steps: steps.map(step => step.id).filter(id => !grouped.has(id)) });
                }
            }

            this.scenarioData.steps = [...baseSteps, ...importedSteps];
            this.scenarioData.editor_data = {
                ...baseEditor, groups, ungrouped_steps: this.scenarioData.steps.map(step => step.id)
            };
            if (!append) {
                delete this.scenarioData.triggers;
                delete this.scenarioData.eventTriggers;
                this.triggerScope = '';
                const mode = this.detectModeFromScenarioData({
                    steps: importedSteps,
                    scenario_mode: parsed.scenario_mode || blocks.find(block => block.scenario_mode)?.scenario_mode
                });
                this.applyMode(mode);
                this.applyBlueprintBlock(parsed, parsed, eventIdMaps, eventIdMaps.get(''));
            }
            for (const [scope, triggers] of importedTriggers) {
                const previous = this.getRunTriggers(scope);
                this.setRunTriggers(scope, [...(append && Array.isArray(previous) ? previous : []), ...triggers]);
            }

            // Imported links may target steps that are not part of the
            // import (replace mode) — reset those to the default
            // transition instead of importing a broken chain.
            const resetLinks = this.pruneDanglingLinks();

            this.uiState.collapsedSteps.clear();
            this.renderAll();
            this.dirty.markDirty();
            this.closeJsonImport();
            const outsideMode = this.countComponentsOutsideMode();
            const resetResets = resetLinks.filter(link => !link.kept).length;
            const resetGotos = resetLinks.filter(link => link.kept).length;
            const resetNote = (resetResets || resetGotos)
                ? ' ' + (resetResets ? this.translateText('{0} link(s) to missing steps were reset to the default transition.', [resetResets]) : '') +
                  (resetGotos ? this.translateText('{0} trigger jump(s) point at missing steps — repoint them before saving.', [resetGotos]) : '')
                : '';
            this.showToast(`Steps imported: ${importedSteps.length}.${resetNote}` + (outsideMode
                ? ` ${outsideMode} component(s) are unavailable in this scenario type; replace or remove them before saving.`
                : ''), (outsideMode || resetLinks.length) ? 'warning' : 'success');
        }
    });
})();

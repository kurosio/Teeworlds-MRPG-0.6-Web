/* ============================================================
   Scenario editor: main rendering — scroll-state capture, blueprint
   synchronization, step/component cards and the completion-logic
   visuals.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        // A full rebuild momentarily collapses the page height, so the
        // browser clamps scrollTop and the view jumps (worst right after
        // saving a component edit halfway down a long scenario). Capture
        // the page + navigator scrolls up front and put them back
        // synchronously — callers that scroll to a new card right after
        // renderAll (add / duplicate step) still win over the restore.
        captureScrollState() {
            return {
                y: window.scrollY || 0,
                nav: this.navigatorTree?.scrollTop || 0,
                navAside: this.navigatorElement?.scrollTop || 0
            };
        },

        restoreScrollState(state) {
            if (!state) return;
            if (Math.abs((window.scrollY || 0) - state.y) > 1) window.scrollTo(0, state.y);
            if (this.navigatorTree && Math.abs(this.navigatorTree.scrollTop - state.nav) > 1) {
                this.navigatorTree.scrollTop = state.nav;
            }
            if (this.navigatorElement && Math.abs(this.navigatorElement.scrollTop - state.navAside) > 1) {
                this.navigatorElement.scrollTop = state.navAside;
            }
        },

        renderAll() {
            if (this.addComponentMenu?.anchor) this.hideAddComponentMenu();
            this._variablesCache = null;
            this._tagsCache = null;
            const scrollState = this.captureScrollState();
            this.rebuildDataIndexes();
            const { groups, ungroupedSteps } = this.getCurrentViewState();
            this.editorContainer.innerHTML = '';
            this.renderScenarioOverview(groups, ungroupedSteps);
            this.renderScenarioExample();
            this.updateTriggerCount();
            this.updateGroupPolicyCount();
            if (this.triggerPanel?.open) this.renderTriggers();
            this.updateVariableCount();
            if (this.variablePanel?.open) this.renderVariables();
            if (this.groupPolicyPanel?.open) this.renderGroupPolicy();

            if (this.scenarioData.steps.length === 0) {
                this.renderEmptyState();
                this.renderNavigator({ groups, ungroupedSteps });
                this.restoreScrollState(scrollState);
                this.observeStepsForNavigator();
                this.refreshBlueprint();
                return;
            }
            
            const stepMap = new Map(this.scenarioData.steps.map(s => [s.id, s]));
            const renderedSteps = new Set();

            // Render grouped steps first, in the order defined by viewState
            groups.forEach(group => {
                const groupWrapper = document.createElement('div');
                groupWrapper.className = 'step-group-container mb-8';
                
                if (!group.isDefault && group.steps.length > 0) {
                    const eventStyle = this.getEventStyle(group.event_key);
                    const titleEl = document.createElement('h3');
                    titleEl.className = 'text-center text-lg font-semibold editor-muted-text tracking-wider uppercase pt-4 pb-2 mb-4 border-b editor-hairline step-group-heading';
                    titleEl.style.setProperty('--event-color', eventStyle.color);
                    const eventChip = eventStyle.isEvent
                        ? `<span class="step-group-event-chip" title="${EditorCore.utils.escapeHtml(`${eventStyle.label} (${group.event_key})`)}"><i class="${eventStyle.icon}"></i>${EditorCore.utils.escapeHtml(eventStyle.label)}</span>`
                        : '';
                    const countChip = `<span class="step-group-count" title="${EditorCore.utils.escapeHtml(this.translateText('{0} step(s) in this group', [group.steps.length]))}"><i class="fa-solid fa-layer-group" aria-hidden="true"></i>${group.steps.length}</span>`;
                    titleEl.innerHTML = `${eventChip}${EditorCore.utils.escapeHtml(group.name)}${countChip}`;
                    groupWrapper.appendChild(titleEl);
                    groupWrapper.dataset.cutscene = String(Boolean(group.cutscene));
                    groupWrapper.appendChild(this.cutscenes.groupSettingsButton(group));
                    groupWrapper.dataset.eventKey = eventStyle.key;
                    if (eventStyle.isEvent) {
                        // Only event groups get the coloured edge: it marks the
                        // boundary of a block the server runs on its own trigger.
                        groupWrapper.style.setProperty('--event-color', eventStyle.color);
                        groupWrapper.classList.add('step-group-with-event');
                    }
                }

                const stepListContainer = document.createElement('div');
                stepListContainer.className = 'step-group editor-step-group p-4 rounded-xl space-y-8 relative z-0';
                stepListContainer.dataset.groupId = group.id;

                group.steps.forEach(stepId => {
                    const step = stepMap.get(stepId);
                    if (step && !renderedSteps.has(stepId)) {
                        try {
                            stepListContainer.appendChild(this.createStepElement(step));
                            renderedSteps.add(stepId);
                        } catch (error) {
                            console.error(`Error rendering step ${stepId}:`, error);
                            stepListContainer.appendChild(this.createErrorStepElement(step, error));
                        }
                    }
                });
                
                if (stepListContainer.children.length > 0) {
                    groupWrapper.appendChild(stepListContainer);
                    this.editorContainer.appendChild(groupWrapper);
                }
            });

            // Render ungrouped steps
            const ungroupedContainer = document.createElement('div');
            ungroupedContainer.className = 'step-group editor-soft p-4 rounded-xl border editor-hairline space-y-8 relative z-0';
            ungroupedContainer.dataset.groupId = 'ungrouped';
            
            ungroupedSteps.forEach(stepId => {
                const step = stepMap.get(stepId);
                if (step && !renderedSteps.has(stepId)) {
                     try {
                        ungroupedContainer.appendChild(this.createStepElement(step));
                        renderedSteps.add(stepId);
                    } catch (error) {
                        console.error(`Error rendering ungrouped step ${stepId}:`, error);
                        ungroupedContainer.appendChild(this.createErrorStepElement(step, error));
                    }
                }
            });

            if (ungroupedContainer.children.length > 0) {
                this.editorContainer.appendChild(ungroupedContainer);
            }
            
            this.renderNavigator({ groups, ungroupedSteps });
            this.initAllSortables();
            this.restoreScrollState(scrollState);
            this.observeStepsForNavigator();
            requestAnimationFrame(() => this.drawConnections());
            this.validateAllStepIds();
            this.refreshBlueprint();
            this.cutscenes?.highlight();
        },

        //==================================================
        // BLUEPRINT (Unreal-style) GRAPH VIEW
        //==================================================
        ensureBlueprint() {
            if (!this.blueprint && this.bpCanvas && window.EditorCore?.BlueprintView) {
                this.blueprint = new window.EditorCore.BlueprintView(this, this.bpCanvas);
            }
            return this.blueprint;
        },

        refreshBlueprint() {
            if (this.viewMode === 'graph') {
                const bp = this.ensureBlueprint();
                if (!bp) return;
                // show() is idempotent and also re-asserts the bp-mode
                // body class, so a stale viewMode/UI desync can never
                // leave the Graph tab "active" over a dead canvas.
                if (bp.active) bp.render();
                else bp.show();
                this.cutscenes?.highlight();
            }
        },

        // Create a graph comment at the centre of the current viewport.
        addGraphComment() {
            if (this.viewMode !== 'graph') this.switchViewMode('graph');
            const bp = this.ensureBlueprint();
            if (!bp) return;
            const rect = bp.canvas.getBoundingClientRect();
            const wx = (rect.width / 2 - bp.view.x) / bp.view.scale - 120;
            const wy = (rect.height / 2 - bp.view.y) / bp.view.scale - 60;
            bp.addComment(wx, wy);
        },

        switchViewMode(mode) {
            const next = mode === 'graph' ? 'graph' : 'list';
            if (next === this.viewMode) {
                // Allow re-clicking graph tab to refresh; no-op for list.
                if (next === 'graph') this.refreshBlueprint();
                return;
            }
            this.hideAddComponentMenu();
            this.viewMode = next;

            this.viewModeButtons.list?.classList.toggle('is-active', next === 'list');
            this.viewModeButtons.list?.setAttribute('aria-selected', String(next === 'list'));
            this.viewModeButtons.graph?.classList.toggle('is-active', next === 'graph');
            this.viewModeButtons.graph?.setAttribute('aria-selected', String(next === 'graph'));

            if (next === 'graph') {
                const bp = this.ensureBlueprint();
                bp?.show();
            } else {
                // Defence in depth: never let graph-only body classes
                // (fullscreen) leak into the list view, where the header
                // carrying the Graph tab is hidden by that very class.
                this.clearGraphFullscreen();
                this.blueprint?.hide();
                this.observeStepsForNavigator();
                requestAnimationFrame(() => this.drawConnections());
            }
        },

        addNewStepAt(x, y, options = {}) {
            this.flushPendingEdits();
            const { groups } = this.getCurrentViewState();
            const steps = this.scenarioData.steps;
            const after = steps.indexOf(options.after);
            const group = groups.find(entry => entry.id === options.group);
            const lastInGroup = group?.steps.at(-1);
            const groupTail = lastInGroup ? steps.indexOf(this.findStep(lastInGroup)) : -1;
            const insertAfter = after >= 0 ? after : groupTail;
            const newId = this.generateUniqueId('step');
            steps.splice(insertAfter < 0 ? steps.length : insertAfter + 1, 0, { id: newId, components: [] });

            if (after >= 0) {
                this.addStepToViewState(newId, options.after.id);
            } else if (group) {
                group.steps.push(newId);
                group.collapsed = false;
            } else {
                this.placeStepUngrouped(newId);
            }

            // If coordinates were given (graph dblclick / toolbar / drop), seed a position.
            if (Number.isFinite(x) && Number.isFinite(y)) {
                const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
                if (!ed.blueprint) ed.blueprint = {};
                if (!ed.blueprint.positions) ed.blueprint.positions = {};
                ed.blueprint.positions[newId] = { x: Math.round(x), y: Math.round(y) };
            }

            this.renderAll();
            this.dirty.markDirty();

            if (this.viewMode === 'graph') {
                this.blueprint?.flashNode(newId);
            } else {
                const newCard = document.getElementById(`step-card-${newId}`);
                newCard?.scrollIntoView({ behavior: 'smooth', block: 'center' });
                newCard?.querySelector('.step-id-input')?.focus();
            }
            return newId;
        },

        /**
         * "+" on the graph toolbar. The step lands in the middle of the
         * current view and joins the group under it — so a step created while
         * looking at an event group belongs to that event (and can be linked
         * to the rest of it) instead of silently starting a new base flow.
         */
        addStepFromGraph() {
            const bp = this.ensureBlueprint();
            if (!bp) { this.addNewStepAt(); return; }
            const rect = bp.canvas.getBoundingClientRect();
            const world = bp.clientToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
            const group = bp.groupAtPoint(world.x, world.y);
            const newId = this.addNewStepAt(world.x - 130, world.y - 40, {
                group
            });
            if (newId) requestAnimationFrame(() => bp.focusStep?.(newId));
            return newId;
        },

        // Rename a group without a full re-render (used by inline graph editing).
        renameGroupSilent(groupId, newName) {
            const groups = this.scenarioData.editor_data?.groups || [];
            const group = groups.find(g => g.id === groupId);
            if (group && group.name !== newName) {
                group.name = newName;
                this.dirty.markDirty();
                if (this.viewMode === 'list') this.renderAll();
            }
            return true;
        },

        // Move a step into a group (or out to "ungrouped") — view-state only,
        // never touches the exported step/component data structure.
        moveStepToGroup(stepId, targetGroupId) {
            const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
            ed.groups = Array.isArray(ed.groups) ? ed.groups : [];
            ed.ungrouped_steps = Array.isArray(ed.ungrouped_steps) ? ed.ungrouped_steps : [];

            // remove from any current group / ungrouped order
            ed.groups.forEach(g => {
                const i = (g.steps || []).indexOf(stepId);
                if (i > -1) g.steps.splice(i, 1);
            });
            const ui = ed.ungrouped_steps.indexOf(stepId);
            if (ui > -1) ed.ungrouped_steps.splice(ui, 1);

            if (targetGroupId) {
                const group = ed.groups.find(g => g.id === targetGroupId);
                if (group) {
                    group.steps = Array.isArray(group.steps) ? group.steps : [];
                    group.steps.push(stepId);
                } else {
                    ed.ungrouped_steps.push(stepId);
                }
            } else {
                ed.ungrouped_steps.push(stepId);
            }
            // Moving a step into another event block can orphan its links.
            this._stepEventKeyCache = null;
            this.reportCrossEventLinks();
            this.dirty.markDirty();
        },

        // Append a step id to the ungrouped order (graph "create on empty area").
        placeStepUngrouped(stepId) {
            const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
            ed.ungrouped_steps = Array.isArray(ed.ungrouped_steps) ? ed.ungrouped_steps : [];
            if (!ed.ungrouped_steps.includes(stepId)) ed.ungrouped_steps.push(stepId);
        },

        // Move a component from one step to another (graph icon drag).
        // Operates on the real components arrays — same structure the list
        // editor uses; nothing extra is added to the exported component.
        moveComponentToStep(fromStepId, componentId, toStepId) {
            return this.moveComponent(fromStepId, componentId, toStepId, null);
        },

        // Move/reorder a component. If toStepId === fromStepId, this reorders
        // within the step. `beforeId` is the component to insert BEFORE (null =
        // append to the end). Works on the real arrays — JSON output unchanged.
        moveComponent(fromStepId, componentId, toStepId, beforeId = null) {
            const fromStep = this.findStep(fromStepId);
            const toStep = this.findStep(toStepId);
            if (!fromStep || !toStep) return false;
            fromStep.components = Array.isArray(fromStep.components) ? fromStep.components : [];
            toStep.components = Array.isArray(toStep.components) ? toStep.components : [];
            const idx = fromStep.components.findIndex(c => c && c.component_id === componentId);
            if (idx < 0) return false;
            const [moved] = fromStep.components.splice(idx, 1);
            if (!moved) return false;
            let insertAt = toStep.components.length;
            if (beforeId) {
                const bi = toStep.components.findIndex(c => c && c.component_id === beforeId);
                if (bi >= 0) insertAt = bi;
            }
            // dropping onto its own original position = no-op (but harmless)
            toStep.components.splice(insertAt, 0, moved);
            this.dirty.markDirty();
            return true;
        },

        renderEmptyState() {
            this.editorContainer.innerHTML = `<div class="text-center p-20 my-5 max-w-3xl mx-auto border-2 border-dashed editor-hairline rounded-xl"><i class="fa-solid fa-wand-magic-sparkles text-accent text-5xl mb-4"></i><h2 class="text-2xl font-bold editor-text">The scenario is still empty</h2><p class="editor-muted-text mt-2 mb-6">Start by adding the first step with the button below.</p></div>`;
        },

        renderScenarioOverview(groups, ungroupedSteps) {
            if (!this.stats) {
                return;
            }

            const stepsCount = this.scenarioData.steps.length;
            const componentsCount = this.scenarioData.steps.reduce((sum, step) => sum + ((step.components || []).filter(Boolean).length), 0);
            const groupsCount = (groups || []).filter(group => !group.isDefault).length;
            const modeLabel = this.scenarioModes[this.currentMode]?.label || this.currentMode;
            const groupedStepsCount = stepsCount - (ungroupedSteps?.length || 0);

            this.stats.steps && (this.stats.steps.textContent = String(stepsCount));
            this.stats.components && (this.stats.components.textContent = String(componentsCount));
            this.stats.groups && (this.stats.groups.textContent = String(groupsCount));
            const addStepCount = this.addStepButton?.querySelector?.('[data-add-step-count]');
            if (addStepCount) addStepCount.textContent = String(stepsCount);
            if (this.stats.context) {
                const eventGroupsCount = (groups || []).filter(group => this.isKnownScenarioEvent(group.event_key)).length;
                this.stats.context.textContent = `${modeLabel} · event groups: ${eventGroupsCount} · in groups: ${groupedStepsCount}`;
                // Dead links (missing target or another event) are counted
                // once each and surfaced on the context card itself: it
                // turns amber and click-to-focuses the first offender.
                const linkIndex = this.getLinkIndex();
                const knownIds = linkIndex ? linkIndex.knownIds
                    : new Set(this.scenarioData.steps.map((step) => step?.id).filter(Boolean));
                const problems = linkIndex
                    ? linkIndex.dangling.length +
                      linkIndex.crossEvent.filter((link) => knownIds.has(link.targetId)).length
                    : this.findDanglingLinks().length +
                      this.getCrossEventLinks().filter((link) => knownIds.has(link.targetId)).length;
                if (problems) {
                    // Prefix, not suffix: on phones the context value is a
                    // single ellipsized line and a trailing warning would
                    // be the first thing clipped away.
                    this.stats.context.textContent =
                        `⚠ ${this.translateText('{0} broken link(s)', [problems])} · ${this.stats.context.textContent}`;
                }
                const card = this.stats.context.closest?.('.scenario-overview-card');
                card?.classList.toggle('is-warning', problems > 0);
                const contextIcon = card?.querySelector?.('.scenario-overview-icon i');
                if (contextIcon) {
                    contextIcon.className = problems > 0
                        ? 'fa-solid fa-triangle-exclamation'
                        : 'fa-solid fa-crosshairs';
                }
                if (card) {
                    card.title = problems
                        ? this.translateText('Broken links are ignored by the server. Click to highlight the first one.')
                        : '';
                }
            }
        },

        // Jump to (and flash) the first dead link — missing target first,
        // then a cross-event one. Used by the overview warning card.
        focusFirstProblemLink() {
            const index = this.buildLinkIndex();
            const knownIds = index ? index.knownIds
                : new Set((this.scenarioData?.steps || []).map((step) => step?.id).filter(Boolean));
            const link = (index ? index.dangling[0] : this.findDanglingLinks()[0]) ||
                (index ? index.crossEvent : this.getCrossEventLinks())
                    .find((candidate) => knownIds.has(candidate.targetId));
            if (!link) {
                this.showToast(this.translateText('No broken links.'));
                return false;
            }
            if (this.viewMode === 'graph') {
                this.blueprint?.focusStep?.(link.stepId);
                return true;
            }
            const doc = this.editorContainer?.ownerDocument ||
                (typeof document !== 'undefined' ? document : null);
            const target = (link.componentId && doc?.getElementById(`component-item-${link.componentId}`)) ||
                doc?.getElementById(`step-card-${link.stepId}`);
            target?.scrollIntoView?.({ block: 'center', behavior: 'smooth' });
            target?.classList.add('ring-2', 'ring-red-500');
            setTimeout(() => target?.classList.remove('ring-2', 'ring-red-500'), 1800);
            return true;
        },

        // Single source of truth for completion-logic presentation.
        getCompletionLogic(step) {
            const v = step && step.completion_logic;
            return (v === 'any_of' || v === 'sequential') ? v : 'all_of';
        },

        completionLogicMeta(logic) {
            const map = {
                all_of:     { label: 'All',       short: 'AND', sep: 'AND', icon: 'fa-solid fa-list-check' },
                any_of:     { label: 'Any',     short: 'OR',  sep: 'OR',  icon: 'fa-solid fa-code-branch' },
                sequential: { label: 'Sequential', short: '1·2·3', sep: '→', icon: 'fa-solid fa-arrow-down-1-9' }
            };
            return map[logic] || map.all_of;
        },

        applyStepLogicVisuals(stepCard, step) {
            const logic = this.getCompletionLogic(step);
            const meta = this.completionLogicMeta(logic);
            // Completion logic is only meaningful with 2+ components.
            const showLogic = (step.components || []).filter(Boolean).length > 1;

            // Segmented control state
            stepCard.querySelectorAll('.logic-seg').forEach(seg => {
                const active = seg.dataset.logic === logic;
                seg.classList.toggle('is-active', active);
                seg.setAttribute('aria-checked', active ? 'true' : 'false');
            });
            // Hidden select keeps value-binding compatibility
            const sel = stepCard.querySelector('.completion-logic-select');
            if (sel) sel.value = logic;

            // Hide the whole logic selector block when there's <= 1 component.
            const selectorWrap = stepCard.querySelector('.logic-selector-wrap');
            if (selectorWrap) selectorWrap.classList.toggle('hidden', !showLogic);

            // Header badge — clickable mini-toggle that cycles the logic.
            const badge = stepCard.querySelector('.step-logic-badge');
            if (badge) {
                badge.classList.toggle('hidden', !showLogic);
                badge.dataset.logic = logic;
                badge.classList.add('is-clickable');
                badge.innerHTML = `<i class="${meta.icon}"></i> ${meta.short}`;
                badge.title = `Completion logic: ${meta.label}. Click to switch (AND → OR → 1·2·3)`;
            }
        },

        cycleCompletionLogic(stepId) {
            const step = this.findStep(stepId);
            if (!step) return;
            const order = ['all_of', 'any_of', 'sequential'];
            const cur = this.getCompletionLogic(step);
            const next = order[(order.indexOf(cur) + 1) % order.length];
            this.setStepCompletionLogic(stepId, next);
        },

        setStepCompletionLogic(stepId, value) {
            const step = this.findStep(stepId);
            if (!step) return;
            const next = (value === 'any_of' || value === 'sequential') ? value : 'all_of';
            if (this.getCompletionLogic(step) === next) return;
            if (next === 'all_of') {
                delete step.completion_logic; // default stays out of JSON
            } else {
                step.completion_logic = next;
            }
            this.dirty.markDirty();
            this.renderAll(); // refresh order chips / AND-OR separators / badge
        },

        // One-line summary shown in the header while the step is collapsed:
        // the player message, component names and outgoing link targets.
        updateStepCollapsedPreview(stepCard, step) {
            const preview = stepCard?.querySelector?.('.step-collapsed-preview');
            if (!preview || !step) return;
            const parts = [];
            const comps = (Array.isArray(step.components) ? step.components : []).filter(Boolean);
            if (comps.length) {
                const names = [...new Set(comps
                    .map((c) => this.allComponentTypes?.[c.type]?.name || c.type)
                    .filter(Boolean))];
                const shown = names.slice(0, 2).join(', ') + (names.length > 2 ? ` +${names.length - 2}` : '');
                parts.push(this.translateText('{0} component(s): {1}', [comps.length, shown]));
            }
            const targets = [];
            comps.forEach((comp) => this.getComponentSchemaLinks(comp).forEach((link) => {
                if (!targets.includes(link.targetId)) targets.push(link.targetId);
            }));
            if (targets.length) {
                const shown = targets.slice(0, 3)
                    .map((target) => target === '::end' ? this.translateText('End scenario') : target)
                    .join(', ') + (targets.length > 3 ? ` +${targets.length - 3}` : '');
                parts.push(`→ ${shown}`);
            }
            preview.textContent = parts.join(' · ') || this.translateText('Empty step');
            preview.title = preview.textContent;
        },

        renderScenarioExample() {
            const panel = document.getElementById('scenario-example');
            const example = this.scenarioData.baseMetadata?.example;
            if (!panel) return;
            panel.hidden = typeof example?.title !== 'string' || !example.title.trim();
            if (panel.hidden) return;
            panel.querySelector('h2').textContent = example.title;
            for (const field of ['focus', 'try']) {
                const description = panel.querySelector(`[data-example-${field}]`);
                const text = typeof example[field] === 'string' ? example[field].trim() : '';
                description.hidden = !text;
                description.textContent = text;
            }
        },

        updateStepObjective(stepCard, step) {
            const objective = stepCard.querySelector('.sc-step-objective');
            if (!objective) return;
            objective.textContent = String(step.msg_info || '').trim();
            objective.hidden = !objective.textContent;
        },

        createStepElement(step) {
            const stepCard = this.templates.step.content.cloneNode(true).firstElementChild;
            stepCard.id = `step-card-${step.id}`;
            stepCard.dataset.stepId = step.id;
            stepCard.querySelector('.step-id-display').textContent = step.id;
            stepCard.querySelector('.step-id-input').value = step.id;
            stepCard.querySelector('.step-delay-input').value = step.delay_s ?? (step.delay ? step.delay / 50 : '');
            this.updateStepDelayDisplay(stepCard, step.delay_s ?? (step.delay || 0) / 50);
            stepCard.querySelector('.msg-info-input').value = step.msg_info || '';
            this.updateStepObjective(stepCard, step);
            stepCard.querySelector('.call-step-input').value = step.call_step_id || '';
            this.updateStepCallDisplay(stepCard, step);
            this.applyStepLogicVisuals(stepCard, step);

            // Inbound-link badge: other steps point here, so deleting this
            // step will reset those links to the default transition. The
            // count is visible before the delete button is even pressed.
            const inboundLinks = this.getInboundLinks(step.id);
            if (inboundLinks.length) {
                const badge = document.createElement('span');
                badge.className = 'step-links-badge';
                badge.innerHTML = `<i class="fa-solid fa-link" aria-hidden="true"></i> ${inboundLinks.length}`;
                badge.title = this.translateText(
                    'Linked from {0} place(s). Deleting this step resets those links to the default transition.',
                    [inboundLinks.length]);
                stepCard.querySelector('.step-header .controls-container')?.before(badge);
                const deleteBtn = stepCard.querySelector('.delete-btn');
                if (deleteBtn) {
                    deleteBtn.title = this.translateText(
                        'Delete the step ({0} link(s) will be reset)', [inboundLinks.length]);
                }
            }

            const logic = this.getCompletionLogic(step);
            const meta = this.completionLogicMeta(logic);
            const componentsContainer = stepCard.querySelector('.components-container');
            const comps = (Array.isArray(step.components) ? step.components : (step.components = [])).filter(Boolean);
            const showLogic = comps.length > 1;
            comps.forEach((comp, index) => {
                if (!comp.component_id) comp.component_id = this.generateUUID();
                // AND / OR separator between components (not for sequential / single).
                if (showLogic && index > 0 && (logic === 'all_of' || logic === 'any_of')) {
                    const sep = document.createElement('div');
                    sep.className = 'comp-separator';
                    sep.dataset.logic = logic;
                    sep.innerHTML = `<span class="sep-chip">${meta.sep}</span>`;
                    componentsContainer.appendChild(sep);
                }
                componentsContainer.appendChild(this.createComponentElement(comp, step, index));
            });
            
            this.updateStepCollapsedPreview(stepCard, step);
            this.updateStepTimerChip(stepCard, step);
            if (this.uiState.collapsedSteps.has(step.id)) {
                stepCard.querySelector('.step-body').classList.add('hidden');
                stepCard.querySelector('.toggle-icon').classList.add('rotate-[-90deg]');
                stepCard.classList.add('is-collapsed');
            }

            return stepCard;
        },

        // The step timer is set in the quick settings; the header shows it as
        // an amber ⏱ chip (the same colour as timer wires in the graph).
        updateStepTimerChip(stepCard, step) {
            stepCard.querySelector('.sc-step-timer')?.remove();
            if (!step?.timeout) return;
            const chip = document.createElement('button');
            chip.type = 'button';
            chip.className = 'sc-step-timer sc-link is-timer';
            const target = step.timeout_step_id === '::end' ? '::end' : step.timeout_step_id;
            chip.innerHTML = `⏱ ${this.formulaHtml(step.timeout)}<small>s</small>${target ? ` → <b>${this.escapeHtml(target)}</b>` : ''}`;
            chip.title = EditorCore.I18n?.t?.('Step timeout') || 'Step timeout';
            stepCard.querySelector('.step-logic-badge')?.before(chip);
        },

        refreshStepTimerChip(step) {
            const card = step && document.getElementById(`step-card-${step.id}`);
            if (card) this.updateStepTimerChip(card, step);
        },

        updateStepDelayDisplay(stepCard, delay) {
            const display = stepCard.querySelector('.step-delay-display');
            if (delay > 0) {
                display.innerHTML = `<i class="fa-solid fa-stopwatch"></i> ${delay} s`;
                display.classList.remove('hidden');
                display.classList.add('flex');
            } else {
                display.classList.add('hidden');
                display.classList.remove('flex');
            }
        },

        updateStepCallDisplay(stepCard, step) {
            const display = stepCard.querySelector('.step-call-display');
            const callId = step?.call_step_id;
            if (callId) {
                display.innerHTML = `<i class="fa-solid fa-code-branch"></i> calls ${this.escapeHtml(callId)}`;
                display.classList.remove('hidden');
                display.classList.add('flex');
            } else {
                display.classList.add('hidden');
                display.classList.remove('flex');
            }
        },

        createErrorStepElement(stepData, error) {
            const stepCard = this.templates.step.content.cloneNode(true).firstElementChild;
            stepCard.classList.add('border-red-500/60', 'bg-red-500/10');
            const id = String(stepData?.id || 'ID_NOT_SET');
            stepCard.id = `step-card-error-${id}`;
            stepCard.dataset.stepId = id;
            stepCard.querySelector('.step-id-display').textContent = id;
            const body = stepCard.querySelector('.step-body');
            body.innerHTML = `<h4 class="font-bold text-red-300">Step rendering failed</h4><p class="text-sm text-red-200/90 mt-2">This step could not be displayed. The scenario data may be damaged. <br><b>Message:</b> ${this.escapeHtml(error?.message || '')}</p><p class="text-xs mt-2 editor-muted-text">You can delete this step to fix the scenario.</p>`;
            stepCard.querySelector('.duplicate-btn')?.remove();
            stepCard.querySelector('.insert-step-btn')?.remove();
            return stepCard;
        },

        // Shape of the icon tile: ◆ branches (several outcomes), ● objectives
        // (wait for players), ■ actions (run and continue).
        componentKind(info) {
            if (info?.timedObjective || info?.class === 'combat') return 'objective';
            if ((info?.linkTargets || []).length > 1 || info?.class === 'condition') return 'branch';
            return 'action';
        },

        createComponentElement(component, step, index) {
            const item = this.templates.component.content.cloneNode(true).firstElementChild;
            item.id = `component-item-${component.component_id}`;
            item.dataset.componentId = component.component_id;
            
            const info = this.allComponentTypes[component.type] || { class: 'info', name: component.type, icon: 'fa-solid fa-question-circle' };
            item.dataset.category = info.category || '';
            item.dataset.kind = this.componentKind(info);
            item.querySelector('.component-icon').className = `component-icon ${info.icon}`;
            item.querySelector('.component-type').textContent = this.translateText(info.name);
            item.querySelector('.component-summary').innerHTML = this.getComponentSummary(component);
            
            const colorClass = { info: 'border-l-blue-500', interactive: 'border-l-orange-500', combat: 'border-l-red-500', camera: 'border-l-teal-500' }[info.class] || 'editor-hairline-l';
            item.classList.add('border-l-4', colorClass);

            // Dead links are flagged in the list exactly like in the graph:
            // a missing target (red) or a target in another event (amber),
            // named in a pill next to the component name.
            const linkIndex = this.getLinkIndex();
            const allStepIds = linkIndex ? linkIndex.knownIds
                : new Set((this.scenarioData?.steps || []).map((s) => s?.id).filter(Boolean));
            const compLinks = this.getComponentSchemaLinks(component);
            const brokenLink = compLinks.find((l) => l.targetId !== '::end' && !allStepIds.has(l.targetId));
            const crossLink = !brokenLink && compLinks.find((l) => (linkIndex
                ? l.crossEvent
                : l.targetId !== '::end' && this.getStepEventKey(l.targetId) !== this.getStepEventKey(step.id)));
            if (brokenLink || crossLink) {
                const link = brokenLink || crossLink;
                item.classList.add(brokenLink ? 'is-broken-link' : 'is-cross-event');
                const tag = document.createElement('span');
                tag.className = `comp-link-tag${brokenLink ? '' : ' is-cross-event'}`;
                tag.textContent = brokenLink
                    ? this.translateText('⚠ missing link → {0}', [link.targetId])
                    : this.translateText('⚠ other event → {0}', [link.targetId]);
                tag.title = brokenLink
                    ? this.translateText('This link points to a step that no longer exists.')
                    : this.translateText('This link points to a step of another event and is ignored.');
                item.querySelector('.component-type')?.appendChild(tag);
            }

            if (this.getCompletionLogic(step) === 'sequential' && (step.components || []).filter(Boolean).length > 1) {
                const orderSpan = document.createElement('span');
                orderSpan.className = 'comp-order-chip mr-1';
                orderSpan.textContent = `${index + 1}`;
                orderSpan.title = `Sequence step #${index + 1}`;
                item.querySelector('.component-info').prepend(orderSpan);
            }


            return item;
        }
    });
})();

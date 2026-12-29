/* ============================================================
   Scenario editor: save-time validation, scenario mode detection,
   API/embed plumbing, initialization and the global event wiring.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        validateComponentsForSave() {
            const steps = this.scenarioData.steps;
            const ids = new Set(steps.map(step => step.id));
            this._stepEventKeyCache = null;
            if (!this.validateGroupMembership()) return false;
            const tagsByRun = this.collectMobTagsByRun();
            const actorTagsByRun = this.collectActorTagsByRun();
            const validTicks = (value, min) => value === undefined ||
                (Number.isInteger(value) && value >= min && value <= 2147483647);
            for (const step of steps) {
                const fail = message => {
                    const t = EditorCore.I18n?.t;
                    this.showToast(t ? t('Step “{0}”. {1}', [step.id, message]) : `Step “${step.id}”. ${message}`, 'error');
                    if (this.viewMode === 'graph') this.blueprint?.focusStep?.(step.id);
                    else this.editorContainer?.ownerDocument.getElementById(`step-card-${step.id}`)
                        ?.scrollIntoView({block: 'center'});
                    return false;
                };
                const timeoutLimit = EditorCore.schemas.limits?.timeoutSeconds ?? 999999;
                const timerError = EditorCore.FieldRenderer?.expressionError(step.timeout) ||
                    (Number.isInteger(step.timeout) && (step.timeout < 0 || step.timeout > timeoutLimit)
                        ? this.translateText('Enter a timeout in whole seconds from 0 to 999999.') : '');
                const badTarget = step.timeout_step_id !== undefined &&
                    (typeof step.timeout_step_id !== 'string' || (step.timeout_step_id && step.timeout_step_id !== '::end' &&
                    (!ids.has(step.timeout_step_id) || !this.stepsShareEvent(step.id, step.timeout_step_id))));
                if (timerError || badTarget) {
                    fail(timerError ? this.translateText('Timeout: {0}', [timerError]) : this.translateText('Choose an existing timeout step in the same run.'));
                    const anchor = this.viewMode === 'graph' ? this.blueprint?.nodeEls?.get(step.id)
                        : this.editorContainer?.ownerDocument?.getElementById(`step-card-${step.id}`);
                    if (anchor?.getBoundingClientRect && this.quickPopover)
                        this.openStepQuickPopover(step.id, anchor.getBoundingClientRect());
                    const target = this.quickPopover?.[timerError ? 'timeout' : 'timeoutTarget'];
                    if (target) {
                        target.setAttribute('aria-invalid', 'true');
                        target.nextElementSibling.textContent = timerError || this.translateText('Choose a step in the same run.');
                        target.focus();
                    }
                    return false;
                }
                if (!validTicks(step.delay, -2147483648)) return fail('Enter a delay in whole ticks.');
                if (step.msg_info !== undefined && typeof step.msg_info !== 'string') return fail('The message must be text.');
                if (step.completion_logic !== undefined && !['all_of', 'any_of', 'sequential'].includes(step.completion_logic)) return fail('Choose a completion rule.');
                if ((step.completion_logic ?? 'all_of') === 'all_of' && (step.components || []).filter(component =>
                    this.getComponentLinkFields(component).some(field => component[field]) ||
                    this.getNestedStepLinks(component).some(ref => ref.owner[ref.field])).length > 1)
                    return fail(this.translateText('Only one component of an “All” step may link to other steps. Use “Sequential”, “Any” or the step timeout.'));
                if (step.completion_logic === 'any_of' && !step.components?.length)
                    return fail('Add a component or change the completion rule so the step can finish.');
                if (step.call_step_id !== undefined) {
                    if (typeof step.call_step_id !== 'string' ||
                        (step.call_step_id && step.call_step_id !== '::end' &&
                        (!ids.has(step.call_step_id) || !this.stepsShareEvent(step.id, step.call_step_id)))) {
                        return fail(this.translateText('The called step must be an existing step of the same run.'));
                    }
                    // the server refuses to start a scenario whose calls form a loop
                    const seen = new Set();
                    let called = step.call_step_id;
                    while (called && called !== step.id && !seen.has(called)) {
                        seen.add(called);
                        called = steps.find(other => other.id === called)?.call_step_id;
                    }
                    if (called === step.id)
                        return fail(this.translateText('A phase call cannot lead back to its own step.'));
                }
                for (const [index, component] of (step.components || []).entries()) {
                    const name = `№${index + 1} (${component?.type})`;
                    if (!this.componentAllowedInMode(component?.type)) return fail(`${name} is unavailable. Replace it or change the scenario type.`);
                    const issue = this.componentFieldError(component, step, tagsByRun, actorTagsByRun);
                    if (issue) {
                        fail(`${name} · ${issue[0]} · ${issue[1]}`);
                        if (this.modal && component.component_id) {
                            this.openEditModal(step.id, component.component_id);
                            this.showComponentFieldError(issue);
                        }
                        return false;
                    }
                    const problem = this.variableError(component);
                    if (problem) return fail(`${name}. ${EditorCore.I18n?.t?.(problem) || problem}`);
                    if (!validTicks(component.execution_time, 0)) return fail(`${name}. Minimum time must be a whole number of ticks from 0 to 2147483647.`);
                    for (const field of this.getComponentLinkFields(component)) {
                        const target = component[field];
                        if (target !== undefined && typeof target !== 'string') return fail(`${name}. The target ID must be a string.`);
                        if (!target || target === '::end') continue;
                        if (!ids.has(target)) return fail(`${name}. Step “${target}” was not found. Fix the ${field} link.`);
                        if (!this.stepsShareEvent(step.id, target)) return fail(`${name}. Choose a step in the same event instead of “${target}”.`);
                    }
                    for (const ref of this.getNestedStepLinks(component)) {
                        const target = ref.owner[ref.field];
                        if (typeof target !== 'string' || !target.trim()) return fail(`${name}. Choose a target step for ${ref.path}.`);
                        if (target === '::end') continue;
                        if (!ids.has(target)) return fail(`${name}. Step “${target}” was not found. Fix the ${ref.path} link.`);
                        if (!this.stepsShareEvent(step.id, target)) return fail(`${name}. Choose a step in the same event instead of “${target}”.`);
                    }
                }
            }
            for (const scope of ['', ...Object.keys(this.scenarioData.eventTriggers || {})]) {
                const issue = this.triggerFieldError(scope, ids);
                if (!issue) continue;
                const panel = this.triggerPanel;
                if (panel) {
                    panel.open = true;
                    this.triggerScope = scope;
                    this.renderTriggers();
                    const input = [...panel.querySelectorAll('[name]')].find(field => field.name === issue[0]);
                    if (input) {
                        input.closest('.editor-list-advanced')?.setAttribute('open', '');
                        input.setAttribute('aria-invalid', 'true');
                        input.focus();
                    }
                    panel.querySelector('[data-trigger-error]').textContent = issue[1];
                }
                this.showToast(issue[1], 'error');
                return false;
            }
            return true;
        },

        // The file names its own mode. Only a file written before the mode was stored
        // needs a guess. Only legacy mode-specific names are hints: generic components
        // keep their historical dungeon_, world_ or universal_ JSON names too.
        detectModeFromScenarioData(data) {
            if (!data || !Array.isArray(data.steps)) {
                return this.embed?.enabled ? (this.embed.mode || 'default') : 'default';
            }

            if (this.embed?.enabled && this.scenarioModes[this.embed.mode]) return this.embed.mode;
            if (data.scenario_mode && this.scenarioModes[data.scenario_mode]) {
                return data.scenario_mode;
            }

            const families = [['dungeon', /^(dungeon_complete)$/]];
            const types = data.steps
                .flatMap(step => (Array.isArray(step?.components) ? step.components : []))
                .map(component => String(component?.type || ''));
            const family = families.find(([, pattern]) => types.some(type => pattern.test(type)));

            return family ? family[0] : (this.embed?.enabled ? (this.embed.mode || 'default') : 'default');
        },

        applyMode(mode, { markDirty = false } = {}) {
            const normalizedMode = this.scenarioModes[mode] ? mode : 'default';
            this.currentMode = normalizedMode;
            if (this.scenarioModeSelect) this.scenarioModeSelect.value = normalizedMode;
            this.componentTypes = this.getComponentTypesByMode(normalizedMode);
            this.scenarioData.scenario_mode = normalizedMode;
            if (markDirty) {
                this.dirty.markDirty();
            }
        },

        apiUrl(queryString = '') {
            const qs = queryString ? (queryString.startsWith('?') || queryString.startsWith('&') ? queryString : '?' + queryString) : '';
            return `${this.apiBase}api.php${qs}`;
        },

        async resolveApiBase() {
            // Try a few likely relative paths until api.php responds.
            const candidates = ['', './', '../', '../../', '../../../', '../../../../'];
            for (const base of candidates) {
                try {
                    const url = `${base}api.php?action=list`;
                    const res = await EditorCore.Http.text(url);
                    if (!res) continue;
                    // Accept any non-404 response; best is 200 OK with JSON.
                    if (res.status !== 404) {
                        // If it's OK, lock it in immediately
                        if (res.ok) {
                            this.apiBase = base;
                            return;
                        }
                        // If it's e.g. 405/500, still likely correct path — keep it but don't early-return
                        this.apiBase = base;
                    }
                } catch (_) {
                    
                }
            }
            // Fallback: keep empty. The subsequent requests will show the real HTTP status.
        },

        initEmbedMode() {
            const params = new URLSearchParams(window.location.search || '');
            this.embed.enabled = params.get('embed') === '1';
            this.embed.mode = params.get('mode') || null;
            // World записи, из которой открыт сценарий: по нему компоненты
            // открывают карту в «Местоположении».
            const rawWorldId = params.get('world');
            const parsedWorldId = rawWorldId === null || rawWorldId.trim() === '' ? NaN : Number(rawWorldId);
            this.embed.worldId = Number.isSafeInteger(parsedWorldId) && parsedWorldId >= 0 ? parsedWorldId : null;
            if (!this.embed.enabled) {
                return;
            }

            document.body.classList.add('scenario-editor-embedded');
            if (this.scenarioSelect) this.scenarioSelect.disabled = true;
            if (this.scenarioModeSelect) this.scenarioModeSelect.disabled = true;
            if (this.saveAsInput) this.saveAsInput.disabled = true;

            if (this.deleteScenarioBtn) this.deleteScenarioBtn.classList.add('hidden');
            document.getElementById('new-scenario-btn')?.classList.add('hidden');
            document.getElementById('reload-scenario-btn')?.classList.add('hidden');
            if (this.previewJsonButton) this.previewJsonButton.classList.add('hidden');
            if (this.importJsonButton) this.importJsonButton.classList.add('hidden');

            if (this.saveButton) {
                this.saveButton.innerHTML = '<i class="fa-solid fa-check"></i><span>Apply</span>';
            }

            const titleEl = document.querySelector('#scenario-header .editor-page-title h1');
            const subtitleEl = document.querySelector('#scenario-header .editor-page-title .editor-muted-text');
            if (titleEl) titleEl.textContent = 'Built-in scenario editor';
            if (subtitleEl) subtitleEl.textContent = 'The result will be passed back to the selected field.';
        },

        normalizeExternalScenarioData(raw) {
            this.embed.invalidSource = false;
            if (raw == null) {
                return { scenario_mode: this.embed.mode || this.currentMode || 'universal', steps: [], editor_data: { groups: [] } };
            }

            let parsed = raw;
            if (typeof parsed === 'string') {
                const text = parsed.trim();
                if (!text) {
                    return { scenario_mode: this.embed.mode || this.currentMode || 'universal', steps: [], editor_data: { groups: [] } };
                }
                try {
                    parsed = JSON.parse(text);
                } catch (err) {
                    this.embed.invalidSource = true;
                    this.showToast('The input scenario is damaged; an empty state was loaded.', 'warning');
                    return { scenario_mode: this.embed.mode || this.currentMode || 'universal', steps: [], editor_data: { groups: [] } };
                }
            }

            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
                this.embed.invalidSource = true;
                return { scenario_mode: this.embed.mode || this.currentMode || 'universal', steps: [], editor_data: { groups: [] } };
            }

            return parsed;
        },

        setupEmbedBridge() {
            if (!this.embed.enabled) {
                return;
            }

            window.addEventListener('message', (event) => {
                if (event.source !== window.parent || event.origin !== window.location.origin) return;
                const msg = event.data || {};
                if (msg?.type === 'scenario-editor:init') {
                    const payload = this.normalizeExternalScenarioData(msg.scenarioText);
                    this.embed.scenarioText = String(msg.scenarioText || '');
                    this.embed.mode = String(msg.mode || this.embed.mode || '').trim() || this.embed.mode;
                    if (msg.worldId !== null && msg.worldId !== undefined && String(msg.worldId) !== '') {
                        const incomingWorldId = Number(msg.worldId);
                        if (Number.isSafeInteger(incomingWorldId) && incomingWorldId >= 0) this.embed.worldId = incomingWorldId;
                    }
                    try {
                        this.loadScenarioData(payload, 'embedded_scenario.json');
                    } catch (error) {
                        // Apply must not replace a value the editor could not read with an empty scenario
                        this.embed.invalidSource = true;
                        this.showToast(`Loading the scenario failed: ${error.message}`, 'error');
                        return;
                    }
                    const forcedMode = this.embed.mode || payload?.scenario_mode || this.currentMode;
                    if (forcedMode) {
                        this.applyMode(forcedMode, { markDirty: false });
                    }
                    this.renderAll();
                    this.embed.initialized = true;
                    this.dirty.setClean();
                }
            });

            if (window.parent && window.parent !== window) {
                window.parent.postMessage({ type: 'scenario-editor:ready' }, window.location.origin);
            }
        },

        applyEmbeddedScenario() {
            if (this.embed.invalidSource && !this.scenarioData.steps.length) {
                this.showToast('The original value is not a scenario. Add a step before replacing it.', 'error');
                return;
            }
            if (!this.validateAllStepIds(true) || !this.validateComponentsForSave()) return;
            const scenarioText = JSON.stringify(this.buildScenarioContent(), null, 2);
            if (window.parent && window.parent !== window) {
                window.parent.postMessage({
                    type: 'scenario-editor:apply',
                    scenarioText,
                    mode: this.currentMode || 'universal'
                }, window.location.origin);
            }
        },

        async initialize() {
            this.setupModeSelector();
            this.initEmbedMode();
            this.addEventListeners();

            // Phones: the structure tree starts collapsed — otherwise half a
            // screen of tree sits between the header and the steps.
            if (window.matchMedia?.('(max-width: 767px)').matches) this.setNavigatorCollapsed(true);

            // Header actions: keep «List/Graph · Save · ⋯» on phones, hide the
            // rest behind the «⋯» toggle. Core modules add their buttons
            // (Sync, help, language) after init, hence the observer.
            this.markHeaderExtras();
            const controlsEl = document.querySelector('#scenario-header .controls');
            if (controlsEl && window.MutationObserver) {
                new MutationObserver(() => this.markHeaderExtras())
                    .observe(controlsEl, { childList: true });
            }
            // ResizeObserver fires once for the module-added buttons too.
            setTimeout(() => this.markHeaderExtras(), 400);

            if (this.embed.enabled) {
                this.setupEmbedBridge();
                return;
            }

            await this.resolveApiBase();
            await this.loadScenarioList();
        },

        addEventListeners() {
            this.cutscenes ||= new EditorCore.ScenarioCutscenes.CutsceneEditor(this);
            this.previewJsonButton?.addEventListener('click', () => this.openJsonPreview());
            this.importJsonButton?.addEventListener('click', () => this.openJsonImport());
            document.getElementById('new-scenario-btn')?.addEventListener('click', () => this.switchScenario('', { blank: true }));
            document.getElementById('reload-scenario-btn')?.addEventListener('click', () => this.switchScenario(this.currentFilename, { reload: true }));
            this.saveAsInput.addEventListener('keydown', (event) => {
                if (event.key !== 'Enter') return;
                event.preventDefault();
                this.saveScenario();
            });
            const checkButton = document.getElementById('check-scenario');
            checkButton?.addEventListener('click', async () => {
                if (this._loading || this.isModalOpen()) return;
                this.flushPendingEdits();
                const snapshot = this.snapshotScenario();
                const loadRequest = this._loadRequest;
                const content = this.buildScenarioContent();
                checkButton.disabled = true;
                try {
                    const response = await EditorCore.Http.json(this.apiUrl(), { method: 'POST', body: { action: 'validate', content } });
                    this.flushPendingEdits();
                    if (loadRequest !== this._loadRequest || snapshot !== this.snapshotScenario()) return;
                    const result = response.data || {};
                    if (!response.ok || !result.success) throw new Error(result.error || response.error || `HTTP ${response.status}`);
                    const errors = Array.isArray(result.errors) ? result.errors : [];
                    const warnings = Array.isArray(result.warnings) ? result.warnings : [];
                    this.cutscenes.showIssues(errors, warnings, content);
                    if (errors.length) {
                        this.showToast(`Validation found ${errors.length} error(s).`, 'error');
                    } else {
                        const note = warnings.length ? `${warnings.length} warning(s).` : 'No problems found.';
                        this.showToast(`Scenario is valid. ${note}`, warnings.length ? 'warning' : 'success');
                    }
                } catch (error) {
                    if (loadRequest === this._loadRequest) this.showToast(`Validation failed: ${error.message}`, 'error');
                } finally {
                    checkButton.disabled = false;
                }
            });
            // The overview context card is the persistent problem indicator:
            // clicking (or Enter/Space on it) flashes the first dead link.
            const overviewCard = document.querySelector('[data-overview-context]');
            overviewCard?.addEventListener('click', () => this.focusFirstProblemLink());
            overviewCard?.addEventListener('keydown', (e) => {
                if (e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    this.focusFirstProblemLink();
                }
            });
            this.saveButton.addEventListener('click', () => {
                if (this.embed.enabled) this.applyEmbeddedScenario();
                else this.saveScenario();
            });
            this.scenarioModeSelect?.addEventListener('change', () => {
                if (this.scenarioModeSelect.value === this.currentMode) return;
                this.applyMode(this.scenarioModeSelect.value, { markDirty: true });
                this.hideAddComponentMenu();
                this.renderAll();
                const outsideMode = this.countComponentsOutsideMode();
                if (outsideMode) this.showToast(`${outsideMode} component(s) are unavailable in this scenario type. Replace or remove them before saving.`, 'warning');
            });
            this.scenarioSelect.addEventListener('change', () => this.switchScenario(this.scenarioSelect.value));
            this.addStepButton.addEventListener('click', () => this.addNewStep());
            document.getElementById('navigator-add-step')?.addEventListener('click', () => this.addNewStep());
            this.addGroupButton.addEventListener('click', () => this.addNewGroup());
            this.deleteScenarioBtn.addEventListener('click', () => this.deleteScenario());
            this.modal.saveButton.addEventListener('click', () => this.saveModalChanges());
            this.modal.cancelButton.addEventListener('click', () => this.requestCloseModal());
            this.modal.backdrop?.querySelector('[data-modal-close]')?.addEventListener('click', () => this.requestCloseModal());
            this.modal.backdrop.addEventListener('click', (e) => { if (e.target === this.modal.backdrop) this.requestCloseModal(); });
            // A form the user has typed in is not closed by a stray Esc or click outside without asking.
            const touchModal = (e) => { if (e.isTrusted && this.modal.context) this.modal.context.touched = true; };
            this.modal.formContainer.addEventListener('input', touchModal);
            this.modal.formContainer.addEventListener('change', touchModal);
            this.modal.formContainer.addEventListener('click', (e) => {
                if (e.target.closest?.('[data-list-action], [data-nav-reset], [data-tag-add], [data-tag-remove], [data-items-action]')) touchModal(e);
            });
            this.jsonPreviewModal.closeBtn?.addEventListener('click', () => this.closeJsonPreview());
            this.jsonPreviewModal.copyBtn?.addEventListener('click', () => this.copyJsonPreview());
            this.jsonPreviewModal.backdrop?.addEventListener('click', (e) => { if (e.target === this.jsonPreviewModal.backdrop) this.closeJsonPreview(); });
            this.jsonImportModal.closeBtn?.addEventListener('click', () => this.closeJsonImport());
            this.jsonImportModal.applyBtn?.addEventListener('click', () => this.applyJsonImport());
            this.jsonImportModal.backdrop?.addEventListener('click', (e) => { if (e.target === this.jsonImportModal.backdrop) this.closeJsonImport(); });
            this.modal.formContainer.addEventListener('click', (e) => {
                const listButton = e.target.closest('[data-list-action]');
                if (listButton) {
                    e.preventDefault();
                    this.handleModalListAction(listButton);
                }
            });
            this.bindAddComponentMenu();

            // Delete Group Modal Listeners
            this.deleteGroupModal.cancelBtn.addEventListener('click', () => this.closeDeleteGroupModal());
            this.deleteGroupModal.backdrop.addEventListener('click', (e) => { if(e.target === this.deleteGroupModal.backdrop) this.closeDeleteGroupModal(); });
            this.deleteGroupModal.deleteOnlyBtn.addEventListener('click', () => this.handleDeleteGroup(false));
            this.deleteGroupModal.deleteAndStepsBtn.addEventListener('click', () => this.handleDeleteGroup(true));


            this.arrowModeToggle.addEventListener('change', (e) => {
                this.arrowMode = e.target.checked ? 'editor' : 'navigator';
                this.drawConnections();
            });

            // View mode (list <-> graph/blueprint)
            this.viewModeButtons.list?.addEventListener('click', () => this.switchViewMode('list'));
            this.viewModeButtons.graph?.addEventListener('click', () => this.switchViewMode('graph'));
            // Phones: the graph owns the whole screen, so the way back to the
            // list lives in the graph toolbar.
            this.bpControls.backList?.addEventListener('click', () => this.switchViewMode('list'));
            this.navigatorToggle?.addEventListener('click', () => this.toggleNavigator());
            document.getElementById('collapse-all-steps-btn')?.addEventListener('click', () => this.setAllStepsCollapsed(true));
            document.getElementById('expand-all-steps-btn')?.addEventListener('click', () => this.setAllStepsCollapsed(false));
            this.moreBtn?.addEventListener('click', () => this.toggleHeaderExtras());

            // Blueprint toolbar
            this.bpControls.addStep?.addEventListener('click', () => this.addStepFromGraph());
            this.bpControls.addGroup?.addEventListener('click', () => this.addNewGroup());
            this.bpControls.addComment?.addEventListener('click', () => this.addGraphComment());
            this.bpControls.selectMode?.addEventListener('click', () => this.blueprint?.toggleSelectMode());
            this.bpControls.zoomIn?.addEventListener('click', () => this.blueprint?.zoomIn());
            this.bpControls.zoomOut?.addEventListener('click', () => this.blueprint?.zoomOut());
            document.getElementById('bp-zoom-label')?.addEventListener('click', () => this.blueprint?.resetZoom());
            this.bpControls.fit?.addEventListener('click', () => this.blueprint?.fitToView());
            this.bpControls.relayout?.addEventListener('click', () => this.blueprint?.autoLayoutAll());
            this.bpControls.minimap?.addEventListener('click', () => this.blueprint?.toggleMinimap());
            this.bpFullscreenBtn?.addEventListener('click', () => this.toggleGraphFullscreen());

            // Undo / Redo
            this.undoButton?.addEventListener('click', () => this.undo());
            this.redoButton?.addEventListener('click', () => this.redo());

            // Global keyboard shortcuts (history + graph helpers).
            document.addEventListener('keydown', (e) => this.handleGlobalKeydown(e));

            // Quick-settings popover wiring
            this.setupQuickPopover();
            this.setupTriggers();
            this.setupVariables();
            this.actorPanel = EditorCore.ScenarioActorsPanel.mount(this,
                document.getElementById('sc-actors-dialog'), document.querySelectorAll('[data-open-actors]'));
            EditorCore.ScenarioExprInput?.setVariableProvider(() => this.cachedScenarioVariables());
            EditorCore.ScenarioExprInput?.setTagProvider?.(kind => this.collectScenarioTags(kind));
            this.setupStudioChrome();
            this.setupGroupPolicy();

            const handleEditorEvent = (e) => {
                const stepCard = e.target.closest('.step-card');
                if (!stepCard) return;
                const stepId = stepCard.dataset.stepId;
                const componentItem = e.target.closest('.component-item');
                const componentId = componentItem?.dataset.componentId;

                if (e.type === 'click') {
                    const logicSeg = e.target.closest('.logic-seg');
                    if (logicSeg) { this.setStepCompletionLogic(stepId, logicSeg.dataset.logic); return; }
                    // header logic mini-badge cycles the logic
                    if (e.target.closest('.step-logic-badge')) { this.cycleCompletionLogic(stepId); return; }
                    // the step timer chip opens the settings where the timer lives
                    const settings = e.target.closest('.sc-step-timer, .step-settings-btn');
                    if (settings) { this.openStepQuickPopover(stepId, settings.getBoundingClientRect()); return; }
                    // click the ID chip in the header to rename inline
                    if (e.target.closest('.step-header .step-id-display')) {
                        e.stopPropagation();
                        this.startInlineRename(stepCard, stepId);
                        return;
                    }
                    if (e.target.closest('.delete-btn')) this.handleDelete(stepId, componentId);
                    else if (e.target.closest('.duplicate-btn')) this.handleDuplicate(stepId, componentId);
                    else if (e.target.closest('.insert-step-btn')) this.addNewStep(stepId);
                    else if (e.target.closest('.edit-btn')) this.openEditModal(stepId, componentId);
                    else if (e.target.closest('.add-component-btn')) this.showAddComponentMenu(e.target.closest('.add-component-btn'), stepId);
                    else if (e.target.closest('.toggle-icon')) {
                        const isCollapsed = stepCard.querySelector('.step-body').classList.toggle('hidden');
                        e.target.closest('.toggle-icon').classList.toggle('rotate-[-90deg]', isCollapsed);
                        stepCard.classList.toggle('is-collapsed', isCollapsed);
                        if (isCollapsed) {
                            this.uiState.collapsedSteps.add(stepId);
                            const step = this.findStep(stepId);
                            if (step) this.updateStepCollapsedPreview(stepCard, step);
                        } else {
                            this.uiState.collapsedSteps.delete(stepId);
                        }
                        this.drawConnections();
                    }
                } else if (e.type === 'keydown') {
                    if (e.key === 'Enter' && e.target.matches('.step-header')) {
                        e.preventDefault();
                        this.openStepQuickPopover(stepId, e.target.getBoundingClientRect());
                        return;
                    }
                    const seg = e.target.closest('.logic-seg');
                    if (seg && (e.key === 'Enter' || e.key === ' ')) {
                        e.preventDefault();
                        this.setStepCompletionLogic(stepId, seg.dataset.logic);
                    }
                } else if (e.type === 'dblclick') {
                    if (componentId) { this.openEditModal(stepId, componentId); return; }
                    // Double-click on the step header free area -> quick settings popover.
                    const header = e.target.closest('.step-header');
                    if (header && !e.target.closest('.controls-container') &&
                        !e.target.closest('.step-id-display') && !e.target.closest('.toggle-icon') &&
                        !e.target.closest('.drag-zone') && !e.target.closest('.step-logic-badge')) {
                        const rect = header.getBoundingClientRect();
                        this.openStepQuickPopover(stepId, rect);
                    }
                } else if (e.type === 'input') {
                    const step = this.findStep(stepId);
                    if (!step) return;
                    if (e.target.matches('.step-id-input')) this.debouncedUpdate(step, e.target.value);
                    else if (e.target.matches('.msg-info-input')) {
                        step.msg_info = e.target.value;
                        this.updateStepObjective(stepCard, step);
                    }
                    else if (e.target.matches('.step-delay-input')) {
                        delete step.delay;
                        step.delay_s = Number(e.target.value) || 0;
                        this.updateStepDelayDisplay(stepCard, step.delay_s);
                    }
                    else if (e.target.matches('.call-step-input')) {
                        if (e.target.value.trim()) step.call_step_id = e.target.value.trim();
                        else delete step.call_step_id;
                        this.updateStepCallDisplay(stepCard, step);
                    }
                } else if (e.type === 'change') {
                    const step = this.findStep(stepId);
                    if (!step) return;
                    if (e.target.matches('.completion-logic-select')) {
                        this.setStepCompletionLogic(stepId, e.target.value);
                    }
                }
            };

            ['click', 'dblclick', 'input', 'change', 'keydown'].forEach(eventType => {
                this.editorContainer.addEventListener(eventType, handleEditorEvent);
            });

            // Use a throttled approach for smoother arrow updates on scroll
            window.addEventListener('scroll', () => {
                if (!this.isTicking) {
                    window.requestAnimationFrame(() => {
                        this.drawConnections();
                        this.isTicking = false;
                    });
                    this.isTicking = true;
                }
            }, true);
            window.addEventListener('resize', EditorCore.utils.debounce(() => this.drawConnections(), 50));
            window.addEventListener('orientationchange', () => setTimeout(() => this.drawConnections(), 120));

            // Leaving phone width (rotation, resized window): the tree is a
            // normal column again, so drop the collapsed state.
            window.addEventListener('resize', EditorCore.utils.debounce(() => {
                if (window.innerWidth > 767) this.setNavigatorCollapsed(false);
            }, 150));

            // Arrows must follow the layout when cards grow/shrink (a group
            // expands, a step is collapsed, a summary wraps on narrow
            // screens). Observing the two columns catches all of it.
            if (window.ResizeObserver) {
                const ro = new ResizeObserver(() => this.scheduleDrawConnections());
                ro.observe(this.editorContainer);
                if (this.navigatorElement) ro.observe(this.navigatorElement);
                this.connectionsObserver = ro;
            }
        }
    });
})();

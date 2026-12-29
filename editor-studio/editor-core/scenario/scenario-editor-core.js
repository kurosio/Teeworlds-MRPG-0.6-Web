/* ============================================================
   Scenario editor core — the ScenarioEditor class shell: element
   binding, state, history/undo, keyboard handling, the quick
   popover, inline rename and the mode selector.
   Feature behaviour lives in the sibling scenario-editor-*.js
   modules, which attach their methods to ScenarioEditor.prototype.
   Load order on the page: this file first, then the feature
   modules, then scenario-app.js (bootstrap).
   ============================================================ */
(() => {
    class ScenarioEditor {
        constructor() {
            this.bindElements();
            this.initState();
            this.initialize();
        }

        bindElements() {
            this.mainContainer = document.querySelector('.main-container');
            this.editorContainer = document.getElementById('editor-container');
            this.navigatorTree = document.getElementById('navigator-tree');
            this.navigatorSearch = document.getElementById('navigator-search');
            this.navigatorElement = document.getElementById('navigator');
            this.scenarioHeader = document.getElementById('scenario-header');
            this.navigatorToggle = document.getElementById('navigator-toggle');
            this.navigatorCount = document.getElementById('navigator-count');
            this.connectionsContainer = document.getElementById('connections-svg-container');
            this.addStepButton = document.getElementById('add-step-button');
            this.addGroupButton = document.getElementById('add-group-btn');
            this.scenarioSelect = document.getElementById('scenario-select');
            this.scenarioModeSelect = document.getElementById('scenario-mode-select');
            this.previewJsonButton = document.getElementById('preview-json-button');
            this.importJsonButton = document.getElementById('import-json-button');
            this.deleteScenarioBtn = document.getElementById('delete-scenario-btn');
            this.saveButton = document.getElementById('save-button');
            this.saveAsInput = document.getElementById('save-as-filename');
            this.dirtyPill = document.getElementById('dirty-pill');
            this.toastContainer = document.getElementById('toast-container');
            this.stats = {
                steps: document.getElementById('scenario-stat-steps'),
                components: document.getElementById('scenario-stat-components'),
                groups: document.getElementById('scenario-stat-groups'),
                context: document.getElementById('scenario-stat-context')
            };
            this.jsonPreviewModal = {
                backdrop: document.getElementById('json-preview-modal'),
                output: document.getElementById('json-preview-output'),
                copyBtn: document.getElementById('json-preview-copy'),
                closeBtn: document.getElementById('json-preview-close')
            };
            this.jsonImportModal = {
                backdrop: document.getElementById('json-import-modal'),
                input: document.getElementById('json-import-input'),
                mode: document.getElementById('json-import-mode'),
                applyBtn: document.getElementById('json-import-apply'),
                closeBtn: document.getElementById('json-import-close')
            };
            this.arrowModeToggle = document.getElementById('arrow-mode-toggle');
            this.viewModeButtons = {
                list: document.getElementById('view-mode-list'),
                graph: document.getElementById('view-mode-graph')
            };
            this.bpCanvas = document.getElementById('bp-canvas');
            this.bpControls = {
                addStep: document.getElementById('bp-add-step'),
                addGroup: document.getElementById('bp-add-group'),
                addComment: document.getElementById('bp-add-comment'),
                selectMode: document.getElementById('bp-select-mode'),
                zoomIn: document.getElementById('bp-zoom-in'),
                zoomOut: document.getElementById('bp-zoom-out'),
                fit: document.getElementById('bp-fit'),
                relayout: document.getElementById('bp-relayout'),
                minimap: document.getElementById('bp-minimap-toggle'),
                backList: document.getElementById('bp-back-list')
            };
            this.bpMinimap = document.getElementById('bp-minimap');
            this.modal = { backdrop: document.getElementById('modal-backdrop'), title: document.getElementById('modal-title'), formContainer: document.getElementById('modal-form-container'), saveButton: document.getElementById('modal-save'), cancelButton: document.getElementById('modal-cancel'), context: null, dynamicRefreshAbort: null };
            this.deleteGroupModal = {
                backdrop: document.getElementById('delete-group-modal-backdrop'),
                cancelBtn: document.getElementById('delete-group-cancel-btn'),
                deleteOnlyBtn: document.getElementById('delete-group-only-btn'),
                deleteAndStepsBtn: document.getElementById('delete-group-and-steps-btn'),
                contextGroupId: null
            };
            this.addComponentMenu = { element: document.getElementById('add-component-menu'), targetStepId: null };
            this.quickPopover = {
                element: document.getElementById('step-quick-popover'),
                id: document.getElementById('qp-id'),
                delay: document.getElementById('qp-delay'),
                call: document.getElementById('qp-call'),
                timeout: document.getElementById('qp-timeout'),
                timeoutTarget: document.getElementById('qp-timeout-target'),
                msg: document.getElementById('qp-msg'),
                logic: document.getElementById('qp-logic'),
                stepId: null
            };
            this.bpFullscreenBtn = document.getElementById('bp-fullscreen');
            this.moreBtn = document.getElementById('scenario-more-btn');
            this.undoButton = document.getElementById('undo-button');
            this.redoButton = document.getElementById('redo-button');
            this.templates = { step: document.getElementById('step-card-template'), component: document.getElementById('component-item-template') };
        }

        initState() {
            this.arrowMode = 'navigator'; // 'navigator' or 'editor'
            this.viewMode = 'list'; // 'list' or 'graph'
            this.blueprint = null;  // lazily created BlueprintView
            this.scenarioData = { steps: [], editor_data: { groups: [] } };
            this.uiState = { collapsedSteps: new Set() }; // Save UI state like collapsed cards
            this.allComponentTypes = EditorCore.schemas.componentSchemas;
            this.scenarioModes = EditorCore.schemas.scenarioModeSchemas || {};
            this.currentMode = 'default';
            this.scenarioEvents = {
                general: 'Standard',
                on_recieve_objectives: 'On objectives received',
                on_complete_objectives: 'On objectives completed',
                on_end: 'On step end',
                on_equip: 'On item equipped',
                on_got: 'On item received',
                on_lost: 'On item lost',
                on_use: 'On item used',
                on_unequip: 'On item unequipped'
            };
            this.componentTypes = this.getComponentTypesByMode(this.currentMode);
            this.convertedComponentCount = 0;
            this.debouncedUpdate = EditorCore.utils.debounce((step, newId) => this.updateStepId(step, newId), 400);
            this.sortableInstances = [];
            this.isTicking = false; // For scroll throttling
            this.stepIndex = new Map();
            this.componentStepIndex = new Map();
            this.linkIndex = null; // single-pass link index, rebuilt with the other indexes
            this._linkFieldCache = new Map(); // schema link fields per component type
            this.apiBase = ""; // auto-detected base path to api.php
            this.currentFilename = '';
            this.embed = {
                enabled: false,
                initialized: false,
                mode: null,
                worldId: null,
                scenarioText: ""
            };
            this.dirty = EditorCore.Dirty.create({
                root: document.body,
                pill: this.dirtyPill,
                beforeUnload: true,
                // View-only controls and draft dialogs: picking a file, filtering the tree or
                // typing in a component form is not an edit yet (the form marks it on save).
                ignore: '#scenario-select, #save-as-filename, #arrow-mode-toggle, #navigator-search, ' +
                    '#modal-backdrop, #delete-group-modal-backdrop, #json-preview-modal, #json-import-modal, ' +
                    '#add-component-menu, [data-trigger-scope], .bp-link-filter',
                onDirtyChange: (dirty) => {
                    this.saveButton?.classList.toggle('ring-2', dirty);
                    this.saveButton?.classList.toggle('ring-amber-400/40', dirty);
                }
            });

            // ---- Undo/Redo history -------------------------------------
            // Snapshots of scenarioData (deep clones). We wrap dirty.markDirty
            // so any data mutation records a (debounced) history entry.
            this.history = { stack: [], index: -1, max: 80, suspended: false };
            this._rawMarkDirty = this.dirty.markDirty.bind(this.dirty);
            this.dirty.markDirty = (...args) => {
                this._variablesCache = null;
                this._tagsCache = null;
                this._rawMarkDirty(...args);
                this.scheduleHistorySnapshot();
            };
            this._historyDebounce = EditorCore.utils.debounce(() => this.commitHistorySnapshot(), 350);
        }

        //==================================================
        // UNDO / REDO HISTORY
        //==================================================
        snapshotScenario() {
            return JSON.stringify(this.scenarioData);
        }

        resetHistory() {
            this.history.stack = [this.snapshotScenario()];
            this.history.index = 0;
            this.updateUndoRedoButtons();
        }

        scheduleHistorySnapshot() {
            if (this.history.suspended) return;
            this._historyDebounce?.();
        }

        commitHistorySnapshot() {
            if (this.history.suspended) return;
            const snap = this.snapshotScenario();
            const h = this.history;
            if (h.stack[h.index] === snap) return; // no change
            // drop any redo branch
            h.stack = h.stack.slice(0, h.index + 1);
            h.stack.push(snap);
            if (h.stack.length > h.max) h.stack.shift();
            h.index = h.stack.length - 1;
            this.updateUndoRedoButtons();
        }

        applyHistorySnapshot(snap) {
            if (typeof snap !== 'string') return;
            let data;
            try { data = JSON.parse(snap); } catch { return; }
            this.history.suspended = true;
            try {
                // a pending rename of a step belongs to the state being left
                this.debouncedUpdate?.cancel?.();
                this.scenarioData = data;
                // keep current view-mode; just re-render everything
                this.applyMode(this.detectModeFromScenarioData(this.scenarioData));
                this.renderAll();
                this._rawMarkDirty();
            } finally {
                // a failed render must not switch the history off for the rest of the session
                this.history.suspended = false;
            }
        }

        // Undo/redo swap the whole document. An open component form still points at the
        // component it was opened for, so its Save would write into a detached object.
        historyBlocked() {
            if (!this.isModalOpen()) return false;
            this.showToast('Close the component form before undoing or redoing.', 'info');
            return true;
        }

        undo() {
            if (this.historyBlocked()) return;
            // make sure the latest pending edit is captured before stepping back
            this.commitHistorySnapshot();
            const h = this.history;
            if (h.index <= 0) { this.showToast('Nothing to undo', 'info'); return; }
            h.index -= 1;
            this.applyHistorySnapshot(h.stack[h.index]);
            this.updateUndoRedoButtons();
            this.showToast('Undone', 'info');
        }

        redo() {
            if (this.historyBlocked()) return;
            // an edit made just now ends the redo branch (it would be lost otherwise)
            this.commitHistorySnapshot();
            const h = this.history;
            if (h.index >= h.stack.length - 1) { this.showToast('Nothing to redo', 'info'); return; }
            h.index += 1;
            this.applyHistorySnapshot(h.stack[h.index]);
            this.updateUndoRedoButtons();
            this.showToast('Redone', 'info');
        }

        updateUndoRedoButtons() {
            const h = this.history;
            const canUndo = h.index > 0;
            const canRedo = h.index < h.stack.length - 1;
            if (this.undoButton) this.undoButton.disabled = !canUndo;
            if (this.redoButton) this.redoButton.disabled = !canRedo;
        }

        //==================================================
        // KEYBOARD SHORTCUTS
        //==================================================
        handleGlobalKeydown(e) {
            const key = (e.key || '').toLowerCase();
            const ctrl = e.ctrlKey || e.metaKey;
            if (this.actorPanel?.open) {
                // the dialog owns the keyboard; Ctrl+S still saves (not the browser's «Save page»)
                if (ctrl && key === 's') {
                    e.preventDefault();
                    // closed first: a failed check opens the component card underneath
                    this.actorPanel.close();
                    if (!this.embed.enabled) this.saveScenario();
                }
                return;
            }

            // Esc closes transient UI (верхнее окно — первым)
            if (key === 'escape') {
                if (this.isModalOpen()) { this.requestCloseModal(); return; }
                if (this.quickPopover?.element?.classList.contains('is-open')) { this.closeStepQuickPopover(); return; }
                if (!this.addComponentMenu.element.classList.contains('hidden')) { this.hideAddComponentMenu({ restoreFocus: true }); return; }
                if (this.viewMode === 'graph' && this.blueprint?.hasSelection?.()) { this.blueprint.clearSelection(); return; }
            }

            if (!ctrl) {
                // graph-only single-key helpers when not typing
                if (!this.isTypingTarget(e.target) && this.viewMode === 'graph' && this.blueprint) {
                    if (key === 'f') { e.preventDefault(); this.blueprint.fitToView(); return; }
                    if (key === '=' || key === '+') { e.preventDefault(); this.blueprint.zoomIn(); return; }
                    if (key === '-' || key === '_') { e.preventDefault(); this.blueprint.zoomOut(); return; }
                }
                return;
            }

            // Ctrl+A in graph selects all nodes
            if (key === 'a' && this.viewMode === 'graph' && this.blueprint && !this.isTypingTarget(e.target)) {
                e.preventDefault();
                this.blueprint.selectAll();
                return;
            }

            // Ctrl/Cmd combos
            const insideDraft = this.isTypingTarget(e.target) &&
                (this.isModalOpen() || e.target.closest?.('#sc-trigger-body, #sc-variable-body, #step-quick-popover'));
            if (insideDraft && (key === 'z' || key === 'y')) return;
            if (key === 'z') {
                // Only multi-line text areas keep their native undo; for single
                // inputs and the canvas we run the scenario-level history so
                // Ctrl+Z always works (incl. right after adding a step).
                const tag = (e.target?.tagName || '').toLowerCase();
                if (tag === 'textarea') return;
                e.preventDefault();
                if (e.shiftKey) this.redo(); else this.undo();
            } else if (key === 'y' || key === 'u') {
                // Ctrl+U / Ctrl+Y -> redo (Ctrl+U requested by spec)
                e.preventDefault();
                this.redo();
            } else if (key === 's') {
                e.preventDefault();
                // Открыта карточка компонента — Ctrl+S применяет её правки,
                // а не сохраняет сценарий целиком (иначе правки терялись).
                if (this.isModalOpen()) { this.saveModalChanges(); return; }
                if (!this.embed.enabled) this.saveScenario();
            }
        }

        isModalOpen() {
            return !!this.modal?.backdrop && !this.modal.backdrop.classList.contains('hidden');
        }

        isTypingTarget(el) {
            if (!el) return false;
            const tag = (el.tagName || '').toLowerCase();
            return tag === 'input' || tag === 'textarea' || tag === 'select' || el.isContentEditable;
        }

        //==================================================
        // FULLSCREEN (graph)
        //==================================================
        toggleGraphFullscreen() {
            const on = document.body.classList.toggle('bp-fullscreen');
            if (this.bpFullscreenBtn) {
                const icon = this.bpFullscreenBtn.querySelector('i');
                if (icon) icon.className = on ? 'fa-solid fa-compress' : 'fa-solid fa-expand';
                this.bpFullscreenBtn.title = on ? 'Exit full screen' : 'Full screen';
                this.bpFullscreenBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
            }
            // recompute sticky offsets + redraw after layout change
            requestAnimationFrame(() => { this.blueprint?.applyTransform?.(); this.blueprint?.drawWires?.(); });
        }

        // Leaving graph mode for ANY reason must drop the graph-only
        // fullscreen class: its CSS hides the header (with the List/Graph
        // tabs), so a leaked class strands the user in the step list with
        // no clickable way back into the graph ("collapsed the graph,
        // came back to steps, and can no longer enter graph mode").
        clearGraphFullscreen() {
            document.body.classList.remove('bp-fullscreen');
            if (this.bpFullscreenBtn) {
                const icon = this.bpFullscreenBtn.querySelector('i');
                if (icon) icon.className = 'fa-solid fa-expand';
                this.bpFullscreenBtn.title = 'Full screen';
                this.bpFullscreenBtn.setAttribute('aria-pressed', 'false');
            }
        }

        //==================================================
        // QUICK STEP POPOVER (double-click on step header)
        //==================================================
        setupQuickPopover() {
            const qp = this.quickPopover;
            if (!qp?.element) return;
            qp.msg.addEventListener('input', () => {
                const step = this.findStep(qp.stepId); if (!step) return;
                if (qp.msg.value) step.msg_info = qp.msg.value; else delete step.msg_info;
                this.syncStepCardFields(step);
                this.dirty.markDirty();
            });
            qp.delay.addEventListener('input', () => {
                const step = this.findStep(qp.stepId); if (!step) return;
                const d = Number(qp.delay.value) || 0;
                delete step.delay;
                if (d > 0) step.delay_s = d; else delete step.delay_s;
                this.syncStepCardFields(step);
                this.dirty.markDirty();
            });
            qp.call?.addEventListener('input', () => {
                const step = this.findStep(qp.stepId); if (!step) return;
                if (qp.call.value.trim()) step.call_step_id = qp.call.value.trim();
                else delete step.call_step_id;
                this.syncStepCardFields(step);
                this.dirty.markDirty();
            });
            qp.timeout?.addEventListener('input', () => {
                const step = this.findStep(qp.stepId);
                if (!step) return;
                const field = EditorCore.FieldRenderer;
                const value = field.getInputValue(qp.timeout);
                if (value === '') delete step.timeout; else step.timeout = value;
                field.updateExpressionError(qp.timeout);
                this.refreshStepTimerChip(step);
                this.dirty.markDirty();
            });
            qp.timeout?.addEventListener('change', () => {
                if (this.viewMode === 'graph') this.refreshBlueprint();
            });
            qp.timeoutTarget?.addEventListener('change', () => {
                const step = this.findStep(qp.stepId);
                if (!step) return;
                qp.timeoutTarget.removeAttribute('aria-invalid');
                qp.timeoutTarget.nextElementSibling.textContent = '';
                if (qp.timeoutTarget.value) step.timeout_step_id = qp.timeoutTarget.value;
                else delete step.timeout_step_id;
                this.refreshStepTimerChip(step);
                this.dirty.markDirty();
                if (this.viewMode === 'graph') this.refreshBlueprint();
            });
            qp.id.addEventListener('change', () => {
                const step = this.findStep(qp.stepId); if (!step) return;
                const newId = (qp.id.value || '').trim();
                if (newId && newId !== step.id) {
                    const ok = this.renameStep(step.id, newId);
                    if (ok) qp.stepId = newId; else qp.id.value = step.id;
                }
            });
            qp.id.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); qp.id.blur(); } });
            qp.logic.addEventListener('click', (e) => {
                const seg = e.target.closest('.logic-seg');
                if (!seg) return;
                this.setStepCompletionLogic(qp.stepId, seg.dataset.logic);
                this.syncQuickPopoverLogic();
            });
            // close on outside click
            document.addEventListener('mousedown', (e) => {
                if (!qp.element.classList.contains('is-open')) return;
                if (qp.element.contains(e.target)) return;
                this.closeStepQuickPopover();
            });
        }

        syncQuickPopoverLogic() {
            const qp = this.quickPopover;
            const step = this.findStep(qp.stepId);
            if (!step) return;
            const logic = this.getCompletionLogic(step);
            qp.logic.querySelectorAll('.logic-seg').forEach(seg => {
                seg.classList.toggle('is-active', seg.dataset.logic === logic);
            });
            // Hide the logic block when the step has <= 1 component.
            const showLogic = (step.components || []).filter(Boolean).length > 1;
            const logicWrap = qp.logic.closest('.qp-logic');
            if (logicWrap) logicWrap.classList.toggle('hidden', !showLogic);
        }

        openStepQuickPopover(stepId, anchorRect) {
            const qp = this.quickPopover;
            const step = this.findStep(stepId);
            if (!qp?.element || !step) return;
            qp.stepId = stepId;
            qp.id.value = step.id;
            qp.delay.value = step.delay_s ?? (step.delay ? step.delay / 50 : '');
            qp.call.value = step.call_step_id || '';
            if (qp.timeout && qp.timeoutTarget) {
                qp.timeout.value = step.timeout ?? '';
                this.populateStepDropdown(qp.timeoutTarget, step.timeout_step_id, null, this.getStepEventKey(step.id));
                qp.timeoutTarget.removeAttribute('aria-invalid');
                qp.timeoutTarget.nextElementSibling.textContent = '';
                EditorCore.FieldRenderer.updateExpressionError(qp.timeout);
            }
            qp.msg.value = step.msg_info || '';
            this.syncQuickPopoverLogic();

            qp.element.classList.add('is-open');
            const margin = 8;
            const w = qp.element.offsetWidth || 340;
            const h = qp.element.offsetHeight || 260;
            let left = anchorRect.left;
            let top = anchorRect.bottom + 6;
            if (left + w + margin > window.innerWidth) left = Math.max(margin, window.innerWidth - w - margin);
            if (top + h + margin > window.innerHeight) {
                const above = anchorRect.top - 6 - h;
                top = above > margin ? above : Math.max(margin, window.innerHeight - h - margin);
            }
            qp.element.style.left = `${Math.max(margin, left)}px`;
            qp.element.style.top = `${Math.max(margin, top)}px`;
            qp.id.focus({ preventScroll: true });
        }

        closeStepQuickPopover() {
            this.quickPopover?.element?.classList.remove('is-open');
            if (this.quickPopover) this.quickPopover.stepId = null;
        }

        // The quick settings edit the same message and delay the step card shows: keep the
        // card in step without rebuilding it (a rebuild under the pointer would eat a click).
        syncStepCardFields(step) {
            const card = step && document.getElementById(`step-card-${step.id}`);
            if (!card) return;
            const msg = card.querySelector('.msg-info-input');
            if (msg && msg !== document.activeElement) msg.value = step.msg_info || '';
            this.updateStepObjective(card, step);
            const delay = card.querySelector('.step-delay-input');
            if (delay && delay !== document.activeElement) delay.value = step.delay_s ?? (step.delay ? step.delay / 50 : '');
            this.updateStepDelayDisplay(card, step.delay_s ?? (step.delay || 0) / 50);
            const call = card.querySelector('.call-step-input');
            if (call && call !== document.activeElement) call.value = step.call_step_id || '';
            this.updateStepCallDisplay(card, step);
            if (card.classList.contains('is-collapsed')) this.updateStepCollapsedPreview(card, step);
        }

        // Inline-rename via the ID chip in the step header.
        startInlineRename(stepCard, stepId) {
            const chip = stepCard.querySelector('.step-header .step-id-display');
            if (!chip || chip.isContentEditable) return;
            const original = stepId;
            chip.contentEditable = 'true';
            chip.classList.add('is-editing');
            chip.focus();
            // select all text
            const range = document.createRange();
            range.selectNodeContents(chip);
            const selit = window.getSelection();
            selit.removeAllRanges(); selit.addRange(range);

            let done = false;
            const finish = (commit) => {
                if (done) return; done = true;
                chip.contentEditable = 'false';
                chip.classList.remove('is-editing');
                const val = chip.textContent.trim();
                chip.removeEventListener('blur', onBlur);
                chip.removeEventListener('keydown', onKey);
                if (commit && val && val !== original) {
                    if (!this.renameStep(original, val)) chip.textContent = original;
                } else {
                    chip.textContent = original;
                }
            };
            const onBlur = () => finish(true);
            const onKey = (ev) => {
                if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
                else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
            };
            chip.addEventListener('blur', onBlur);
            chip.addEventListener('keydown', onKey);
        }

        // Rename a step by id (used by inline edit + quick popover).
        renameStep(oldId, newId) {
            const step = this.findStep(oldId);
            if (!step) return false;
            const clean = String(newId).trim();
            if (!clean || !/^[a-zA-Z0-9_]+$/.test(clean)) {
                this.showToast('The ID may contain only latin letters, digits and _', 'error');
                return false;
            }
            if (clean !== oldId && this.scenarioData.steps.some(s => s.id === clean)) {
                this.showToast(`ID "${clean}" is already in use!`, 'error');
                return false;
            }
            this.updateStepId(step, clean);
            return true;
        }

        setupModeSelector() {
            const modes = Object.entries(this.scenarioModes);
            if (modes.length > 0) {
                this.currentMode = modes[0][0];
                this.componentTypes = this.getComponentTypesByMode(this.currentMode);
                return;
            }

            this.currentMode = 'default';
            this.componentTypes = this.getComponentTypesByMode(this.currentMode);
        }
    }

    window.ScenarioEditor = ScenarioEditor;
})();

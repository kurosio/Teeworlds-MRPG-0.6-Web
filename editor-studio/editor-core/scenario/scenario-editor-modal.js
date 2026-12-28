/* ============================================================
   Scenario editor: step creation/deletion/duplication entry
   points, actor drafts and the component edit modal (form build,
   dynamic refresh, collect and save).
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        addNewStep(afterStepId) {
            const previous = afterStepId ? this.findStep(afterStepId) : null;
            this.flushPendingEdits();
            const steps = this.scenarioData.steps;
            const after = previous ? steps.indexOf(previous) : -1;
            const newId = this.generateUniqueId('step');
            steps.splice(after < 0 ? steps.length : after + 1, 0, { id: newId, components: [] });
            this.addStepToViewState(newId, previous?.id);
            this.renderAll();
            this.dirty.markDirty();
            const newCard = document.getElementById(`step-card-${newId}`);
            newCard?.scrollIntoView({ behavior: 'smooth', block: 'center' });
            newCard?.querySelector('.step-id-input')?.focus();
        },

        async handleDelete(stepId, componentId) {
            let resetLinks = [];
            if (componentId) {
                const step = this.findStep(stepId);
                if (!step || !Array.isArray(step.components)) return;
                const comp = step.components.find(c => c && c.component_id === componentId);
                if (!comp) return;
                const info = this.componentTypes[comp.type] || this.allComponentTypes[comp.type];
                const label = info?.name || comp.type || 'component';
                if (!await EditorCore.Page.confirm(`Delete the component “${label}”?`)) return;
                step.components = step.components.filter(c => c && c.component_id !== componentId);
            } else {
                // Warn before deleting: links from surviving steps would
                // otherwise dangle ("step missing") and block saving. They
                // are reset to the default transition automatically below.
                const inbound = this.findLinksToStepIds(stepId, { excludeStepIds: new Set([stepId]) });
                let message = this.translateText('Are you sure you want to delete the step "{0}"?', [stepId]);
                if (inbound.length) {
                    const sourceIds = [...new Set(inbound.map((link) => link.stepId))];
                    const shown = sourceIds.slice(0, 3).join(', ');
                    const more = sourceIds.length > 3 ? ` +${sourceIds.length - 3}` : '';
                    message += '\n' + this.translateText(
                        '{0} link(s) from step(s) {1}{2} will be reset to the default transition (Continue chain / Keep waiting).',
                        [inbound.length, shown, more]);
                    if (inbound.some(link => link.owner && !link.stepTarget))
                        message += '\n' + this.translateText('Choice and rank targets must be selected again before saving.');
                }
                if (!await EditorCore.Page.confirm(message, { danger: true, confirmText: 'Delete', title: 'Delete step' })) return;
                this.scenarioData.steps = this.scenarioData.steps.filter(s => s.id !== stepId);
                this.removeStepFromViewState(stepId);
                resetLinks = this.resetLinksToStepIds(stepId, { keepTriggerGotos: true });
            }
            this.renderAll();
            this.dirty.markDirty();
            if (resetLinks.length) {
                const reset = resetLinks.filter(link => !link.kept).length;
                const gotos = resetLinks.filter(link => link.kept).length;
                const messages = [];
                if (reset) messages.push(this.translateText('Step deleted. {0} link(s) reset to the default transition.', [reset]));
                if (gotos) messages.push(this.translateText('{0} trigger jump(s) point at deleted steps — repoint them before saving.', [gotos]));
                this.showToast(messages.join(' '), 'warning');
            }
        },

        // The same tag would replace the first actor: the copy gets its own, two tiles to the right.
        makeActorCopy(component, stepId) {
            const previous = String(component.tag || '').trim();
            const taken = new Set(this.actorRoster(stepId));
            const base = (previous || 'actor').replace(/_\d+$/, '').slice(0, 44);
            let number = 2;
            while (taken.has(`${base}_${number}`)) number++;
            component.tag = `${base}_${number}`;
            // its own lines that named it explicitly stay its own
            for (const line of Array.isArray(component.dialog) ? component.dialog : [])
                if (line?.tag === previous) delete line.tag;
            if (Number.isFinite(component.position?.x)) component.position = { ...component.position, x: component.position.x + 64 };
            this.showToast(this.translateText('The copy is a new actor “{0}”, two tiles to the right.', [component.tag]), 'success');
        },

        handleDuplicate(stepId, componentId) {
            if (componentId) {
                const step = this.findStep(stepId);
                const component = this.findComponent(stepId, componentId);
                if (step && component) {
                    if (!this.componentAllowedInMode(component.type)) {
                        this.showToast('This component is not available in the current scenario type.', 'error');
                        return;
                    }
                    if (!Array.isArray(step.components)) step.components = [];
                    const componentIndex = step.components.findIndex(c => c && c.component_id === componentId);
                    const newComponent = EditorCore.utils.cloneData(component);
                    newComponent.component_id = this.generateUUID();
                    if (newComponent.type === 'actor_create') this.makeActorCopy(newComponent, stepId);
                    step.components.splice(componentIndex < 0 ? step.components.length : componentIndex + 1, 0, newComponent);
                }
            } else {
                const step = this.findStep(stepId);
                if (step) {
                    if ((step.components || []).some(c => !this.componentAllowedInMode(c?.type))) {
                        this.showToast('This step contains components unavailable in the current scenario type.', 'error');
                        return;
                    }
                    const stepIndex = this.scenarioData.steps.findIndex(s => s.id === stepId);
                    const newStep = EditorCore.utils.cloneData(step);
                    newStep.id = this.generateUniqueId(step.id);
                    this.remapStepLinks(newStep, new Map([[step.id, newStep.id]]));
                    (newStep.components || []).forEach(c => {
                        c.component_id = this.generateUUID();
                    });
                    this.scenarioData.steps.splice(stepIndex + 1, 0, newStep);
                    this.addStepToViewState(newStep.id, stepId);
                }
            }
            this.renderAll();
            this.dirty.markDirty();
        },

        updateStepId(stepToUpdate, newId) {
            // a delayed rename can arrive after the document was replaced (load, undo)
            if (!stepToUpdate || !this.scenarioData.steps.includes(stepToUpdate)) return;
            const oldId = stepToUpdate.id;
            newId = String(newId ?? '').trim();
            if (oldId === newId || !newId) return;
            // the ID field shows the problem itself (red ring); a half-typed invalid ID must
            // not reach the links of other steps
            if (!/^[a-zA-Z0-9_]+$/.test(newId)) {
                this.validateAllStepIds();
                return;
            }
            
            const isUnique = !this.scenarioData.steps.some(s => s.id === newId);
            if (!isUnique) {
                this.showToast(`ID "${newId}" is already in use!`, 'error');
                this.validateAllStepIds(); 
                return;
            }

            stepToUpdate.id = newId;
            for (const scope of ['', ...Object.keys(this.scenarioData.eventTriggers || {})]) {
                this.remapTriggerLinks(this.getRunTriggers(scope) || [], new Map([[oldId, newId]]));
            }
            const ids = new Map([[oldId, newId]]);
            this.scenarioData.steps.forEach(step => this.remapStepLinks(step, ids));
            this.updateStepIdInViewState(oldId, newId);
            this.renderAll();
            this.dirty.markDirty();
        },

        openActorDraft(stepId, type, tag, preset) {
            const step = this.findStep(stepId);
            if (!step || !this.componentTypes[type]) return;
            const draft = { ...this.createComponentDefaults(type), component_id: this.generateUUID() };
            if (tag) draft.tag = tag;
            if (preset === 'talk') this.seedTalk(draft, stepId);
            this.openEditModal(stepId, draft.component_id, draft);
        },

        // Actors of the run, in the order they are created.
        actorRoster(stepId) {
            return [...this.scenarioActorTags(this.getStepEventKey(stepId))];
        },

        // The same actors, the ones on stage at the step first.
        actorsNear(stepId) {
            const scope = this.getStepEventKey(stepId);
            const steps = this.scenarioData.steps.filter(step => this.getStepEventKey(step.id) === scope);
            return EditorCore.ScenarioActorsPanel.nearby(steps, stepId, this.actorRoster(stepId));
        },

        seedTalk(component, stepId) {
            EditorCore.ScenarioActorsPanel.seedTalk(component, this.actorsNear(stepId), this.actorRoster(stepId));
        },

        openEditModal(stepId, componentId, draft = null) {
            const component = draft || this.findComponent(stepId, componentId);
            const step = this.findStep(stepId);
            if (!step || !component) return;
            const data = EditorCore.utils.cloneData(component);
            // These blueprints keep omitted fields omitted (they mean the server default). The
            // form shows those defaults instead of empty boxes: an empty number would come back
            // as 0 (a spawn radius of 0, a follower that never catches up) and an unchecked box
            // as false (a smooth camera turned hard).
            if (['spawn_mobs', 'world_objective'].includes(data.type) || String(data.type || '').startsWith('actor_')) {
                const fields = this.allComponentTypes[data.type]?.fields || {};
                EditorCore.schemas.applyDefaults(data, fields);
                for (const [key, field] of Object.entries(fields)) {
                    if (data[key] === undefined && field.optional && typeof field.default === 'boolean') {
                        // a mob_condition carries exactly one condition: the hidden flags stay
                        // absent while another condition (hp_below/hp_above/count_alive_below/spawned) is stored
                        if (data.type !== 'mob_condition' ||
                            ['all_dead', 'any_alive', 'not_spawned', 'spawned', 'hp_below_percent', 'hp_above_percent', 'count_alive_below'].every(k => data[k] === undefined)) {
                            data[key] = field.default;
                        }
                    }
                }
            }
            if (data.type === 'mob_condition') {
                const active = EditorCore.schemas.activeMobConditions(data);
                data._condition = active.length === 1 ? active[0] : '';
            }
            const origOnSpawn = component.on_spawn && typeof component.on_spawn === 'object' && !Array.isArray(component.on_spawn) ? component.on_spawn : null;
            this.modal.context = {
                stepId, componentId, data, draft,
                hadKeep: component.keep !== undefined,
                hadOnSpawn: component.on_spawn !== undefined,
                hadOnSpawnInvulnerable: !!(origOnSpawn && Object.hasOwn(origOnSpawn, 'invulnerable')),
                originalOnSpawnBehavior: origOnSpawn && Object.hasOwn(origOnSpawn, 'behavior') ? EditorCore.utils.cloneData(origOnSpawn.behavior) : undefined,
                mobPointKeys: component.type === 'spawn_mobs' && Array.isArray(component.mobs)
                    ? component.mobs.map(m => ({
                        position: !!(m && typeof m === 'object' && Object.hasOwn(m, 'position')),
                        offset: !!(m && typeof m === 'object' && Object.hasOwn(m, 'offset'))
                    }))
                    : []
            };
            const componentInfo = this.allComponentTypes[component.type] || { name: component.type };
            this.modal.title.textContent = draft ? this.translateText(componentInfo.name) : `Editing: ${componentInfo.name}`;
            const modalIcon = this.modal.backdrop?.querySelector('#modal-icon');
            if (modalIcon) modalIcon.className = `editor-modal-icon ${componentInfo.icon || 'fa-solid fa-puzzle-piece'}`;
            const modalContent = this.modal.backdrop?.querySelector('#modal-content');
            modalContent?.classList.add('scenario-modal-wide');
            this.setupModalDynamicFieldRefresh(step);
            this.renderModalForm(this.modal.context.data, step);
            this.modal.backdrop.classList.remove('hidden');
            const draftFocus = draft && this.modal.formContainer.querySelector(draft.type === 'actor_create'
                ? '[data-field-path="bot_id"] input[type="search"]' : draft.action === 'talk' ? '[name="lines.0.text"]'
                    : draft.tag && draft.type === 'actor_action' ? 'select[name="action"]' : '[name="tag"]');
            (draftFocus || this.modal.formContainer.querySelector('input, textarea, select'))?.focus();
        },

        renderModalForm(data, step) {
            // Форма перерисовывается после каждого добавления/удаления элемента
            // списка: держим позицию прокрутки, иначе окно прыгает наверх.
            const body = this.modal.formContainer;
            // World записи для PositionPicker у компонентов без поля мира:
            // внешний контекст подхватывается карточкой позиции и картой.
            if (Number.isSafeInteger(this.embed.worldId) && this.embed.worldId >= 0) body.dataset.mapWorldId = String(this.embed.worldId);
            else delete body.dataset.mapWorldId;
            const scrollTop = body.scrollTop;
            body.innerHTML = this.buildModalForm(data, step);
            body.querySelector('[data-camera-map]')?.addEventListener('click', () =>
                this.cutscenes.openCameraMap(this.collectModalFormData(), step));
            if (data.type === 'choice') this.cutscenes?.bindChoicePreview(body);
            body.querySelector('[data-listen-scenario-sound]')?.addEventListener('click', () =>
                this.cutscenes.listen(body.querySelector('[name=id]')?.value));
            // One-click reset of a transition back to its initial (empty)
            // value — the same state deleting the target step produces.
            body.querySelectorAll('[data-nav-reset]').forEach((button) => {
                button.addEventListener('click', () => {
                    const row = button.closest('.sc-modal-nav-row');
                    const select = row?.querySelector('select');
                    if (!select) return;
                    select.value = '';
                    button.hidden = true;
                    row.classList.remove('is-invalid-link', 'is-missing-link');
                    const warning = row.querySelector('[data-nav-warning]');
                    if (warning) warning.hidden = true;
                    select.dispatchEvent(new Event('input', { bubbles: true }));
                    select.dispatchEvent(new Event('change', { bubbles: true }));
                    select.focus();
                });
            });
            this.bindVariablePanel(body, step);
            this.fillDatalist(body, 'sc-mob-tags', this.scenarioMobTags(this.getStepEventKey(step?.id)));
            this.fillDatalist(body, 'sc-actor-tags', this.scenarioActorTags(this.getStepEventKey(step?.id)));
            this.paintSpeakers(body);
            const markerPreview = body.querySelector('[data-marker-progress]');
            if (markerPreview) {
                const updatePreview = () => {
                    const health = [...body.querySelectorAll('input[name^="markers."][name$=".health"]')];
                    const hits = health.reduce((sum, input) => sum + Math.max(0, Number(input.value) || 0), 0);
                    markerPreview.textContent = `Targets: ${health.length} · Hits required: ${hits}`;
                };
                body.querySelector('form')?.addEventListener('input', updatePreview);
                updatePreview();
            }
            if (scrollTop) body.scrollTop = scrollTop;
            // PositionPicker lives inside dynamic modal forms: refresh its world setting.
            window.EditorCore?.PositionPicker?.scan?.(body);
            window.EditorCore?.Validation?.bind?.(body);
            // IMPORTANT: modal content is dynamic. Re-run Core init so db_select, validation, toggles, etc. work.
            Promise.resolve().then(() => window.EditorCore?.UIManager?.init?.(this.modal.formContainer));
        },

        setupModalDynamicFieldRefresh(step) {
            this.modal.dynamicRefreshAbort?.abort?.();
            this.modal.dynamicRefreshAbort = new AbortController();
            const signal = this.modal.dynamicRefreshAbort.signal;
            
            // Список полей, изменение которых должно приводить к полной перерисовке формы (для работы showWhen)
            const triggerFieldNames = new Set(['condition_type', 'quest_state', 'condition', 'action', 'mode', '_condition', 'despawn', 'shape', 'direction']);
            
            const refresh = (event) => {
                if (!this.modal.context) return;
                const target = event.target;
                
                const actorForm = String(this.modal.context.data?.type || '').startsWith('actor_');
                // speaker lists are updated in place: a full redraw would steal the click that left the tag
                if (actorForm && target?.name === 'tag') return this.updateSpeakerOptions(step);
                if (actorForm && /^(lines|dialog)\.\d+\.tag$/.test(target?.name || '')) return this.paintSpeakers(this.modal.formContainer);

                // Если поле есть в списке триггеров, перерисовываем всю форму
                // (у актёров форма зависит ещё от цели и поведения; `behavior` мобов — теги, их не трогаем)
                const actorTrigger = actorForm && (['target', 'behavior', 'fight', 'follow_camera'].includes(target?.name) ||
                    /^dialog\.\d+\.speaker$/.test(target?.name || ''));
                if (!target?.name || (!triggerFieldNames.has(target.name) && !actorTrigger)) return;

                const currentData = this.collectModalFormData();
                if (currentData.type === 'mob_attack') EditorCore.schemas.normalizeComponent(currentData);
                // fields an actor form reveals now (a talk interval, a follower's distance) start at their defaults
                if (currentData.type === 'world_objective' || String(currentData.type || '').startsWith('actor_')) EditorCore.schemas.applyDefaults(currentData, this.allComponentTypes[currentData.type]?.fields || {});
                // «Talk in chat» starts with the actor and somebody of the run to answer
                if (actorForm && target.name === 'action' && currentData.action === 'talk' && !currentData.lines?.length)
                    this.seedTalk(currentData, step?.id);
                this.modal.context.data = currentData;
                this.renderModalForm(currentData, step);
                const input = [...this.modal.formContainer.querySelectorAll('[name]')].find(input => input.name === target.name);
                input?.focus({ preventScroll: true });
            };

            // Use delegated listeners on the stable modal container. The form body is rebuilt
            // after every condition change, so direct listeners on the old <select> become stale.
            this.modal.formContainer.addEventListener('input', event => {
                if (event.target.dataset.scenarioExpr)
                    EditorCore.FieldRenderer.updateExpressionError(event.target);
            }, { signal });
            this.modal.formContainer.addEventListener('change', refresh, { signal });
            this.modal.formContainer.addEventListener('keydown', event => this.handleTalkLineKey(event), { signal });
            this.modal.formContainer.addEventListener('paste', event => this.handleTalkPaste(event), { signal });
        },

        // Chat lines are typed like a chat: Enter — the next one, Alt+↑/↓ — move the line.
        handleTalkLineKey(event) {
            if (!this.modal.context || event.defaultPrevented || event.isComposing || event.ctrlKey || event.metaKey || event.shiftKey) return;
            const match = /^lines\.(\d+)\.text$/.exec(event.target?.name || '');
            if (!match) return;
            const index = Number(match[1]);
            const form = this.modal.formContainer;
            if (event.key === 'Enter' && !event.altKey) {
                event.preventDefault();
                const next = form.querySelector(`[name="lines.${index + 1}.text"]`);
                if (next) return this.focusLine(index + 1);
                if (!event.target.value.trim()) return;
                this.changeLines('lines', (lines, data) => {
                    lines.push(EditorCore.ScenarioActorsPanel.nextLine(data, 'lines', index, this.actorsNear(this.modal.context.stepId)));
                });
                this.focusLine(index + 1);
            } else if (event.altKey && (event.key === 'ArrowUp' || event.key === 'ArrowDown')) {
                event.preventDefault();
                const to = index + (event.key === 'ArrowUp' ? -1 : 1);
                if (!form.querySelector(`[name="lines.${to}.text"]`)) return;
                this.changeLines('lines', lines => { [lines[index], lines[to]] = [lines[to], lines[index]]; });
                this.focusLine(to);
            }
        },

        // A script of several rows pasted into a line becomes several lines.
        handleTalkPaste(event) {
            const match = /^lines\.(\d+)\.text$/.exec(event.target?.name || '');
            if (!this.modal.context || !match) return;
            const rows = String(event.clipboardData?.getData('text/plain') || '').split(/\r\n?|\n/)
                .map(row => row.trim()).filter(Boolean);
            if (rows.length < 2) return;
            event.preventDefault();
            let last = Number(match[1]);
            this.changeLines('lines', (lines, data) => {
                last = EditorCore.ScenarioActorsPanel.pasteLines(data, last, rows, this.actorsNear(this.modal.context.stepId));
            });
            this.focusLine(last);
        },

        changeLines(listPath, change) {
            const data = this.collectModalFormData();
            const lines = data[listPath] || (data[listPath] = []);
            change(lines, data);
            this.modal.context.data = data;
            this.modal.context.touched = true;
            this.renderModalForm(data, this.findStep(this.modal.context.stepId));
        },

        focusLine(index, listPath = 'lines') {
            const focus = () => {
                const input = this.modal.formContainer.querySelector(`[name="${listPath}.${index}.text"]`);
                if (!input) return;
                input.focus();
                input.setSelectionRange?.(input.value.length, input.value.length);
                input.scrollIntoView?.({ block: 'nearest' });
            };
            focus();
            // the field enhancers run right after a render and may move the input in the DOM
            (window.requestAnimationFrame || setTimeout)(focus);
        },

        // A changed actor tag renames «this actor» in the speaker lists of the open form.
        updateSpeakerOptions(step) {
            const form = this.modal.formContainer;
            const own = form.querySelector('[name="tag"]')?.value || '';
            const renderOptions = { actorTags: this.actorRoster(step?.id) };
            for (const select of form.querySelectorAll('select[name^="lines."][name$=".tag"], select[name^="dialog."][name$=".tag"]')) {
                const value = select.value;
                select.innerHTML = EditorCore.schemas.actorSpeakerOptions({ tag: own }, { value, renderOptions })
                    .map(option => `<option value="${this.escapeHtml(option.value)}">${option.label}</option>`).join('');
                select.value = value;
            }
            this.paintSpeakers(form);
        },

        // Every speaker gets a colour of its own, so a conversation reads at a glance.
        paintSpeakers(root) {
            const order = new Map();
            root.querySelectorAll('[data-list-item^="lines."], [data-list-item^="dialog."]').forEach(row => {
                const list = row.dataset.listItem.split('.')[0];
                const speaker = row.querySelector(`[name="${row.dataset.listItem}.speaker"]`)?.value || 'actor';
                const tag = row.querySelector(`[name="${row.dataset.listItem}.tag"]`);
                const key = `${list}/${speaker === 'actor' ? tag?.selectedOptions?.[0]?.textContent || '' : speaker}`;
                if (!order.has(key)) order.set(key, order.size);
                row.dataset.speaker = String(order.get(key) % 6);
            });
        },

        /** Cancel, Esc, ✕ and a click outside: asks before throwing away edits made in the form. */
        async requestCloseModal() {
            if (!this.modal.context?.touched) { this.closeModal(); return; }
            if (this._modalCloseAsked) return;
            this._modalCloseAsked = true;
            try {
                const context = this.modal.context;
                if (!await EditorCore.Page.confirmDiscard(() => true)) return;
                // the form may have been saved or replaced while the question was open
                if (this.modal.context === context) this.closeModal();
            } finally {
                this._modalCloseAsked = false;
            }
        },

        closeModal() {
            const modalContent = this.modal.backdrop?.querySelector('#modal-content');
            modalContent?.classList.remove('scenario-modal-wide');
            this.modal.dynamicRefreshAbort?.abort?.();
            this.modal.dynamicRefreshAbort = null;
            this.modal.backdrop.classList.add('hidden');
            this.modal.context = null;
        },

        saveModalChanges() {
            if (!this.modal.context) return;
            const validation = window.EditorCore?.Validation?.validateRoot?.(this.modal.formContainer, { focus: true });
            if (validation && !validation.ok) {
                this.showToast(validation.errors[0]?.message || 'Check the highlighted fields.', 'error');
                return;
            }
            const editedData = this.collectModalFormData();
            if (editedData.type === 'mob_condition') {
                const selected = editedData._condition;
                for (const key of EditorCore.schemas.mobConditionKeys) {
                    if (key !== selected) delete editedData[key];
                    else if (!EditorCore.schemas.mobThreshold(key)) editedData[key] = true;
                }
                delete editedData._condition;
            }
            if (editedData.type === 'mob_control') {
                if (editedData.despawn || editedData.invulnerable === '') delete editedData.invulnerable;
                else if (typeof editedData.invulnerable === 'string') editedData.invulnerable = editedData.invulnerable === 'true';
                if (editedData.despawn) delete editedData.behavior;
                if (editedData.despawn || editedData.hp_percent === '' || editedData.hp_percent == null) delete editedData.hp_percent;
            }
            // only the fields the form shows for this action, target and behaviour reach the blueprint
            EditorCore.schemas.pruneActorComponent(editedData);
            EditorCore.schemas.trimActorTags(editedData);
            // the run's actors as they will be once applied: a new actor may name itself in its lines
            const actorTags = this.collectTagsByRun(undefined, ['actor_create'],
                { stepId: this.modal.context.stepId, component: editedData });
            const issue = this.componentFieldError(editedData, { id: this.modal.context.stepId }, undefined, actorTags);
            if (issue) {
                this.showComponentFieldError(issue);
                return;
            }
            const problem = this.variableError(editedData);
            if (problem) {
                this.modal.formContainer.querySelector('[data-variable-panel]')?.setAttribute('open', '');
                this.showToast(problem, 'error');
                return;
            }
            if (['defeat_mobs', 'spawn_mobs'].includes(editedData.type)) {
                const pointKeys = this.modal.context.mobPointKeys || [];
                if (Array.isArray(editedData.mobs)) {
                    editedData.mobs = editedData.mobs.map((mob, mobIndex) => {
                        const normalized = { ...mob };
                        const botId = Number(normalized.bot_id || 0);
                        normalized.bot_id = botId > 0 ? botId : 0;
                        normalized.Debuffs = Array.isArray(normalized.Debuffs) ? normalized.Debuffs : [];
                        normalized.Behavior = Array.isArray(normalized.Behavior) ? normalized.Behavior : [];
                        normalized.drops = Array.isArray(normalized.drops) ? normalized.drops.slice(0, 5) : [];
                        if (editedData.type === 'spawn_mobs') {
                            for (const key of ['position', 'offset']) {
                                const pt = normalized[key];
                                if (pt && typeof pt === 'object' && Number(pt.x || 0) === 0 && Number(pt.y || 0) === 0 && !pointKeys[mobIndex]?.[key]) {
                                    delete normalized[key];
                                }
                            }
                        }
                        return normalized;
                    });
                }
                if (editedData.type === 'spawn_mobs' && editedData.on_spawn && typeof editedData.on_spawn === 'object' && !Array.isArray(editedData.on_spawn)) {
                    const ctx = this.modal.context;
                    const onSpawn = { ...editedData.on_spawn };
                    if (onSpawn.invulnerable === false && !ctx.hadOnSpawnInvulnerable) {
                        delete onSpawn.invulnerable;
                    }
                    if (ctx.originalOnSpawnBehavior !== undefined) {
                        const toList = v => Array.isArray(v)
                            ? v.map(x => String(x).trim()).filter(Boolean)
                            : String(v ?? '').split(',').map(x => x.trim()).filter(Boolean);
                        if (typeof ctx.originalOnSpawnBehavior === 'string' && JSON.stringify(toList(ctx.originalOnSpawnBehavior)) === JSON.stringify(toList(onSpawn.behavior))) {
                            onSpawn.behavior = ctx.originalOnSpawnBehavior;
                        }
                    } else if ((Array.isArray(onSpawn.behavior) && onSpawn.behavior.length === 0) || onSpawn.behavior === '' || onSpawn.behavior == null) {
                        delete onSpawn.behavior;
                    }
                    if (Object.keys(onSpawn).length === 0 && !ctx.hadOnSpawn) delete editedData.on_spawn;
                    else editedData.on_spawn = onSpawn;
                }
            }

            const { stepId, componentId, draft } = this.modal.context;
            const step = draft && this.findStep(stepId);
            const originalComponent = draft ? step && draft : this.findComponent(stepId, componentId);
            if (!originalComponent) {
                this.closeModal();
                return;
            }
            Object.assign(originalComponent, editedData);
            if (originalComponent.type === 'spawn_mobs' && editedData.on_spawn === undefined) {
                delete originalComponent.on_spawn;
            }
            if (originalComponent.type === 'mob_condition') {
                // the edited component carries exactly one condition: drop the ones it lost
                delete originalComponent._condition;
                for (const key of EditorCore.schemas.mobConditionKeys) if (!(key in editedData)) delete originalComponent[key];
            }
            if (originalComponent.type === 'mob_control') {
                if (editedData.invulnerable === undefined) delete originalComponent.invulnerable;
                if (editedData.behavior === undefined) delete originalComponent.behavior;
                if (editedData.hp_percent === undefined) delete originalComponent.hp_percent;
            }
            if (['actor_action', 'actor_create', 'actor_remove'].includes(originalComponent.type)) {
                // Object.assign keeps the keys of the action chosen before; drop what the edit pruned
                for (const key of Object.keys(this.allComponentTypes[originalComponent.type]?.fields || {}))
                    if (editedData[key] === undefined) delete originalComponent[key];
            }
            if (['spawn_mobs', 'defeat_mobs'].includes(originalComponent.type)) {
                if (!originalComponent.tag) delete originalComponent.tag;
                if ((!originalComponent.keep || originalComponent.keep === 'step') &&
                    !this.modal.context.hadKeep) delete originalComponent.keep;
            }
            if (['defeat_mobs', 'world_objective'].includes(originalComponent.type)) {
                for (const [key, field] of Object.entries(EditorCore.schemas.componentSchemas[originalComponent.type].fields)) {
                    const rule = field.ui?.showWhen;
                    if (rule?.path === 'mode' && !(rule.in || [rule.equals]).includes(originalComponent.mode)) delete originalComponent[key];
                }
            }
            for (const key of ['execution_time_variable','route_variable','route_source','source_variable','less_step_id','equal_step_id','greater_step_id']) {
                if (originalComponent[key] === '') delete originalComponent[key];
            }
            if (!originalComponent.route_variable) delete originalComponent.route_value;

            if (originalComponent.type === 'dynamic_condition') {
                const type = originalComponent.condition_type || 'players_count';
                if (!['players_count', 'alive_players_count', 'item_count'].includes(type)) {
                    delete originalComponent.compare;
                    delete originalComponent.value;
                }
                if (type !== 'item_count') {
                    delete originalComponent.item_id;
                    delete originalComponent.item_scope;
                }
                if (type !== 'quest_state') {
                    delete originalComponent.quest_id;
                    delete originalComponent.quest_state;
                    delete originalComponent.step;
                    if (type !== 'item_count') delete originalComponent.entire_group;
                } else if (originalComponent.quest_state !== 'step_finished') {
                    delete originalComponent.step;
                }
            }

            // a preset writes the values that keep the meaning of its legacy name
            Object.assign(originalComponent, this.allComponentTypes[originalComponent.type]?.preset?.forced || {});

            if (originalComponent.type === 'door_control' && originalComponent.action === 'remove') {
                delete originalComponent.position;
            }

            if (draft) (step.components ??= []).push(draft);
            this.closeModal();
            this.renderAll();
            this.dirty.markDirty();
        },

        collectModalFormData() {
            const form = this.modal.formContainer.querySelector('form');
            const editedData = EditorCore.utils.cloneData(this.modal.context.data);
            const schemaFields = this.allComponentTypes[editedData.type]?.fields || {};
            const renderedLists = editedData.type?.startsWith('actor_')
                ? new Set(Array.from(form.querySelectorAll('[data-list-container]'), list => list.dataset.listContainer))
                : null;
            Object.entries(schemaFields).forEach(([key, field]) => {
                if (field.type === 'list' && (!renderedLists || renderedLists.has(key))) editedData[key] = [];
            });
            form.querySelectorAll('[name]').forEach((input) => {
                if (['at', 'execution_time_s'].includes(input.name) && input.value === '') {
                    delete editedData[input.name];
                    return;
                }
                const value = window.EditorCore.FieldRenderer.getInputValue(input);
                window.EditorCore.FieldRenderer.setValueAtPath(editedData, input.name, value);
            });
            // List rows are rebuilt from the form, which knows only the fields of the schema.
            // Keys the editor does not know (a newer server field, a hand-written note) stay.
            Object.entries(schemaFields).forEach(([key, field]) => {
                const before = this.modal.context.data?.[key];
                if (field.type !== 'list' || !field.itemFields || !Array.isArray(before) || renderedLists && !renderedLists.has(key)) return;
                editedData[key].forEach((item, index) => {
                    const old = before[index];
                    if (!item || typeof item !== 'object' || !old || typeof old !== 'object' || Array.isArray(old)) return;
                    for (const [name, value] of Object.entries(old)) {
                        if (!(name in field.itemFields) && item[name] === undefined) item[name] = EditorCore.utils.cloneData(value);
                    }
                });
            });
            // «Секундные» поля формы рендерятся с нулём по умолчанию: не записывать
            // этот ноль туда, где значения не было (0 — то же, что отсутствие,
            // как у timeout/execution_time при сохранении). Иначе открытие и
            // закрытие окна каждой модалки добавляет at/execution_time_s: 0
            // и ломает round-trip неизменённого сценария.
            const modalSource = this.modal.context?.data || {};
            for (const key of ['at', 'execution_time_s']) {
                if (!Object.hasOwn(modalSource, key) &&
                    (editedData[key] === 0 || editedData[key] === '' || editedData[key] === null)) {
                    delete editedData[key];
                }
            }
            if (editedData.execution_time_s !== undefined)
                delete editedData.execution_time;
            if (editedData.type === 'camera' && Array.isArray(editedData.keys))
                editedData.keys = [...editedData.keys].sort((a, b) => (a.t ?? 0) - (b.t ?? 0));
            if (editedData.type === 'camera' && editedData.mode === 'legacy' && !editedData.keys?.length) delete editedData.keys;
            if (editedData.type === 'choice') {
                if (!editedData.mode) delete editedData.mode;
                else delete editedData.entire_group;
                if (editedData.mode !== 'vote') delete editedData.tie_break;
            }
            if (editedData.type === 'message' && !editedData.actor_tag) delete editedData.actor_tag;
            if (editedData.type === 'sound' && editedData.mode !== 'global')
                delete editedData.position;
            return editedData;
        },

        handleModalListAction(button) {
            if (!this.modal.context) return;
            const step = this.findStep(this.modal.context.stepId);
            const listPath = button.dataset.listPath;
            if (!listPath) return;
            const currentData = this.collectModalFormData();
            const listValue = window.EditorCore.FieldRenderer.getValueAtPath(currentData, listPath) || [];
            if (currentData.type === 'choice' && listPath === 'options' &&
                ((button.dataset.listAction === 'add' && listValue.length >= 4) ||
                 (button.dataset.listAction === 'remove' && listValue.length <= 2))) {
                this.showToast('Between 2 and 4 options are allowed.', 'warning');
                return;
            }
            if (currentData.type === 'camera' && listPath === 'keys' &&
                ((button.dataset.listAction === 'add' && listValue.length >= 128) ||
                 (button.dataset.listAction === 'remove' && listValue.length <= 1))) return;
            if (button.dataset.listAction === 'add') {
                const defaultItemRaw = button.dataset.listDefault ? decodeURIComponent(button.dataset.listDefault) : null;
                const defaultItem = defaultItemRaw ? JSON.parse(defaultItemRaw) : {};
                if (listPath.endsWith('.drops') && listValue.length >= 5) {
                    this.showToast('Up to 5 drop slots', 'warning');
                    return;
                }
                const line = String(currentData.type || '').startsWith('actor_') && ['lines', 'dialog'].includes(listPath);
                listValue.push(line && listValue.length ? EditorCore.ScenarioActorsPanel.nextLine(
                    currentData, listPath, listValue.length - 1, this.actorsNear(step?.id)) : defaultItem);
                if (currentData.type === 'camera' && listPath === 'keys' && listValue.length > 1) {
                    listValue.at(-1).t = listValue.at(-2).t + 1;
                    listValue.at(-1).pos = { ...listValue.at(-2).pos };
                }
                if (currentData.type === 'spawn_mobs' && listPath === 'mobs' && Array.isArray(this.modal.context.mobPointKeys)) {
                    this.modal.context.mobPointKeys.push({ position: false, offset: false });
                }
            } else if (button.dataset.listAction === 'remove') {
                const index = parseInt(button.dataset.listIndex);
                if (!Number.isNaN(index)) {
                    listValue.splice(index, 1);
                    if (currentData.type === 'spawn_mobs' && listPath === 'mobs' && Array.isArray(this.modal.context.mobPointKeys)) {
                        this.modal.context.mobPointKeys.splice(index, 1);
                    }
                }
            }
            window.EditorCore.FieldRenderer.setValueAtPath(currentData, listPath, listValue);
            this.modal.context.data = currentData;
            this.renderModalForm(currentData, step);
            if (button.dataset.listAction === 'add' && String(currentData.type || '').startsWith('actor_')) this.focusLine(listValue.length - 1, listPath);
        },

        /* Широкое поле: раскрывается на всю строку формы. */
        isWideModalField(field) {
            const type = String(field?.type || '').toLowerCase();
            const uiType = String(field?.ui?.type || '').toLowerCase();
            const format = String(field?.ui?.format || '').toLowerCase();
            // Внешняя ячейка должна учитывать ширину поля: span-all внутри
            // FieldRenderer не может растянуть родительскую .sc-modal-field.
            if (field?.ui?.spanAll === true) return true;
            if (type === 'vec2') return field?.ui?.spanAll !== false;
            // Списки, многострочный текст и теги занимают всю строку.
            if (type === 'list' || type === 'object' || type === 'textarea' || format === 'textarea') return true;
            return ['tags', 'multiselect', 'db_multiselect'].includes(uiType);
        },

        /* Ширина ячейки поля: числа и галочки узкие, выбор и текст средние,
           списки и теги — на всю строку. Раньше это решалось двумя
           фиксированными колонками, и короткое число растягивалось
           на пол-экрана. */
        modalFieldSize(field) {
            const type = String(field?.type || '').toLowerCase();
            const uiType = String(field?.ui?.type || '').toLowerCase();
            if (this.isWideModalField(field)) return 'wide';
            if (['number', 'boolean', 'toggle', 'date', 'time'].includes(type)) return 'narrow';
            if (['select', 'multiselect'].includes(uiType)) return 'mid';
            return 'mid';
        },

        buildModalForm(data, step) {
            const renderOptions = window.EditorCore.defaults.getFieldRenderOptions();
            renderOptions.listAddLabel = 'Add an item';
            if (String(data.type || '').startsWith('actor_')) renderOptions.actorTags = this.actorRoster(step?.id);

            // Переходы к шагам — всегда одна строка на поле: подпись слева,
            // список шагов справа. Сверху формы, до остальных настроек.
            const navRows = [];
            // A component can only jump to steps of its OWN event (the server
            // runs every event as a separate scenario). The dropdown therefore
            // lists that event's steps, labelled with the event name.
            const eventScope = step ? this.getStepEventKey(step.id) : null;
            const allStepIds = new Set((this.scenarioData?.steps || []).map((s) => s?.id).filter(Boolean));
            const pushNavRow = (name, label, value, excludeStepId, { hint = false } = {}) => {
                const stepSelect = document.createElement('select');
                stepSelect.name = name;
                stepSelect.className = renderOptions.classes.input;
                this.populateStepDropdown(stepSelect, value, excludeStepId, eventScope);
                // A stored target that is gone (or in another event) gets a
                // red row, an explanation and a one-click reset instead of
                // a cryptic "⚠ missing" entry in the dropdown.
                const target = String(value || '').trim();
                const linkState = !target || target === '::end' ? ''
                    : !allStepIds.has(target) ? 'missing'
                    : (eventScope !== null && this.getStepEventKey(target) !== eventScope ? 'foreign' : '');
                const warningText = linkState === 'missing'
                    ? this.translateText('Step no longer exists. Reset it to the default transition.')
                    : linkState === 'foreign'
                        ? this.translateText('Step is in another event. Reset it to the default transition.')
                        : '';
                const rowClass = `sc-modal-nav-row${linkState ? ' is-invalid-link' : ''}${linkState === 'missing' ? ' is-missing-link' : ''}`;
                navRows.push(
                    `<div class="${rowClass}" data-field-path="${this.escapeHtml(name)}">` +
                    `<label class="sc-modal-nav-label" for="sc-nav-${this.escapeHtml(name)}">${this.escapeHtml(EditorCore.I18n?.t?.(label) || label)}:</label>` +
                    `<div class="sc-nav-control">` +
                    `${stepSelect.outerHTML.replace('<select ', `<select id="sc-nav-${this.escapeHtml(name)}" `)}` +
                    `<button type="button" class="sc-nav-reset" data-nav-reset="${this.escapeHtml(name)}" title="${this.escapeHtml(this.translateText('Reset to the default transition'))}" aria-label="${this.escapeHtml(this.translateText('Reset to the default transition'))}" ${target ? '' : 'hidden'}><i class="fa-solid fa-rotate-left" aria-hidden="true"></i><span>${this.escapeHtml(EditorCore.I18n?.t?.('Reset') || 'Reset')}</span></button>` +
                    `</div>` +
                    (hint ? `<small class="sc-nav-hint" data-nav-default-hint>${this.escapeHtml(this.translateText('Empty = the default transition'))}</small>` : '') +
                    `<small class="sc-nav-warning" data-nav-warning ${linkState ? '' : 'hidden'}>${warningText ? '⚠ ' + this.escapeHtml(warningText) : ''}</small>` +
                    `</div>`
                );
            };
            pushNavRow('next_step_id', 'Go to step (if needed)', data.next_step_id);

            // `execution_time` and `next_step_id` are fields of every server component;
            // the run time is rendered from the schema, the jump from the nav rows.
            const componentSchema = this.componentTypes[data.type] || this.allComponentTypes[data.type] || {};
            const componentFields = componentSchema.fields || {};
            const componentLinkFields = data.type !== 'branch_variable' && Array.isArray(componentSchema.linkTargets) ? componentSchema.linkTargets : [];
            const filteredFields = Object.fromEntries(Object.entries(componentFields).filter(([key]) => key !== 'next_step_id' && key !== 'delay' && !['route_variable','route_value'].includes(key) && !componentLinkFields.includes(key)));

            // Ветки (TRUE/FALSE и подобные) — такие же строки переходов.
            const branchStart = navRows.length;
            componentLinkFields.forEach((field, index) => {
                const label = componentSchema.outcomes?.[index] || componentFields[field]?.label || this.formatLinkFieldLabel(field);
                pushNavRow(field, label, data[field], null, { hint: !!componentSchema.outcomes });
            });
            const outcomes = componentSchema.outcomes
                ? `<section class="sc-outcomes" data-outcomes="${componentSchema.timedObjective ? 'timed' : 'condition'}">
                    <strong class="sc-outcomes-title"><i class="fa-solid fa-code-branch" aria-hidden="true"></i>${this.escapeHtml(EditorCore.I18n?.t?.('Outcomes') || 'Outcomes')}</strong>
                    <div class="sc-paths">${navRows.splice(branchStart).join('')}</div>
                    <p aria-live="polite"></p></section>` : '';

            const group = this.scenarioModes[this.currentMode]?.form === 'group';
            const visibleFields = Object.fromEntries(Object.entries(filteredFields).filter(([path]) =>
                group || !['entire_group', 'item_scope'].includes(path)));
            if (visibleFields.entire_group) {
                const field = visibleFields.entire_group;
                visibleFields.entire_group = {
                    ...field, type: 'text', label: 'Participants', ui: { ...field.ui, type: 'select', valueType: 'boolean',
                        options: [{ value: false, label: 'Any' }, { value: true, label: 'All participants' }] }
                };
            }
            if (data.type === 'choice' && data.mode === 'vote' && visibleFields.timeout)
                visibleFields.timeout = { ...visibleFields.timeout, expr: false, label: 'Voting duration, s',
                    ui: { ...visibleFields.timeout.ui, min: 5, step: 1 } };
            if (!data.execution_time) delete visibleFields.execution_time;
            const fields = window.EditorCore.FieldRenderer.renderFields({
                fields: visibleFields, data, options: renderOptions,
                wrapField: (html, field) => `<div class="sc-modal-field sc-modal-field--${this.modalFieldSize(field)}">${html}</div>`
            });

            const variablePanel = () => {
                const terminal = ['scenario_complete', 'dungeon_complete'].includes(data.type);
                if (terminal) return '';
                const input = (key, label, numeric = false) => `<label>${label}
                    <input name="${key}" class="${renderOptions.classes.input}" ${numeric ? 'type="number" step="1" min="-2147483648" max="2147483647"' : 'maxlength="48" autocomplete="off" placeholder="score"'}
                        value="${this.escapeHtml(String(data[key] ?? (numeric ? 0 : '')))}"></label>`;
                const rows = navRows.length;
                for (const key of ['less_step_id', 'equal_step_id', 'greater_step_id'])
                    pushNavRow(key, this.formatLinkFieldLabel(key), data[key]);
                const open = data.type === 'branch_variable' || data.route_variable || data.execution_time_variable || data.less_step_id || data.greater_step_id || data.equal_step_id;
                return `<details data-variable-panel class="sc-routes" ${open ? 'open' : ''}>
                    <summary>Variables and branching</summary>
                    <datalist id="sc-variables"></datalist>
                    <p>Each event run has its own counters. The group shares them. Numeric values start at zero.</p>
                    <div class="sc-operands">
                        ${input('route_variable','Compare counter')}
                        ${input('route_value','With number',true)}
                        ${input('route_source','Or with variable')}
                    </div>
                    <p>${data.type === 'branch_variable'
                        ? 'Compare on entry. A linked result exits the step immediately. An empty path uses the normal transition.'
                        : 'Compare at step exit. Empty branches keep the usual transition. The first matching component in list order wins.'}</p>
                    ${navRows.splice(rows).join('')}
                    <div class="sc-trial">
                        <strong>Try values</strong>
                        <label><span></span><input class="editor-input" data-sample type="number" value="0"></label>
                        <label hidden><span></span><input class="editor-input" data-right type="number" value="0"></label>
                        <output aria-live="polite"></output>
                    </div>
                    ${input('execution_time_variable','Use a variable for minimum ticks instead of a number')}
                </details>`;
            };
            const panel = variablePanel();
            const help = data.type === 'message' ? '<p class="editor-muted-text">Insert a counter into the message using the buttons below.</p><div class="flex flex-wrap gap-2" data-variable-tokens></div>'
                : data.type === 'set_variable' ? '<p class="editor-muted-text">Runs once per visit. Enter a number or choose another variable. To build a loop, set the branches below.</p>' : '';
            const navHtml = navRows.length ? `<div class="sc-modal-nav">${navRows.join('')}</div>` : '';
            const markerPreview = data.type === 'shootmarkers' ? '<p data-marker-progress aria-live="polite"></p>' : '';
            return `<form class="sc-modal-form" onsubmit="return false;">${outcomes}${navHtml}${markerPreview}${help}${data.type === 'choice' ? '<details data-choice-preview><summary>Choice preview</summary><p data-choice-status></p><label>Test participant <select data-choice-voter class="form-input"><option>1</option><option>2</option><option>3</option><option>4</option></select></label><div data-choice-votes></div><output></output> <button type="button" class="editor-btn editor-btn-secondary" data-choice-reset>Reset answers</button></details>' : ''}${data.type === 'camera' ? '<button type="button" class="editor-btn editor-btn-secondary" data-camera-map>Open track on map</button>' : ''}${data.type === 'sound' ? '<button type="button" data-listen-scenario-sound class="editor-btn editor-btn-secondary">Preview</button>' : ''}<div class="sc-modal-fields">${fields}</div><datalist id="sc-mob-tags"></datalist><datalist id="sc-actor-tags"></datalist>${panel}</form>`;
        }
    });
})();

/* ============================================================
   Scenario editor: view-state group operations (create/delete/
   rename/collapse/reorder), the drag-and-drop sortables and the
   add-component menu.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        //==================================================
        // VIEW STATE MANAGEMENT (Groups, Collapse State)
        //==================================================
        getCurrentViewState() {
            const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
            ed.groups = Array.isArray(ed.groups) ? ed.groups : [];
            ed.ungrouped_steps = Array.isArray(ed.ungrouped_steps) ? ed.ungrouped_steps : [];

            const groups = ed.groups
                .map((group) => this.normalizeGroup(group))
                .filter(Boolean);
            ed.groups = groups;
            const stepsInGroups = new Set();
            groups.forEach(g => (g.steps || []).forEach(stepId => stepsInGroups.add(stepId)));

            const allStepIds = (this.scenarioData.steps || []).map(s => s?.id).filter(Boolean);
            const allIdSet = new Set(allStepIds);

            // Prefer stored order for ungrouped steps, but keep it clean.
            const ungroupedSet = new Set();
            const ungroupedSteps = [];

            (ed.ungrouped_steps || []).forEach(id => {
                if (allIdSet.has(id) && !stepsInGroups.has(id) && !ungroupedSet.has(id)) {
                    ungroupedSet.add(id);
                    ungroupedSteps.push(id);
                }
            });

            // Append any missing ungrouped steps in natural (scenarioData.steps) order.
            allStepIds.forEach(id => {
                if (!stepsInGroups.has(id) && !ungroupedSet.has(id)) {
                    ungroupedSet.add(id);
                    ungroupedSteps.push(id);
                }
            });

            // Persist the cleaned order so dragging inside "Шаги без группы" stays stable.
            ed.ungrouped_steps = ungroupedSteps.slice();

            return { groups, ungroupedSteps };
        },

        addNewGroup(options = {}) {
            const { groups, ungroupedSteps } = this.getCurrentViewState();
            const chosen = this.blueprint?.collectMoveSet?.().stepIds;
            const steps = options.selected && chosen ? ungroupedSteps.filter(id => chosen.has(id)) : [];
            if (options.selected && !steps.length) return;
            const newGroup = {
                id: `group_${this.generateUUID()}`,
                name: `New group ${groups.length + 1}`,
                steps,
                collapsed: false,
            };
            groups.push(newGroup);

            // Optional graph placement: seed an empty group frame at (x, y).
            if (Number.isFinite(options.x) && Number.isFinite(options.y)) {
                const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
                if (!ed.blueprint) ed.blueprint = {};
                if (!ed.blueprint.groupRects) ed.blueprint.groupRects = {};
                ed.blueprint.groupRects[newGroup.id] = {
                    x: Math.round(options.x), y: Math.round(options.y),
                    w: Number.isFinite(options.w) ? options.w : 300,
                    h: Number.isFinite(options.h) ? options.h : 200
                };
            }

            this.renderAll();
            this.dirty.markDirty();
            return newGroup.id;
        },

        openDeleteGroupModal(groupId) {
            this.deleteGroupModal.contextGroupId = groupId;
            // Explain, before the choice, that deleting the steps resets
            // inbound links from the steps that stay behind.
            const warning = this.deleteGroupModal.backdrop?.querySelector?.('[data-delete-group-warning]');
            if (warning) {
                const groups = this.scenarioData?.editor_data?.groups || [];
                const group = groups.find(g => g.id === groupId);
                const existingIds = new Set((this.scenarioData?.steps || []).map((step) => step?.id).filter(Boolean));
                const stepsToDelete = new Set((group?.steps || []).filter((id) => existingIds.has(id)));
                const inbound = stepsToDelete.size
                    ? this.findLinksToStepIds(stepsToDelete, { excludeStepIds: stepsToDelete })
                    : [];
                warning.textContent = inbound.length
                    ? this.translateText(
                        'Deleting the steps will also reset {0} link(s) from other steps to the default transition (Continue chain / Keep waiting).',
                        [inbound.length])
                    : '';
                if (inbound.some(link => link.owner && !link.stepTarget))
                    warning.textContent += ' ' + this.translateText('Choice and rank targets must be selected again before saving.');
                warning.hidden = !inbound.length;
            }
            this.deleteGroupModal.backdrop.classList.remove('hidden');
        },

        closeDeleteGroupModal() {
            this.deleteGroupModal.contextGroupId = null;
            this.deleteGroupModal.backdrop.classList.add('hidden');
        },

        handleDeleteGroup(deleteSteps) {
            const groupId = this.deleteGroupModal.contextGroupId;
            if (!groupId) return;

            const groups = this.scenarioData.editor_data.groups;
            const groupIndex = groups.findIndex(g => g.id === groupId);
            if (groupIndex > -1) {
                let resetLinks = [];
                if (deleteSteps) {
                    const stepsToDelete = new Set(groups[groupIndex].steps);
                    this.scenarioData.steps = this.scenarioData.steps.filter(s => !stepsToDelete.has(s.id));
                    groups.splice(groupIndex, 1);
                    // Links from surviving steps to the deleted ones fall
                    // back to the default transition instead of dangling.
                    resetLinks = this.resetLinksToStepIds(stepsToDelete, { keepTriggerGotos: true });
                } else {
                    groups.splice(groupIndex, 1);
                }
                this.renderAll();
                this.dirty.markDirty();
                if (resetLinks.length) {
                    const reset = resetLinks.filter(link => !link.kept).length;
                    const gotos = resetLinks.filter(link => link.kept).length;
                    const messages = [];
                    if (reset) messages.push(this.translateText('Group and steps deleted. {0} link(s) reset to the default transition.', [reset]));
                    if (gotos) messages.push(this.translateText('{0} trigger jump(s) point at deleted steps — repoint them before saving.', [gotos]));
                    this.showToast(messages.join(' '), 'warning');
                }
            }
            this.closeDeleteGroupModal();
        },

        duplicateGroup(groupId) {
            const groups = this.scenarioData.editor_data.groups;
            const sourceGroupIndex = groups.findIndex(g => g.id === groupId);
            if (sourceGroupIndex === -1) return;

            const sourceGroup = groups[sourceGroupIndex];
            if (sourceGroup.steps.some(id => (this.findStep(id)?.components || []).some(c => !this.componentAllowedInMode(c?.type)))) {
                this.showToast('This group contains components unavailable in the current scenario type.', 'error');
                return;
            }
            const newGroup = EditorCore.utils.cloneData(sourceGroup);
            
            newGroup.id = `group_${this.generateUUID()}`;
            newGroup.name = `${sourceGroup.name} (copy)`;
            newGroup.steps = [];

            const idMap = new Map();

            sourceGroup.steps.forEach(stepId => {
                const sourceStep = this.findStep(stepId);
                if (sourceStep) {
                    const newStep = EditorCore.utils.cloneData(sourceStep);
                    newStep.id = this.generateUniqueId(sourceStep.id);
                    idMap.set(sourceStep.id, newStep.id);
                    
                    (newStep.components || []).forEach(c => c.component_id = this.generateUUID());
                    
                    this.scenarioData.steps.push(newStep);
                    newGroup.steps.push(newStep.id);
                }
            });

            newGroup.steps.forEach(newStepId => {
                const newStep = this.scenarioData.steps.find(step => step.id === newStepId);
                this.remapStepLinks(newStep, idMap);
            });

            groups.splice(sourceGroupIndex + 1, 0, newGroup);
            this.renderAll();
            this.dirty.markDirty();
        },

        toggleGroupCollapse(groupId) {
            const groups = this.scenarioData.editor_data.groups;
            const group = groups.find(g => g.id === groupId);
            if (group) {
                group.collapsed = !group.collapsed;
                this.renderNavigator();
                this.initAllSortables(); 
                requestAnimationFrame(() => this.drawConnections());
            }
        },

        renameGroup(groupId, newName) {
            const groups = this.scenarioData.editor_data.groups;
            const group = groups.find(g => g.id === groupId);
            if (group && group.name !== newName) {
                group.name = newName;
                this.renderAll();
            }
        },

        setGroupEventKey(groupId, eventKey) {
            const groups = this.scenarioData.editor_data.groups;
            const group = groups.find(g => g.id === groupId);
            if (!group) {
                return;
            }

            if (this.isKnownScenarioEvent(eventKey)) {
                group.event_key = eventKey;
            } else {
                delete group.event_key;
            }

            this._stepEventKeyCache = null;
            this.reportCrossEventLinks();
            this.renderAll();
            this.dirty.markDirty();
        },

        addStepToViewState(stepId, afterStepId) {
            const { groups, ungrouped_steps: ungrouped } = this.scenarioData.editor_data;
            const order = groups.find(group => group.steps.includes(afterStepId))?.steps || ungrouped;
            const index = order.indexOf(afterStepId);
            order.splice(index < 0 ? order.length : index + 1, 0, stepId);
        },

        removeStepFromViewState(stepId) {
            const groups = this.scenarioData.editor_data.groups;
            groups.forEach(g => {
                const index = g.steps.indexOf(stepId);
                if (index > -1) {
                    g.steps.splice(index, 1);
                }
            });
        },

        updateStepIdInViewState(oldId, newId) {
            // the node keeps its place on the graph and its wire knots
            const layout = this.scenarioData.editor_data?.blueprint;
            if (layout?.positions?.[oldId]) {
                layout.positions[newId] = layout.positions[oldId];
                delete layout.positions[oldId];
            }
            if (layout?.reroutes) {
                for (const key of Object.keys(layout.reroutes)) {
                    if (!key.startsWith(`${oldId}:`)) continue;
                    layout.reroutes[`${newId}${key.slice(oldId.length)}`] = layout.reroutes[key];
                    delete layout.reroutes[key];
                }
            }
            const rename = ids => {
                const index = ids.indexOf(oldId);
                if (index >= 0) ids[index] = newId;
            };
            rename(this.scenarioData.editor_data.ungrouped_steps || []);
            for (const order of Object.values(this.scenarioData.authoredOrder || {})) {
                rename(order.ids);
                rename(order.displayed);
            }
            const groups = this.scenarioData.editor_data.groups;
            groups.forEach(group => rename(group.steps));
        },

        initAllSortables() {
            this.sortableInstances.forEach(s => s.destroy());
            this.sortableInstances = [];
            // Drag & drop is progressive enhancement: without Sortable (offline
            // network, blocked CDN) the editor must still open and save.
            if (typeof window.Sortable !== 'function') return;

            const sortableConfig = (groupName, onEndCallback, handleClass, extra = {}) => ({
                group: groupName,
                animation: 150,
                ghostClass: 'sortable-ghost',
                handle: handleClass,
                ...extra,
                onEnd: onEndCallback
            });
            
            const createOnEndHandler = (callback) => (e) => {
                callback(e);
                this.dirty.markDirty();
                requestAnimationFrame(() => this.renderAll());
            };
            
            // Sort Groups in Navigator
            // NOTE: navigator also renders an implicit "ungrouped" section which should not be draggable.
            const onEndGroupSort = createOnEndHandler(() => {
                const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
                ed.groups = Array.isArray(ed.groups) ? ed.groups : [];
                const domIds = Array.from(this.navigatorTree.querySelectorAll('.nav-group-wrapper'))
                    .map(el => el?.dataset?.groupId)
                    .filter(id => id && id !== 'ungrouped');
                const byId = new Map(ed.groups.map(g => [g.id, g]));
                ed.groups = domIds.map(id => byId.get(id)).filter(Boolean);
            });
            this.sortableInstances.push(new Sortable(
                this.navigatorTree,
                sortableConfig('groups', onEndGroupSort, '.nav-group-header', {
                    draggable: '.nav-group-wrapper:not([data-group-id="ungrouped"])'
                })
            ));

            // Sort steps in editor (between groups)
            document.querySelectorAll('.step-group').forEach(listEl => {
                const onEnd = createOnEndHandler(e => {
                    const stepId = e.item?.dataset?.stepId;
                    if (!stepId) return;

                    const toGroupId = e.to?.dataset?.groupId;
                    const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
                    const viewStateGroups = Array.isArray(ed.groups) ? ed.groups : (ed.groups = []);
                    ed.ungrouped_steps = Array.isArray(ed.ungrouped_steps) ? ed.ungrouped_steps : [];

                    // Remove step from any group
                    viewStateGroups.forEach(group => {
                        const idx = (group.steps || []).indexOf(stepId);
                        if (idx > -1) group.steps.splice(idx, 1);
                    });

                    // Also remove from stored ungrouped order before re-inserting
                    const uIdx = ed.ungrouped_steps.indexOf(stepId);
                    if (uIdx > -1) ed.ungrouped_steps.splice(uIdx, 1);

                    if (toGroupId && toGroupId !== 'ungrouped') {
                        const targetGroup = viewStateGroups.find(g => g.id === toGroupId);
                        if (targetGroup) {
                            const newDomOrder = Array.from(e.to.children).map(el => el?.dataset?.stepId).filter(Boolean);
                            targetGroup.steps = newDomOrder;
                        }
                    } else {
                        // Reorder ungrouped steps exactly as DOM shows
                        const newDomOrder = Array.from(e.to.children).map(el => el?.dataset?.stepId).filter(Boolean);
                        ed.ungrouped_steps = newDomOrder;
                    }
                });
                this.sortableInstances.push(new Sortable(listEl, sortableConfig('steps', onEnd, '.handle', { draggable: '.step-card' })));
            });

            // Sort components within steps (in editor)
            document.querySelectorAll('.components-container').forEach(containerEl => {
                const onEnd = createOnEndHandler(e => {
                    const fromStepId = e.from?.closest('.step-card')?.dataset?.stepId;
                    const toStepId = e.to?.closest('.step-card')?.dataset?.stepId;
                    const componentId = e.item?.dataset?.componentId;
                    if (!fromStepId || !toStepId || !componentId) return;

                    const fromStep = this.findStep(fromStepId);
                    const toStep = this.findStep(toStepId);
                    if (!fromStep || !toStep) return;

                    fromStep.components = Array.isArray(fromStep.components) ? fromStep.components.filter(Boolean) : [];
                    toStep.components = Array.isArray(toStep.components) ? toStep.components.filter(Boolean) : [];

                    const oldIndex = fromStep.components.findIndex(c => c?.component_id === componentId);
                    if (oldIndex < 0) return;

                    const [moved] = fromStep.components.splice(oldIndex, 1);
                    if (!moved) return;

                    const newDomOrder = Array.from(e.to.querySelectorAll('.component-item')).map(el => el?.dataset?.componentId).filter(Boolean);
                    const newIndex = Math.max(0, newDomOrder.indexOf(componentId));
                    toStep.components.splice(newIndex, 0, moved);

                    // Final safety: never keep holes
                    fromStep.components = fromStep.components.filter(Boolean);
                    toStep.components = toStep.components.filter(Boolean);
                });
                this.sortableInstances.push(new Sortable(containerEl, sortableConfig('components', onEnd, '.component-item', {
                    draggable: '.component-item',
                    filter: 'h4, .comp-separator',
                    preventOnFilter: false
                })));
            });
            
            // Sort steps in navigator
            document.querySelectorAll('.nav-step-list').forEach(listEl => {
                const onEnd = createOnEndHandler(e => {
                    const stepId = e.item?.dataset?.stepId;
                    if (!stepId) return;

                    const toGroupId = e.to?.closest('.nav-group-wrapper')?.dataset?.groupId;
                    const ed = this.scenarioData.editor_data || (this.scenarioData.editor_data = {});
                    const viewStateGroups = Array.isArray(ed.groups) ? ed.groups : (ed.groups = []);
                    ed.ungrouped_steps = Array.isArray(ed.ungrouped_steps) ? ed.ungrouped_steps : [];

                    viewStateGroups.forEach(group => {
                        const idx = (group.steps || []).indexOf(stepId);
                        if (idx > -1) group.steps.splice(idx, 1);
                    });

                    const uIdx = ed.ungrouped_steps.indexOf(stepId);
                    if (uIdx > -1) ed.ungrouped_steps.splice(uIdx, 1);

                    if (toGroupId && toGroupId !== 'ungrouped') {
                        const targetGroup = viewStateGroups.find(g => g.id === toGroupId);
                        if (targetGroup) {
                            const newDomOrder = Array.from(e.to.children).map(li => li?.dataset?.stepId).filter(Boolean);
                            targetGroup.steps = newDomOrder;
                        }
                    } else {
                        const newDomOrder = Array.from(e.to.children).map(li => li?.dataset?.stepId).filter(Boolean);
                        ed.ungrouped_steps = newDomOrder;
                    }
                });
                this.sortableInstances.push(new Sortable(listEl, sortableConfig('nav-steps', onEnd, '.nav-handle', { draggable: 'li' })));
            });

            // Sort components in navigator
            document.querySelectorAll('.nav-component-list').forEach(l => {
                const onEnd = createOnEndHandler(e => {
                    const fromStepId = e.from?.dataset?.parentStepId;
                    const toStepId = e.to?.dataset?.parentStepId;
                    const fromStep = this.findStep(fromStepId);
                    const toStep = this.findStep(toStepId);
                    if (!fromStep || !toStep) return;

                    const componentId = e.item?.dataset?.componentId;
                    if (!componentId) return;

                    fromStep.components = Array.isArray(fromStep.components) ? fromStep.components.filter(Boolean) : [];
                    toStep.components = Array.isArray(toStep.components) ? toStep.components.filter(Boolean) : [];

                    const oldCompIndex = fromStep.components.findIndex(c => c?.component_id === componentId);
                    if (oldCompIndex < 0) return;

                    const [moved] = fromStep.components.splice(oldCompIndex, 1);
                    if (!moved) return;

                    const newCompArray = Array.from(e.to.children).map(li => li?.dataset?.componentId).filter(Boolean);
                    const newCompIndex = newCompArray.indexOf(componentId);
                    toStep.components.splice(newCompIndex < 0 ? toStep.components.length : newCompIndex, 0, moved);

                    fromStep.components = fromStep.components.filter(Boolean);
                    toStep.components = toStep.components.filter(Boolean);
                });
                this.sortableInstances.push(new Sortable(l, sortableConfig('components', onEnd, '.nav-handle', { draggable: 'li' })));
            });
        },

        bindAddComponentMenu() {
            const picker = this.addComponentMenu;
            const search = picker.element.querySelector('.acm-search');
            document.addEventListener('click', (event) => {
                if (!picker.element.contains(event.target) && !picker.anchor?.contains(event.target)) this.hideAddComponentMenu();
            });
            picker.element.addEventListener('click', (event) => {
                if (event.target.closest('.acm-close')) this.hideAddComponentMenu({ restoreFocus: true });
                else this.handleAddComponentAction(event);
            });
            const filterPicker = () => {
                this._renderAddComponentList(search.value);
                this.positionAddComponentMenu();
            };
            search.addEventListener('input', (event) => {
                if (!event.isComposing) filterPicker();
            });
            search.addEventListener('compositionend', filterPicker);
            search.addEventListener('keydown', (event) => {
                if (event.isComposing || (event.key !== 'Enter' && event.key !== 'ArrowDown')) return;
                const first = picker.element.querySelector('details[open] .context-menu-item');
                if (!first) return;
                event.preventDefault();
                if (event.key === 'Enter') first.click();
                else first.focus();
            });
            const placePicker = () => this.positionAddComponentMenu();
            picker.element.addEventListener('toggle', placePicker, true);
            window.addEventListener('resize', placePicker);
            window.addEventListener('scroll', placePicker, { passive: true });
            window.visualViewport?.addEventListener('resize', placePicker);
            window.visualViewport?.addEventListener('scroll', placePicker);
        },

        showAddComponentMenu(button, stepId) {
            const picker = this.addComponentMenu;
            this.hideAddComponentMenu();
            picker.anchor = button;
            picker.targetStepId = stepId;
            button.setAttribute('aria-controls', picker.element.id);
            button.setAttribute('aria-expanded', 'true');
            const search = picker.element.querySelector('.acm-search');
            search.value = '';
            this._renderAddComponentList('');
            picker.element.classList.remove('hidden');
            this.positionAddComponentMenu();
            const focusTarget = picker.element.classList.contains('acm-sheet') ? picker.element : search;
            focusTarget.focus({ preventScroll: true });
        },

        positionAddComponentMenu() {
            const { element, anchor } = this.addComponentMenu;
            if (element.classList.contains('hidden')) return;
            if (!anchor?.isConnected) {
                this.hideAddComponentMenu();
                return;
            }
            const bounds = anchor.getBoundingClientRect();
            const viewport = window.visualViewport;
            const leftEdge = viewport?.offsetLeft || 0;
            const topEdge = viewport?.offsetTop || 0;
            const width = viewport?.width || window.innerWidth;
            const height = viewport?.height || window.innerHeight;
            const margin = 8;
            const sheet = width < 600;
            element.classList.toggle('acm-sheet', sheet);
            element.style.width = `${sheet ? width - 2 * margin : Math.min(380, width - 2 * margin)}px`;
            element.style.maxHeight = `${Math.min(sheet ? 560 : 460, height - 2 * margin)}px`;
            const right = leftEdge + width - margin;
            const bottom = topEdge + height - margin;
            const below = bounds.bottom + 6;
            const above = bounds.top - 6 - element.offsetHeight;
            const left = sheet ? leftEdge + margin : Math.min(bounds.left, right - element.offsetWidth);
            const top = sheet ? bottom - element.offsetHeight
                : below + element.offsetHeight <= bottom ? below : Math.max(topEdge + margin, above);
            element.style.left = `${Math.max(leftEdge + margin, left)}px`;
            element.style.top = `${Math.max(topEdge + margin, top)}px`;
        },

        _renderAddComponentList(query) {
            const list = this.addComponentMenu.element.querySelector('.acm-list');
            const terms = String(query || '').trim().toLowerCase().split(/\s+/).filter(Boolean);
            const translate = text => this.translateText(text);
            const talk = { name: 'Conversation in chat', icon: 'fa-solid fa-comments', category: 'actors',
                desc: 'Actors talk in the chat line by line, facing each other (dialogue, talk).' };
            const categories = Object.entries(EditorCore.schemas.componentCategories);
            const entries = new Map(categories.map(([key]) => [key, []]));
            for (const [type, info] of Object.entries(this.componentTypes)) {
                const variants = type === 'actor_action' ? [[talk, 'talk'], [info]] : [[info]];
                for (const [definition, preset] of variants) {
                    const { name, desc = '' } = definition;
                    const text = `${type} ${name} ${desc} ${translate(name)} ${translate(desc)}`.toLowerCase();
                    if (terms.every(term => text.includes(term))) entries.get(definition.category)?.push([type, definition, preset]);
                }
            }

            const escape = EditorCore.utils.escapeHtml;
            list.innerHTML = categories.map(([key, label]) => {
                const group = entries.get(key);
                if (!group.length) return '';
                const rows = group.map(([type, info, preset]) =>
                    `<button type="button" class="context-menu-item editor-hover" data-type="${escape(type)}"${preset ? ` data-preset="${preset}"` : ''}><i class="${escape(info.icon)}" aria-hidden="true"></i><span><strong class="editor-text">${escape(translate(info.name))}</strong><span class="editor-muted-text">${escape(translate(info.desc || ''))}</span></span></button>`
                ).join('');
                return `<details class="sc-category" data-category="${escape(key)}" ${terms.length ? 'open' : ''}><summary>${escape(translate(label))}</summary>${rows}</details>`;
            }).join('') || `<div class="p-3 text-sm editor-muted-text" role="status">${escape(translate('Nothing found'))}</div>`;
            list.scrollTop = 0;
        },

        hideAddComponentMenu({ restoreFocus = false } = {}) {
            const picker = this.addComponentMenu;
            picker.element.classList.add('hidden');
            picker.anchor?.setAttribute('aria-expanded', 'false');
            if (restoreFocus && picker.anchor?.isConnected) picker.anchor.focus({ preventScroll: true });
            picker.anchor = null;
            picker.targetStepId = null;
        },

        _addComponentOfType(type, preset) {
            const step = this.findStep(this.addComponentMenu.targetStepId);
            if (type && step && Object.prototype.hasOwnProperty.call(this.componentTypes, type)) {
                if (['actor_create', 'actor_action', 'actor_remove'].includes(type)) {
                    this.hideAddComponentMenu();
                    const actors = EditorCore.ScenarioActorsPanel.collect(this.scenarioData.steps.filter(
                        entry => this.getStepEventKey(entry.id) === this.getStepEventKey(step.id)));
                    const created = [...actors].filter(([, actor]) => actor.created);
                    const tag = type === 'actor_create' ? EditorCore.ScenarioActorsPanel.freeTag(actors)
                        : created.length === 1 ? created[0][0] : '';
                    this.openActorDraft(step.id, type, tag, preset);
                    return;
                }
                const newComponent = this.createComponentDefaults(type);
                newComponent.component_id = this.generateUUID();
                step.components = step.components || [];
                step.components.push(newComponent);
                const shouldRestoreFocus = this.viewMode === 'list' && this.addComponentMenu.element.contains(document.activeElement);
                this.dirty.markDirty();
                this.renderAll();
                if (shouldRestoreFocus) {
                    document.getElementById(`step-card-${step.id}`)?.querySelector('.add-component-btn')?.focus({ preventScroll: true });
                }
            }
            this.hideAddComponentMenu();
        },

        handleAddComponentAction(e) {
            const item = e.target.closest('.context-menu-item');
            if (!item) return;
            this._addComponentOfType(item.dataset.type, item.dataset.preset);
        }
    });
})();

/* ============================================================
   Scenario editor: the navigator tree (render, filter, collapse,
   scroll-spy) and the SVG connection drawing between step cards.
   ============================================================ */
(() => {
    const ScenarioEditor = window.ScenarioEditor;
    if (!ScenarioEditor) return;

    Object.assign(ScenarioEditor.prototype, {
        // Collapse/expand every step card at once: a long scenario is
        // scanned far faster folded (headers carry the one-line preview).
        setAllStepsCollapsed(collapsed) {
            const steps = this.scenarioData?.steps || [];
            if (!steps.length) return;
            steps.forEach((step) => {
                if (collapsed) this.uiState.collapsedSteps.add(step.id);
                else this.uiState.collapsedSteps.delete(step.id);
            });
            this.renderAll();
        },

        // Scrollspy: keep the navigator row of the step currently in view
        // marked, so the tree and the list always agree on "where am I".
        setActiveNavStep(stepId) {
            this._activeNavStepId = stepId || null;
            const tree = this.navigatorTree;
            if (!tree) return;
            tree.querySelectorAll('li.is-nav-active').forEach((li) => li.classList.remove('is-nav-active'));
            if (!stepId) return;
            const safeId = String(stepId).replace(/["\\]/g, '\\$&');
            const li = tree.querySelector(`li[data-step-id="${safeId}"]`);
            if (!li) return;
            li.classList.add('is-nav-active');
            this.scrollNavLiIntoView(li);
        },

        // Nudge the (possibly nested) navigator scroller just enough to
        // show the active row — the page itself is never scrolled.
        scrollNavLiIntoView(li) {
            let scroller = li.parentElement;
            while (scroller && scroller !== document.body) {
                if (scroller.scrollHeight > scroller.clientHeight + 4) break;
                scroller = scroller.parentElement;
            }
            if (!scroller || scroller === document.body) return;
            const cRect = scroller.getBoundingClientRect();
            const liRect = li.getBoundingClientRect();
            if (liRect.top < cRect.top || liRect.bottom > cRect.bottom) {
                scroller.scrollTop += liRect.top - cRect.top - cRect.height / 2 + liRect.height / 2;
            }
        },

        observeStepsForNavigator() {
            this._stepObserver?.disconnect?.();
            this._stepObserver = null;
            if (this.viewMode === 'graph' || typeof IntersectionObserver !== 'function') return;
            this._stepObserver = new IntersectionObserver((entries) => {
                entries.forEach((entry) => {
                    if (entry.isIntersecting) this.setActiveNavStep(entry.target.dataset.stepId);
                });
            }, { rootMargin: '-35% 0px -55% 0px', threshold: 0 });
            this.editorContainer?.querySelectorAll('.step-card[data-step-id]').forEach((card) => {
                this._stepObserver.observe(card);
            });
        },

        // `viewState` may be passed by renderAll, which already computed it
        // for the step list — recomputing it here was a wasted pass.
        renderNavigator(viewState) {
            const { groups, ungroupedSteps } = viewState || this.getCurrentViewState();
            const container = document.createDocumentFragment();
            const stepMap = new Map(this.scenarioData.steps.map(s => [s.id, s]));
            const allStepIds = new Set(this.scenarioData.steps.map(s => s.id));

            groups.forEach(group => {
                const groupWrapper = this.createNavGroupElement(group);
                const stepList = groupWrapper.querySelector('.nav-step-list');
                
                group.steps.forEach(stepId => {
                    const step = stepMap.get(stepId);
                    if (step) stepList.appendChild(this.createNavStepElement(step, allStepIds));
                });
                
                container.appendChild(groupWrapper);
            });

            const ungroupedWrapper = this.createNavGroupElement({ id: 'ungrouped', name: 'Steps without a group', collapsed: false, isDefault: true });
            const ungroupedList = ungroupedWrapper.querySelector('.nav-step-list');
            
            ungroupedSteps.forEach(stepId => {
                 const step = stepMap.get(stepId);
                 if (step) ungroupedList.appendChild(this.createNavStepElement(step, allStepIds));
            });
            container.appendChild(ungroupedWrapper);

            this.navigatorTree.innerHTML = '';
            this.navigatorTree.appendChild(container);

            if (this.navigatorCount) {
                const stepCount = this.scenarioData.steps.length;
                const groupCount = groups.filter(g => !g.isDefault).length;
                this.navigatorCount.textContent = `${stepCount} · ${groupCount}`;
                this.navigatorCount.title = `${stepCount} steps in ${groupCount} groups`;
            }

            this.addNavigatorEventListeners();
            this.applyNavigatorFilter();
            // Re-mark the step in view on the freshly built tree.
            if (this._activeNavStepId) this.setActiveNavStep(this._activeNavStepId);
        },

        applyNavigatorFilter() {
            if (!this.navigatorTree) return;
            const q = String(this.navigatorSearch?.value || '').trim().toLowerCase();
            this.navigatorTree.querySelectorAll('.nav-group-wrapper').forEach((groupEl) => {
                if (!q) {
                    groupEl.classList.remove('hidden');
                    groupEl.querySelectorAll('li[data-step-id]').forEach((item) => item.classList.remove('hidden'));
                    return;
                }
                const groupTitle = groupEl.querySelector('.nav-group-header span.font-bold')?.textContent?.toLowerCase() || '';
                const groupMatch = groupEl.dataset.groupId !== 'ungrouped' && groupTitle.includes(q);
                let visibleSteps = 0;
                groupEl.querySelectorAll('li[data-step-id]').forEach((stepEl) => {
                    const text = stepEl.textContent?.toLowerCase() || '';
                    const match = groupMatch || text.includes(q);
                    stepEl.classList.toggle('hidden', !match);
                    if (match) visibleSteps += 1;
                });
                const stepList = groupEl.querySelector('.nav-step-list');
                if (visibleSteps > 0 && stepList) stepList.classList.remove('hidden');
                groupEl.classList.toggle('hidden', !groupMatch && visibleSteps === 0);
            });
        },

        createNavGroupElement(group) {
            const groupWrapper = document.createElement('div');
            groupWrapper.className = 'nav-group-wrapper mb-2 editor-soft rounded-lg p-1';
            groupWrapper.dataset.groupId = group.id;
            groupWrapper.dataset.cutscene = String(Boolean(group.cutscene));

            const header = document.createElement('div');
            header.className = 'nav-group-header flex items-center justify-between p-2 cursor-pointer';

            const titleWrapper = document.createElement('div');
            titleWrapper.className = 'flex items-center gap-2';

            const toggleIcon = document.createElement('i');
            toggleIcon.className = `fa-solid fa-chevron-down editor-muted-text transition-transform duration-200 ${group.collapsed ? 'rotate-[-90deg]' : ''}`;

            const title = document.createElement('span');
            title.className = 'font-bold editor-text';
            title.textContent = group.name;
            if (!group.isDefault) {
                title.contentEditable = true;
                title.addEventListener('click', (e) => e.stopPropagation());
                title.addEventListener('blur', (e) => this.renameGroup(group.id, e.target.textContent));
                title.addEventListener('keydown', (e) => {
                    if(e.key === 'Enter') {
                        e.preventDefault();
                        e.target.blur();
                    }
                });

                if (this.isKnownScenarioEvent(group.event_key)) {
                    const eventStyle = this.getEventStyle(group.event_key);
                    const eventBadge = document.createElement('span');
                    eventBadge.className = 'nav-event-badge';
                    eventBadge.style.setProperty('--event-color', eventStyle.color);
                    eventBadge.innerHTML = `<i class="${eventStyle.icon}"></i><span>${EditorCore.utils.escapeHtml(eventStyle.label)}</span>`;
                    eventBadge.title = `${group.event_key} · ${eventStyle.label}`;
                    titleWrapper.appendChild(eventBadge);
                    groupWrapper.style.setProperty('--event-color', eventStyle.color);
                    groupWrapper.classList.add('has-event');
                }
            }

            titleWrapper.prepend(toggleIcon);
            titleWrapper.insertBefore(title, titleWrapper.children[1] || null);

            const controls = document.createElement('div');
            if (!group.isDefault) {
                controls.className = 'nav-group-controls flex items-center gap-2';

                const eventSelect = document.createElement('select');
                eventSelect.className = 'form-input text-xs h-7 min-w-[170px] max-w-[190px] nav-event-select';
                eventSelect.style.setProperty('--event-color', this.getEventStyle(group.event_key).color);
                eventSelect.title = 'Event that runs this group — each event is a separate scenario';
                const eventOptions = ['<option value="">No event</option>']
                    .concat(Object.entries(this.scenarioEvents)
                        .filter(([key]) => key !== 'general')
                        .map(([key, label]) => `<option value="${key}" ${group.event_key === key ? 'selected' : ''}>${label}</option>`));
                eventSelect.innerHTML = eventOptions.join('');
                eventSelect.value = this.isKnownScenarioEvent(group.event_key) ? group.event_key : '';
                eventSelect.onclick = (e) => e.stopPropagation();
                eventSelect.onchange = (e) => {
                    e.stopPropagation();
                    this.setGroupEventKey(group.id, e.target.value || null);
                };
                controls.appendChild(eventSelect);
                if (this.cutscenes) controls.appendChild(this.cutscenes.groupSettingsButton(group, true));

                const copyBtn = document.createElement('button');
                copyBtn.className = 'editor-muted-text hover:text-orange-500 w-6 h-6 rounded flex items-center justify-center';
                copyBtn.innerHTML = '<i class="fa-regular fa-copy"></i>';
                copyBtn.title = 'Copy the group';
                copyBtn.onclick = (e) => {
                    e.stopPropagation();
                    this.duplicateGroup(group.id);
                };
                controls.appendChild(copyBtn);

                const deleteBtn = document.createElement('button');
                deleteBtn.className = 'editor-muted-text hover:text-red-500 w-6 h-6 rounded flex items-center justify-center';
                deleteBtn.innerHTML = '<i class="fa-solid fa-times"></i>';
                deleteBtn.title = 'Delete the group';
                deleteBtn.onclick = (e) => {
                    e.stopPropagation();
                    this.openDeleteGroupModal(group.id);
                };
                controls.appendChild(deleteBtn);
            }

            header.append(titleWrapper, controls);
            header.onclick = () => this.toggleGroupCollapse(group.id);

            const stepList = document.createElement('ul');
            stepList.className = 'nav-step-list pl-2';
            if (group.collapsed) {
                stepList.classList.add('hidden');
            }
            
            const addItem = document.createElement('div');
            addItem.className = 'nav-add-step-row';
            const addStep = document.createElement('button');
            addStep.type = 'button';
            addStep.className = 'nav-add-step editor-hover';
            addStep.innerHTML = '<i class="fa-solid fa-plus" aria-hidden="true"></i>';
            addStep.append(document.createTextNode(this.translateText('Add a new step')));
            addStep.onclick = () => this.addNewStepAt(undefined, undefined, { group: group.isDefault ? null : group.id });
            addItem.append(addStep);

            groupWrapper.append(header, stepList, addItem);
            return groupWrapper;
        },

        createNavStepElement(step, allStepIds) {
            const stepLi = document.createElement('li');
            stepLi.dataset.stepId = step.id;

            const componentCount = (step.components || []).filter(Boolean).length;
            const componentInfo = componentCount
                ? `<span class="nav-step-count text-xs font-normal editor-muted-text" title="${this.escapeHtml(this.translateText('Components'))}">${componentCount}</span>`
                : `<span class="nav-step-empty">${this.escapeHtml(this.translateText('Empty'))}</span>`;
            // A warning on the step row itself (not only on the component
            // sub-row) so dead links are visible while scanning the tree.
            const knownIds = allStepIds instanceof Set ? allStepIds : new Set(allStepIds || []);
            const linkIndex = this.getLinkIndex();
            let brokenCount = linkIndex ? (linkIndex.problemsByStep.get(step.id) || 0) : 0;
            if (!linkIndex) {
                (step.components || []).filter(Boolean).forEach((comp) => {
                    this.getComponentLinks(comp).forEach((link) => {
                        if (link.targetId !== '::end' &&
                            (!knownIds.has(link.targetId) ||
                             this.getStepEventKey(link.targetId) !== this.getStepEventKey(step.id))) brokenCount++;
                    });
                });
            }
            const brokenBadge = brokenCount
                ? `<span class="nav-step-broken" title="${this.escapeHtml(this.translateText('Broken link(s) in this step'))}">⚠ ${brokenCount}</span>`
                : '';
            const safeStepId = this.escapeHtml(step.id || '');

            stepLi.innerHTML = `<a href="#step-card-${safeStepId}" data-step-href-id="${safeStepId}" data-nav-id="${safeStepId}" class="flex items-center p-1.5 rounded-md border-b border-transparent editor-hover"><i class="fa-solid fa-grip-vertical nav-handle editor-muted-text editor-hover-text mr-2 cursor-grab"></i><div class="flex-grow flex justify-between items-center font-semibold editor-text text-sm">
                                        <span class="flex items-center gap-2">${step.id ? safeStepId : '<i>No ID</i>'} ${componentInfo}${brokenBadge}</span>
                                    </div>
                                </a>`;
            
            const compUl = document.createElement('ul');
            compUl.className = 'nav-component-list pl-4 ml-3 border-l editor-hairline';
            compUl.dataset.parentStepId = step.id;
            EditorCore.UI.applyEmptyStateClass(compUl, (step.components || []).length > 0, 'empty-drop-zone');
            
            (step.components || []).filter(Boolean).forEach(comp => {
                const compLi = document.createElement('li');
                compLi.dataset.componentId = comp.component_id;
                const links = this.getComponentLinks(comp);
                const linksText = links.map((link) => {
                    const isBroken = link.targetId !== '::end' && !allStepIds.has(link.targetId);
                    const tag = link.label ? `${this.escapeHtml(link.label)}: ` : '';
                    const kind = link.field === 'pass_step_id' ? 'pass'
                        : link.field === 'fail_step_id' ? 'fail' : 'next';
                    return `<span class="nav-comp-link is-${kind}${isBroken ? ' is-broken' : ''}" title="${tag}${this.escapeHtml(link.targetId)}">${isBroken ? '⚠️' : kind === 'pass' ? '✓' : kind === 'fail' ? '✗' : '→'} ${this.escapeHtml(link.targetId)}</span>`;
                }).join('');
                const safeCompId = this.escapeHtml(comp.component_id || '');
                const safeCompType = this.escapeHtml(comp.type || '');
                const compInfo = this.componentTypes?.[comp.type] || this.allComponentTypes?.[comp.type] || {};
                compLi.dataset.category = compInfo.category || '';
                compLi.innerHTML = `<a href="#step-card-${safeStepId}" data-step-href-id="${safeStepId}" data-nav-id="${safeCompId}" class="flex items-center p-1.5 rounded-md border-b border-transparent editor-hover text-xs"><i class="fa-solid fa-grip-vertical nav-handle editor-muted-text editor-hover-text mr-2 cursor-grab"></i><div class="flex-grow min-w-0 flex justify-between items-start gap-2 editor-muted-text">
                                            <span class="nav-comp-type" title="${safeCompType}">${this.escapeHtml(compInfo.name || comp.type || '')}</span>
                                            ${linksText}
                                        </div>
                                    </a>`;
                compUl.appendChild(compLi);
            });
            stepLi.appendChild(compUl);
            return stepLi;
        },

        addNavigatorEventListeners() {
            this.navigatorTree.querySelectorAll('a').forEach(anchor => {
                anchor.addEventListener('click', (e) => {
                    if (e.target.closest('.nav-handle')) return;
                    e.preventDefault();
                    const stepId = anchor.dataset.stepHrefId;
                    const targetElement = stepId
                        ? document.getElementById(`step-card-${stepId}`)
                        : (() => {
                            const href = anchor.getAttribute('href') || '';
                            return href.startsWith('#') ? document.getElementById(href.slice(1)) : null;
                        })();
                    if (targetElement) {
                        targetElement.scrollIntoView({ behavior: 'smooth', block: 'start' });
                        document.querySelectorAll('.step-card.ring-2').forEach(el => el.classList.remove('ring-2', 'ring-blue-500'));
                        targetElement.classList.add('ring-2', 'ring-blue-500');
                        setTimeout(() => targetElement.classList.remove('ring-2', 'ring-blue-500'), 1500);
                    }
                });
            });
        },

        scheduleDrawConnections() {
            if (this._connRaf) return;
            this._connRaf = requestAnimationFrame(() => {
                this._connRaf = null;
                this.drawConnections();
            });
        },

        // Phone layout: the structure tree is a collapsible panel above the
        // steps instead of a section that always eats half the screen.
        setNavigatorCollapsed(collapsed) {
            const nav = this.navigatorElement;
            if (!nav) return;
            nav.classList.toggle('is-collapsed', collapsed);
            this.navigatorToggle?.setAttribute('aria-expanded', String(!collapsed));
            this.scheduleDrawConnections();
        },

        // Phones keep only «List/Graph · Save · ⋯» in the header; the rest of
        // the actions live behind the «⋯» toggle.
        toggleHeaderExtras(force) {
            const expanded = this.scenarioHeader?.classList.toggle('is-expanded', force);
            this.moreBtn?.setAttribute('aria-expanded', String(!!expanded));
            // The header changes height → the sticky offsets and the arrow
            // overlay have to be recalculated.
            requestAnimationFrame(() => {
                window.dispatchEvent(new Event('resize'));
                this.scheduleDrawConnections();
            });
        },

        /**
         * The «⋯» menu closes on an outside click or Esc; «Save as» shows its
         * target next to Save, so a name typed in the closed menu is never a
         * surprise; the «ƒx Formulas» chip opens the reference of every field
         * that takes formulas or ${variables}.
         */
        setupStudioChrome() {
            const header = this.scenarioHeader;
            const menu = document.getElementById('scenario-more-menu');
            if (!header || !menu) return;
            document.addEventListener('pointerdown', (event) => {
                if (!header.classList.contains('is-expanded')) return;
                if (event.target.closest?.('#scenario-more-menu, #scenario-more-btn')) return;
                // on phones the toggle also reveals header controls: keep them while used
                if (window.matchMedia?.('(max-width: 767px)').matches && event.target.closest?.('#scenario-header')) return;
                this.toggleHeaderExtras(false);
            });
            menu.addEventListener('keydown', (event) => {
                if (event.key !== 'Escape') return;
                event.stopPropagation();
                this.toggleHeaderExtras(false);
                this.moreBtn?.focus();
            });
            menu.addEventListener('click', (event) => {
                if (event.target.closest('button.sc-menu-item')) this.toggleHeaderExtras(false);
            });
            const saveAs = document.getElementById('save-as-filename');
            const showSaveAs = () => {
                const name = saveAs?.value.trim() || '';
                if (name) this.saveButton?.setAttribute('data-save-as', name);
                else this.saveButton?.removeAttribute('data-save-as');
            };
            saveAs?.addEventListener('input', showSaveAs);
            showSaveAs();

            this.setupStripPopovers();
        },

        /**
         * Triggers, Variables and Formulas of the summary strip are
         * dropdowns: hovering or clicking a chip shows its list below it,
         * leaving the chip and its list (or clicking elsewhere, or Esc)
         * hides it. A list stays while one of its fields is being edited,
         * so a slipping pointer never throws away a half-typed value.
         */
        setupStripPopovers() {
            const helpButton = document.getElementById('sc-formula-help');
            const card = document.getElementById('sc-formula-card');
            const pops = [];
            const details = panel => panel && {
                root: panel,
                handle: panel.querySelector(':scope > summary'),
                panel: panel.querySelector(':scope > div'),
                isOpen: () => panel.open,
                open: () => { panel.open = true; },
                close: () => { panel.open = false; }
            };
            const setCard = open => {
                if (!card || !helpButton) return;
                if (open) card.innerHTML = this.buildFormulaReference();
                card.hidden = !open;
                helpButton.setAttribute('aria-expanded', String(open));
            };
            [details(this.triggerPanel), details(this.variablePanel), helpButton && card && {
                root: helpButton.parentElement,
                handle: helpButton,
                panel: card,
                isOpen: () => !card.hidden,
                open: () => setCard(true),
                close: () => setCard(false)
            }].forEach(pop => pop?.root && pop.handle && pops.push(pop));
            if (!pops.length) return;
            const hoverable = typeof matchMedia !== 'function' || matchMedia('(hover: hover)').matches;
            const editing = pop => {
                const active = document.activeElement;
                if (!active || !pop.root.contains(active) || active === pop.handle) return false;
                return active.matches('input:not([type=checkbox]):not([type=radio]):not([type=button]), textarea, select, [contenteditable="true"]');
            };
            // the formula suggestions and confirm dialogs live outside the strip
            const outsideParts = '.sx-suggest, .ec-dialog-backdrop, [role="dialog"], [role="alertdialog"]';
            let timer = 0;
            const later = (fn, ms) => { clearTimeout(timer); timer = setTimeout(fn, ms); };
            const closeOthers = keep => pops.forEach(pop => { if (pop !== keep && pop.isOpen()) pop.close(); });
            // the chips sit on the right of the strip: keep the list inside the window
            const place = pop => {
                const list = pop.panel;
                if (!list?.getBoundingClientRect) return;
                list.style.left = '';
                list.style.right = '';
                const viewport = document.documentElement.clientWidth || 0;
                const rect = list.getBoundingClientRect();
                const anchor = pop.root.getBoundingClientRect();
                if (!viewport || !rect.width) return;
                const left = Math.max(8, Math.min(rect.left, viewport - rect.width - 8));
                if (left !== rect.left) { list.style.right = 'auto'; list.style.left = `${left - anchor.left}px`; }
            };
            const show = pop => { closeOthers(pop); if (!pop.isOpen()) pop.open(); place(pop); };
            const hide = pop => { if (pop.isOpen() && !editing(pop)) pop.close(); };
            this.closeStripPopovers = () => pops.forEach(pop => pop.isOpen() && pop.close());

            for (const pop of pops) {
                pop.root.classList.add('sc-pop');
                if (pop.root.localName === 'details') {
                    // programmatic opens (graph, «Check») also keep only one list
                    pop.root.addEventListener('toggle', () => { if (pop.root.open) { closeOthers(pop); place(pop); } });
                }
                pop.handle.addEventListener('click', event => {
                    event.preventDefault();
                    clearTimeout(timer);
                    // a click on a list that hovering just opened keeps it instead of closing it
                    if (pop.isOpen() && Date.now() - (pop.hoverAt || 0) > 600) pop.close();
                    else show(pop);
                    pop.hoverAt = 0;
                });
                if (!hoverable) continue;
                pop.root.addEventListener('pointerenter', event => {
                    if (event.pointerType && event.pointerType !== 'mouse') return;
                    pop.hovered = true;
                    if (pop.isOpen()) { clearTimeout(timer); return; }
                    // passing over a chip never closes a list that is being edited
                    if (pops.some(other => other !== pop && other.isOpen() && editing(other))) return;
                    later(() => { pop.hoverAt = Date.now(); show(pop); }, 140);
                });
                pop.root.addEventListener('pointerleave', event => {
                    if (event.pointerType && event.pointerType !== 'mouse') return;
                    pop.hovered = false;
                    if (event.relatedTarget?.closest?.(outsideParts)) return;
                    later(() => hide(pop), pop.isOpen() ? 260 : 0);
                });
                // Tab out of a list the pointer already left
                pop.root.addEventListener('focusout', event => {
                    if (pop.root.contains(event.relatedTarget)) return;
                    const field = event.target;
                    setTimeout(() => {
                        // a re-render replaced the field: that is not leaving
                        if (!field.isConnected) return;
                        if (!pop.hovered && !pop.root.contains(document.activeElement) && !document.querySelector('.ec-dialog-backdrop')) hide(pop);
                    }, 0);
                });
            }
            document.addEventListener('pointerdown', event => {
                const target = event.target;
                if (typeof target?.closest !== 'function' || target.closest(outsideParts)) return;
                pops.forEach(pop => { if (pop.isOpen() && !pop.root.contains(target)) pop.close(); });
            }, true);
            document.addEventListener('keydown', event => {
                if (event.key !== 'Escape' || event.defaultPrevented) return;
                if (document.querySelector('.sx-suggest:not([hidden])')) return;
                const pop = pops.find(item => item.isOpen());
                if (!pop) return;
                pop.close();
                pop.handle.focus({ preventScroll: true });
            });
        },

        // Every place where the server evaluates a formula or expands
        // ${variable}, read from the registry so it never drifts from the forms.
        buildFormulaReference() {
            const E = (v) => this.escapeHtml(v);
            const T = (text, vars) => (EditorCore.I18n?.t ? EditorCore.I18n.t(text, vars)
                : String(text).replace(/\{(\d+)\}/g, (whole, index) => (vars?.[Number(index)] ?? whole)));
            const formulas = [];
            const texts = [];
            const timers = [];
            const walk = (fields, out) => {
                for (const field of Object.values(fields || {})) {
                    if (field?.expr) out.formulas.push(field.label);
                    if (field?.textVars) out.texts.push(field.label);
                    if (field?.itemFields) walk(field.itemFields, out);
                }
                return out;
            };
            for (const [type, schema] of Object.entries(EditorCore.schemas?.componentSchemas || {})) {
                const found = walk(schema.fields, { formulas: [], texts: [] });
                const name = this.componentTypes?.[type]?.name || schema.name || type;
                const row = list => `<li data-category="${E(schema.category || '')}"><b>${E(name)}</b> <span>${[...new Set(list)].map(label => E(T(label))).join(' · ')}</span></li>`;
                const own = found.formulas.filter(label => !/^Timeout in seconds/.test(label));
                if (own.length) formulas.push(row(own));
                if (own.length < found.formulas.length) timers.push(`<span data-category="${E(schema.category || '')}">${E(name)}</span>`);
                if (found.texts.length) texts.push(row(found.texts));
            }
            formulas.unshift(`<li><b>${E(T('Step'))}</b> <span>${E(T('Timeout (seconds or expression)'))}</span></li>`);
            if (timers.length) formulas.push(`<li class="is-timer"><b>⏱ ${E(T('Timeout in seconds (0 disables timer)'))}</b> <span>${timers.join(' · ')}</span></li>`);
            formulas.push(`<li><b>${E(T('Triggers'))}</b> <span>${E(T('Condition'))} · ${E(T('Value'))} · <span class="sx-event">event_value</span></span></li>`);
            texts.unshift(`<li><b>${E(T('Step'))}</b> <span>${E(T('Player objective'))}</span></li>`);
            const view = EditorCore.ScenarioExprInput;
            const names = view ? Object.entries(view.names()).map(([name, hint]) => `<span class="sx-name" title="${E(T(hint))}">${name}</span>`).join(' ') : '';
            const fns = view ? view.functions().map(name => `<span class="sx-fn">${name === 'hp' ? 'hp(<span class="sx-tag">@tag</span>)' : `${name}()`}</span>`).join(' ') : '';
            const groups = [...(view?.tags?.() || new Map()).keys()].sort().map(tag => `<span class="sx-tag">@${E(tag)}</span>`).join(' ');
            const vars = [...this.collectScenarioVariables().keys()].sort().map(name => `<span class="sx-var">\${${E(name)}}</span>`).join(' ')
                || `<i>${E(T('No variables yet: set them with «Change variable» or a trigger.'))}</i>`;
            return `
                <section><h3><span class="sx-badge-inline">ƒx</span> ${E(T('Formulas'))}</h3><ul>${formulas.join('')}</ul></section>
                <section><h3><span class="sx-badge-inline is-text">\${}</span> ${E(T('Text with variables'))}</h3><ul>${texts.join('')}</ul>
                    <h3>${E(T('Building blocks'))}</h3>
                    <p class="sc-formula-legend">${names} <span class="sx-event">event_value</span> ${fns}
                        <span class="sx-num">42</span> <span class="sx-op">+ − * / %</span> <span class="sx-cmp">&lt; &lt;= == != &gt;= &gt;</span> <span class="sx-logic">&amp;&amp; || !</span></p>
                    <p class="sc-formula-legend">${vars}</p>
                    <p class="sc-formula-legend"><span class="sx-tag" title="${E(T('Tagged mobs alive (and still spawning) in this group'))}">@tag</span> ${groups || `<i>${E(T('No mob groups yet: give «Spawn mobs» or «Kill mobs» a tag.'))}</i>`}</p>
                    <p class="sc-formula-note">${E(T('Type a letter or $ in a ƒx field for suggestions, Ctrl+Space shows them all. event_value works only in triggers; an unknown ${name} in a text stays as typed.'))}</p>
                    <p class="sc-formula-note">${E(T('@tag counts the living mobs of a group, hp(@tag) is its lowest health in %. A text shows any formula as ${…}: ${@boss}, ${hp(@boss)}.'))}</p>
                </section>`;
        },

        /**
         * Mark every header action except the phone essentials (view mode,
         * Save, «⋯») as secondary. Core modules (Sync, help, i18n) append
         * their buttons asynchronously, so a MutationObserver keeps the
         * marking correct without hard-coding their order.
         */
        markHeaderExtras() {
            const controls = document.querySelector('#scenario-header .controls');
            if (!controls) return;
            const keep = new Set(['scenario-more-btn']);
            Array.from(controls.children).forEach((el) => {
                // «Scenario:» — подпись, которая на узком экране скрыта
                // намеренно: её нельзя «раскрывать» кнопкой «⋯».
                if (el.classList.contains('scenario-control-label')) {
                    el.classList.remove('scenario-extra');
                    return;
                }
                // the «⋯» menu has its own open/close rule
                if (el.id === 'scenario-more-menu') return;
                const essential = el.id === 'save-button'
                    || el.classList.contains('bp-viewmode')
                    || keep.has(el.id);
                el.classList.toggle('scenario-extra', !essential);
            });
        },

        toggleNavigator() {
            const nav = this.navigatorElement;
            if (!nav) return;
            this.setNavigatorCollapsed(!nav.classList.contains('is-collapsed'));
        },

        drawConnections() {
            this.connectionsContainer.innerHTML = '';
            // The node graph draws its own wires; the overlay here belongs
            // to the step list only.
            if (!this.scenarioData.steps || this.viewMode === 'graph') return;

            // Are the navigator and the step list stacked (phone) or side by
            // side (desktop)? It decides how a link is routed.
            this.navigatorStacked = this.detectNavigatorStacked();
            // Links that run down the page all use the free gutter left of
            // the step list; separate lanes keep them from merging into one
            // indistinguishable line.
            const listRect = this.editorContainer.getBoundingClientRect();
            this._connLane = 0;
            this._connGutter = Math.max(8, listRect.left - 14);

            // Navigator anchors by component id, built once per redraw —
            // the legacy path ran a querySelector per drawn arrow.
            this._navAnchorById = null;
            if (this.arrowMode === 'navigator' && this.navigatorTree) {
                this._navAnchorById = new Map();
                this.navigatorTree.querySelectorAll('a[data-nav-id]').forEach((anchor) => {
                    this._navAnchorById.set(anchor.dataset.navId, anchor);
                });
            }

            const fragment = document.createDocumentFragment();
            const index = this.getLinkIndex();
            if (index) {
                // Steps of different events live in separate scenarios on the
                // server: an arrow between them would describe a transition
                // that can never happen, so it is not drawn at all.
                this.scenarioData.steps.forEach(step => {
                    (index.outgoing.get(step.id) || [])
                        .filter((link) => link.schema && !link.crossEvent)
                        .forEach((link) => this.drawSingleConnection(link.componentId, link.targetId, fragment));
                });
            } else {
                this.scenarioData.steps.forEach(step => {
                    const fromEvent = this.getStepEventKey(step.id);
                    (step.components || []).forEach(comp => {
                        if (!comp) return;
                        this.getComponentLinks(comp)
                            .filter((link) => this.getStepEventKey(link.targetId) === fromEvent)
                            .forEach((link) => this.drawSingleConnection(comp.component_id, link.targetId, fragment));
                    });
                });
            }

            this.connectionsContainer.appendChild(fragment);
        },

        detectNavigatorStacked() {
            const nav = this.navigatorElement;
            const list = this.editorContainer;
            if (!nav || !list) return false;
            const a = nav.getBoundingClientRect();
            const b = list.getBoundingClientRect();
            if (!a.width || !b.width) return false;
            // Side by side columns never overlap horizontally; stacked ones do.
            return a.left < b.right - 8 && b.left < a.right - 8;
        },

        // Rounded polyline: straight runs with round corners (used to route
        // a link down the free gutter instead of looping over the content).
        roundedPolyline(points, radius = 12) {
            if (!points || points.length < 2) return '';
            const r = Math.max(2, radius);
            let d = `M ${points[0].x} ${points[0].y}`;
            for (let i = 1; i < points.length - 1; i++) {
                const p = points[i];
                const prev = points[i - 1];
                const next = points[i + 1];
                const v1 = { x: p.x - prev.x, y: p.y - prev.y };
                const v2 = { x: next.x - p.x, y: next.y - p.y };
                const l1 = Math.hypot(v1.x, v1.y) || 1;
                const l2 = Math.hypot(v2.x, v2.y) || 1;
                const rr1 = Math.min(r, l1 / 2);
                const rr2 = Math.min(r, l2 / 2);
                const a = { x: p.x - (v1.x / l1) * rr1, y: p.y - (v1.y / l1) * rr1 };
                const b = { x: p.x + (v2.x / l2) * rr2, y: p.y + (v2.y / l2) * rr2 };
                d += ` L ${a.x} ${a.y} Q ${p.x} ${p.y} ${b.x} ${b.y}`;
            }
            const last = points[points.length - 1];
            return `${d} L ${last.x} ${last.y}`;
        },

        drawSingleConnection(sourceElementId, targetStepId, container = this.connectionsContainer) {
            const toStepCard = document.getElementById(`step-card-${targetStepId}`);
            if (!toStepCard) return;

            let fromElement = null;
            if (this.arrowMode === 'navigator') {
                const navItem = this._navAnchorById?.get(String(sourceElementId))
                    || document.querySelector(`[data-nav-id="${EditorCore.utils.cssEscape(String(sourceElementId))}"]`);
                // A collapsed navigator (phones start collapsed) has no box to
                // start from, so the link falls back to the card row below.
                if (navItem && navItem.getBoundingClientRect().width > 2) fromElement = navItem;
            }
            if (!fromElement) {
                const sourceStepId = this.componentStepIndex.get(sourceElementId) || this.findComponentStepId(sourceElementId) || sourceElementId;
                const sourceStepCard = document.getElementById(`step-card-${sourceStepId}`);
                if (sourceStepCard) {
                    // The collapsed set is authoritative; the DOM check is
                    // only a fallback for harnesses without uiState.
                    const isSourceCollapsed = this.uiState?.collapsedSteps?.has(sourceStepId)
                        ?? sourceStepCard.querySelector('.step-body')?.classList.contains('hidden');
                    fromElement = document.getElementById(`component-item-${sourceElementId}`);
                    if (!fromElement || isSourceCollapsed) {
                        fromElement = sourceStepCard;
                    }
                }
            }

            if (!fromElement) return;

            const fromRect = fromElement.getBoundingClientRect();
            const toRect = toStepCard.getBoundingClientRect();
            // Collapsed / hidden rows report an empty box — drawing from
            // {0,0} is what produced the stray lines across the screen.
            if ((fromRect.width < 2 && fromRect.height < 2) || (toRect.width < 2 && toRect.height < 2)) return;
            // A step linking to itself has nothing useful to show.
            if (fromRect.top >= toRect.top - 2 && fromRect.bottom <= toRect.bottom + 2 &&
                fromRect.left >= toRect.left - 2 && fromRect.right <= toRect.right + 2) return;

            // Both routes end on the left edge of the target card, entering it
            // horizontally — so the arrow head always points at the card.
            const endX = toRect.left - 4;
            // Land on the target's header line instead of the middle of a
            // 1000px-tall card.
            const endY = toRect.top + Math.min(20, Math.max(10, toRect.height / 2));
            let d;

            const sideBySide = !this.navigatorStacked && toRect.left - fromRect.right > 24;
            if (sideBySide) {
                // Navigator → step card on a wide screen: a flat S-curve.
                const startX = fromRect.right + 4;
                const startY = fromRect.top + Math.min(16, fromRect.height / 2);
                const cx = Math.max(40, Math.min(140, (endX - startX) * 0.5));
                d = `M ${startX} ${startY} C ${startX + cx} ${startY}, ${endX - cx} ${endY}, ${endX} ${endY}`;
            } else {
                // Stacked layout (phones, and card → card links on desktop):
                // run down the free gutter to the left of the cards.
                const lane = (this._connLane++ % 4) * 4;
                const gutter = Math.max(6, Math.min(fromRect.left, toRect.left, this._connGutter) - 6) + lane;
                const startX = fromRect.left - 4;
                const startY = fromRect.top + Math.min(16, Math.max(8, fromRect.height / 2));
                d = this.roundedPolyline([
                    { x: startX, y: startY },
                    { x: gutter, y: startY },
                    { x: gutter, y: endY },
                    { x: endX, y: endY }
                ], 10);
            }

            const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
            path.setAttribute('d', d);
            path.classList.add('connection-line');

            const arrow = document.createElementNS('http://www.w3.org/2000/svg', 'polygon');
            arrow.setAttribute('points', `${endX},${endY} ${endX - 9},${endY - 4.5} ${endX - 9},${endY + 4.5}`);
            arrow.classList.add('connection-arrow');

            container.appendChild(path);
            container.appendChild(arrow);
        }
    });
})();

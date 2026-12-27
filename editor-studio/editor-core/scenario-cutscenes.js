(() => {
    const core = window.EditorCore = window.EditorCore || {};
    const settings = ['skippable', 'skip_mode', 'skip_after', 'skip_to', 'invoke', 'awards', 'area', 'tag', 'invoke_after'];
    const audioUrl = 'api/scenario-sounds.php';
    const seconds = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
    const quantize = value => Math.round(seconds(value) * 50) / 50;
    const lanes = new Map([
        ['camera', 'Камера'], ['message', 'Сообщения'], ['sound', 'Звук'], ['actor', 'Актёры'], ['wait', 'Пауза']
    ]);
    const laneFor = type => type?.startsWith('actor_') ? 'actor' : type === 'follow_camera' ? 'camera' : type;
    const format = value => `${Number(value.toFixed(2))} с`;

    function runtimeGroups(groups) {
        return groups.filter(group => group.skippable === true).map(group => ({
            id: group.id, title: group.name, steps: [...group.steps],
            ...Object.fromEntries(settings.filter(key => group[key] !== undefined).map(key => [key, group[key]]))
        }));
    }

    function mergeGroups(payload) {
        const editorGroups = Array.isArray(payload.editor_data?.groups) ? payload.editor_data.groups : [];
        const groups = new Map(editorGroups.map(group => [group.id, group]));
        for (const group of Array.isArray(payload.groups) ? payload.groups : []) {
            const previous = groups.get(group.id);
            const { title, ...runtimeGroup } = group;
            groups.set(group.id, { ...previous, ...runtimeGroup, name: previous?.name || title || group.id });
        }
        return [...groups.values()];
    }

    function estimate(block) {
        const rows = [];
        const steps = new Map();
        let elapsed = 0;
        for (const step of block.steps || []) {
            const durations = [];
            let sequentialAt = 0;
            for (const [index, component] of (step.components || []).entries()) {
                const start = step.completion_logic === 'sequential'
                    ? Math.max(sequentialAt, quantize(component.at)) : quantize(component.at);
                let length = quantize(component.execution_time_s ?? seconds(component.execution_time) / 50);
                if (component.type === 'wait') length = Math.max(length, quantize(component.duration));
                sequentialAt = start + Math.max(0.02, length);
                durations.push(start + length);
                const lane = laneFor(component.type);
                if (lanes.has(lane)) rows.push({ step, component, index, lane, start: elapsed + start, offset: start, length });
            }
            const delay = quantize(step.delay_s ?? seconds(step.delay) / 50);
            if (delay > 0) rows.push({ step, lane: 'wait', start: elapsed, offset: 0, length: delay });
            let duration = step.completion_logic === 'sequential' ? sequentialAt : 0;
            if (durations.length && step.completion_logic !== 'sequential')
                duration = step.completion_logic === 'any_of' ? Math.min(...durations) : Math.max(...durations);
            duration = Math.max(delay, duration, 0.02);
            steps.set(step.id, { start: elapsed, end: elapsed + duration });
            elapsed += duration;
        }
        return { rows, steps, elapsed };
    }

    class CutsceneEditor {
        constructor(editor) {
            this.editor = editor;
            this.skipped = new Set();
            this.diagnostics = [];
            this.sound = new Audio();
            this.sound.onerror = () => editor.showToast('Звук недоступен.', 'error');
            this.dialog = document.getElementById('sc-cutscene-dialog');
            this.timeline = document.getElementById('sc-cutscene-timeline');
            this.report = document.getElementById('sc-cutscene-report');
            this.timeline.addEventListener('close', () => this.stop());
            document.getElementById('sc-open-timeline').onclick = () => {
                this.skipped.clear();
                this.renderTimeline();
                this.timeline.showModal();
            };
            fetch(audioUrl).then(response => response.ok ? response.json() : []).then(ids => {
                if (Array.isArray(ids)) core.schemas.componentSchemas.sound.fields.id.ui.options = ['', ...ids];
            }).catch(() => {});
        }

        listen(id) {
            if (!id) return;
            this.sound.src = `${audioUrl}?id=${encodeURIComponent(id)}`;
            this.sound.play().catch(() => this.editor.showToast('Не удалось воспроизвести звук.', 'error'));
        }

        openGroup(group) {
            const edit = this.editor;
            const form = this.dialog.querySelector('[data-cutscene-settings]');
            const readValue = name => form.elements[name].value;
            const options = (values, selected) => values.map(([value, label]) => {
                const esc = text => edit.escapeHtml(String(text));
                return `<option value="${esc(value)}" ${value === selected ? 'selected' : ''}>${esc(label)}</option>`;
            }).join('');
            const scope = group.event_key || '';
            const targets = edit.scenarioData.steps.filter(step => !group.steps.includes(step.id) && edit.getStepEventKey(step.id) === scope);
            const tags = [...edit.scenarioActorTags(scope)];
            this.dialog.querySelector('h2').textContent = group.name;
            const { groups, ungroupedSteps } = edit.getCurrentViewState();
            group = groups.find(item => item.id === group.id) || group;
            const ordered = groups.filter(item => (item.event_key || '') === scope).flatMap(item => item.steps);
            if (!scope) ordered.push(...ungroupedSteps);
            const last = Math.max(...group.steps.map(id => ordered.indexOf(id)));
            const next = ordered[last + 1] || '::end';
            form.innerHTML = `
                <label><input type="checkbox" name="skippable" ${group.skippable ? 'checked' : ''}> Можно пропустить</label>
                <fieldset class="sc-cutscene-fields" ${group.skippable ? '' : 'hidden'}>
                    <label>Режим<select name="skip_mode" disabled><option>personal</option></select></label>
                    <label>Через, с<input type="number" name="skip_after" min="0" max="86400" step="any" value="${seconds(group.skip_after ?? 3)}"></label>
                    <label>Продолжить с шага<select name="skip_to">${options([
                        ['::end', 'Завершить сценарий'], ...targets.map(step => [step.id, step.id])
                    ], group.skip_to ?? next)}</select></label>
                    <label>Вызов<select name="invoke">${options([
                        ['immediately', 'Сразу'], ['enter_area', 'Вход в область'], ['timer', 'Таймер'],
                        ['interact', 'Взаимодействие с актёром'], ['event', 'Событие сценария']
                    ], group.invoke ?? 'immediately')}</select></label>
                    <label>Награды<select name="awards">${options([['none', 'Не выдавать'], ['grant', 'Выдать']], group.awards ?? 'none')}</select></label>
                    <label data-invoke="timer">Ожидание, с<input type="number" name="invoke_after" min="0" max="86400" step="any" value="${seconds(group.invoke_after ?? 3)}"></label>
                    <label data-invoke="interact">Актёр<select name="tag">${options([['', 'Выберите актёра'], ...tags.map(tag => [tag, tag])], group.tag || '')}</select></label>
                    <p data-invoke="interact">Игрок вызывает сцену командой /scene_interact рядом с актёром.</p>
                    <p data-invoke="event">Добавьте событие с переходом на первый шаг группы.</p>
                    <div data-invoke="enter_area" data-cutscene-area>
                        ${core.FieldRenderer.renderField({
                            path: 'point', field: { label: 'Центр области', type: 'vec2', default: { x: 0, y: 0 }, ui: { step: 0.01 } },
                            data: { point: group.area || { x: 0, y: 0 } }, options: core.defaults.getFieldRenderOptions()
                        })}
                        <label>Радиус<input type="number" name="radius" min="1" max="32768" step="any" value="${seconds(group.area?.radius ?? 128)}"></label>
                    </div>
                </fieldset>`;
            if (Number.isSafeInteger(edit.embed.worldId)) form.dataset.mapWorldId = String(edit.embed.worldId);
            const update = () => {
                form.querySelector('fieldset').hidden = !form.elements.skippable.checked;
                form.querySelector('fieldset').disabled = !form.elements.skippable.checked;
                form.querySelectorAll('[data-invoke]').forEach(node => {
                    node.hidden = node.dataset.invoke !== readValue('invoke');
                    node.querySelectorAll('input, select').forEach(input => { input.disabled = node.hidden; });
                });
            };
            form.onchange = update;
            update();
            core.PositionPicker?.scan(form);
            const settingsForm = this.dialog.querySelector('form');
            settingsForm.onsubmit = event => {
                event.preventDefault();
                for (const key of settings) delete group[key];
                if (form.elements.skippable.checked) {
                    const invoke = readValue('invoke');
                    Object.assign(group, {
                        skippable: true, skip_mode: 'personal', skip_after: Number(readValue('skip_after')),
                        skip_to: readValue('skip_to'), invoke, awards: readValue('awards')
                    });
                    if (invoke === 'timer') group.invoke_after = Number(readValue('invoke_after'));
                    if (invoke === 'interact') group.tag = readValue('tag');
                    if (invoke === 'enter_area') {
                        const picker = form.querySelector('[data-position-picker]');
                        const { x, y } = core.PositionPicker.getValue(picker);
                        group.area = { x, y, radius: Number(readValue('radius')) };
                    }
                }
                this.dialog.close();
                edit.renderAll();
                edit.dirty.markDirty();
            };
            this.dialog.querySelector('[data-cutscene-ungroup]').onclick = () => {
                const remaining = edit.scenarioData.editor_data.groups.filter(item => item.id !== group.id);
                if (scope) {
                    const destination = remaining.find(item => item.event_key === scope);
                    if (destination) destination.steps.push(...group.steps);
                    else remaining.push({ id: edit.generateUUID(), name: edit.scenarioEvents[scope], steps: [...group.steps], event_key: scope });
                }
                edit.scenarioData.editor_data.groups = remaining;
                this.dialog.close();
                edit.renderAll();
                edit.dirty.markDirty();
            };
            this.dialog.showModal();
        }

        renderTimeline() {
            const edit = this.editor;
            const payload = edit.buildScenarioContent();
            const scopes = [['', payload], ...Object.entries(payload).filter(([key, block]) => key.startsWith('on_') && Array.isArray(block?.steps))];
            const selector = this.timeline.querySelector('select');
            if (!scopes.some(([scope]) => scope === this.scope)) this.scope = scopes[0][0];
            selector.replaceChildren(...scopes.map(([scope]) => new Option(scope || 'Основной сценарий', scope)));
            selector.value = this.scope;
            selector.onchange = () => {
                this.scope = selector.value;
                this.skipped.clear();
                this.stop();
                this.renderTimeline();
            };
            const block = scopes.find(([scope]) => scope === this.scope)?.[1];
            const groups = block.groups || [];
            const authoredSteps = block.steps || [];
            const duration = estimate(block);
            const linear = [];
            const visited = new Set();
            let index = 0;
            while (index >= 0 && index < authoredSteps.length && !visited.has(index)) {
                visited.add(index);
                const step = authoredSteps[index];
                const skipped = groups.find(group => this.skipped.has(group.id) && group.steps.includes(step.id));
                if (skipped) index = authoredSteps.findIndex(item => item.id === skipped.skip_to);
                else { linear.push(step); index++; }
            }
            const { rows, steps, elapsed } = estimate({ steps: linear });
            this.timeline.querySelector('output').textContent = `Расчётное время ${format(elapsed)}`;
            const trackHost = this.timeline.querySelector('[data-cutscene-tracks]');
            trackHost.replaceChildren();
            const addTrack = label => {
                const row = document.createElement('div');
                row.className = 'sc-track';
                const title = document.createElement('span');
                title.textContent = label;
                const track = document.createElement('div');
                track.className = 'sc-track-content';
                row.append(title, track);
                trackHost.append(row);
                return track;
            };
            const place = (node, start, length) => {
                node.style.left = `${start / Math.max(elapsed, 0.02) * 100}%`;
                node.style.width = `${length / Math.max(elapsed, 0.02) * 100}%`;
            };
            const chapterTrack = addTrack('Группы');
            const previewGroups = this.timeline.querySelector('[data-cutscene-preview-groups]');
            previewGroups.replaceChildren();
            for (const group of mergeGroups(block)) {
                const spans = group.steps.map(id => steps.get(id)).filter(Boolean);
                if (spans.length) {
                    const bar = document.createElement('span');
                    bar.className = 'sc-group-span';
                    bar.textContent = group.name;
                    place(bar, spans[0].start, spans.at(-1).end - spans[0].start);
                    chapterTrack.append(bar);
                }
                if (!group.skippable) continue;
                const button = document.createElement('button');
                button.type = 'button';
                button.className = 'editor-btn editor-btn-secondary';
                const skipped = this.skipped.has(group.id);
                button.textContent = skipped ? `Вернуть «${group.name}»` : `Пропустить «${group.name}»`;
                const rawSpans = group.steps.map(id => duration.steps.get(id)).filter(Boolean);
                button.disabled = !skipped && (!spans.length || (rawSpans.at(-1)?.end ?? 0) - (rawSpans[0]?.start ?? 0) <= (group.skip_after ?? 3));
                button.onclick = () => {
                    if (skipped) this.skipped.delete(group.id);
                    else this.skipped.add(group.id);
                    this.stop();
                    this.renderTimeline();
                };
                previewGroups.append(button);
            }
            for (const [lane, label] of lanes) {
                const track = addTrack(label);
                for (const row of rows.filter(row => row.lane === lane)) {
                    const { step, component } = row;
                    const marker = document.createElement('button');
                    marker.type = 'button';
                    marker.className = 'sc-timeline-marker';
                    marker.textContent = component?.id || component?.text || component?.tag || step.id;
                    marker.title = `${step.id} · ${format(row.offset)}`;
                    marker.setAttribute('aria-label', marker.title + ' · ' + marker.textContent);
                    marker.classList.toggle('sc-cutscene-invalid', this.diagnostics.some(issue => issue.step_id === step.id));
                    place(marker, row.start, row.length);
                    const original = edit.findStep(step.id)?.components?.[row.index];
                    const jump = () => {
                        if (component?.type === 'sound') this.listen(component.id);
                        else this.focusStep(step.id);
                    };
                    marker.onclick = jump;
                    if (original) {
                        marker.draggable = true;
                        marker.ondragstart = event => {
                            this.drag = { row, original, elapsed };
                            event.dataTransfer.setData('text/plain', step.id);
                            event.dataTransfer.effectAllowed = 'move';
                        };
                        marker.ondragend = () => { this.drag = null; };
                        marker.onkeydown = event => {
                            if (!['ArrowLeft', 'ArrowRight'].includes(event.key)) return;
                            event.preventDefault();
                            original.at = quantize(seconds(original.at) + (event.key === 'ArrowLeft' ? -0.02 : 0.02));
                            edit.dirty.markDirty();
                            const key = Array.from(trackHost.querySelectorAll('.sc-timeline-marker')).indexOf(marker);
                            this.renderTimeline();
                            trackHost.querySelectorAll('.sc-timeline-marker')[key]?.focus();
                        };
                    }
                    track.append(marker);
                }
                track.ondragover = event => { if (this.drag?.row.lane === lane) event.preventDefault(); };
                track.ondrop = event => {
                    if (this.drag?.row.lane !== lane) return;
                    event.preventDefault();
                    const { row, original } = this.drag;
                    const rect = track.getBoundingClientRect();
                    original.at = quantize((event.clientX - rect.left) / rect.width * elapsed - steps.get(row.step.id).start);
                    edit.dirty.markDirty();
                    this.drag = null;
                    this.renderTimeline();
                };
            }
            this.timeline.querySelector('[data-cutscene-play]').onclick = () => {
                this.stop();
                this.timers = rows.filter(row => row.lane === 'sound' || row.lane === 'message').map(row =>
                    setTimeout(() => {
                        if (row.lane === 'sound') this.listen(row.component.id);
                        else this.timeline.querySelector('[data-cutscene-caption]').textContent = row.component.text || '';
                    }, row.start * 1000));
            };
            this.timeline.querySelector('[data-cutscene-stop]').onclick = () => this.stop();
        }

        stop() {
            for (const timer of this.timers || []) clearTimeout(timer);
            this.timers = [];
            this.sound.pause();
            this.timeline.querySelector('[data-cutscene-caption]').textContent = '';
        }

        focusStep(id) {
            this.timeline.close();
            const edit = this.editor;
            if (edit.viewMode === 'graph') edit.blueprint?.focusStep?.(id);
            else document.getElementById(`step-card-${id}`)?.scrollIntoView({ block: 'center' });
        }

        showIssues(errors, warnings) {
            const payload = this.editor.buildScenarioContent();
            const locate = issue => {
                if (issue.step_id) return issue;
                const path = /^content(?:\.(on_[^.]+))?\.steps(?:\[(\d+)\]|\.(\d+))/.exec(issue.field || '');
                if (!path) return issue;
                const block = path[1] ? payload[path[1]] : payload;
                return { ...issue, step_id: block?.steps?.[Number(path[2] ?? path[3])]?.id };
            };
            errors = errors.map(locate);
            warnings = warnings.map(locate);
            this.diagnostics = [...errors, ...warnings];
            const list = this.report.querySelector('ul');
            list.replaceChildren();
            for (const [issues, prefix] of [[errors, 'Ошибка'], [warnings, 'Предупреждение']]) {
                for (const issue of issues) {
                    const row = document.createElement('li');
                    const label = `${prefix} · ${issue.message}`;
                    if (issue.step_id) {
                        const link = document.createElement('button');
                        link.type = 'button';
                        link.textContent = issue.step_id;
                        link.onclick = () => this.focusStep(issue.step_id);
                        row.append(link, document.createTextNode(` ${label}`));
                    } else row.textContent = label;
                    list.append(row);
                }
            }
            this.report.hidden = !this.diagnostics.length;
            this.highlight();
        }

        highlight() {
            for (const node of document.querySelectorAll('.sc-cutscene-invalid')) node.classList.remove('sc-cutscene-invalid');
            for (const issue of this.diagnostics) {
                if (!issue.step_id) continue;
                document.getElementById(`step-card-${issue.step_id}`)?.classList.add('sc-cutscene-invalid');
                this.editor.blueprint?.nodeEls?.get(issue.step_id)?.classList.add('sc-cutscene-invalid');
            }
        }
    }

    core.ScenarioCutscenes = { CutsceneEditor, runtimeGroups, mergeGroups, estimate, settings };
})();

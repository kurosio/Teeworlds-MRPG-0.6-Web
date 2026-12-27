(() => {
    const core = window.EditorCore = window.EditorCore || {};
    const settings = ['skippable', 'skip_mode', 'skip_after', 'skip_to', 'invoke', 'awards', 'area', 'tag', 'invoke_after'];
    const audioUrl = 'api/scenario-sounds.php';
    const seconds = value => typeof value === 'number' && Number.isFinite(value) ? Math.max(0, value) : 0;
    const quantize = value => Math.round(seconds(value) * 50) / 50;
    const lanes = new Map([
        ['camera', 'Camera'], ['message', 'Messages'], ['sound', 'Sound'], ['actor', 'Actors'], ['wait', 'Pause']
    ]);
    const laneFor = type => type?.startsWith('actor_') ? 'actor' : type === 'follow_camera' ? 'camera' : type;
    const format = value => `${Number(value.toFixed(2))} s`;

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
                if (component.type === 'camera')
                    length = Math.max(length, quantize(component.keys?.at(-1)?.t));
                if (component.type === 'choice' && component.mode === 'vote')
                    length = Math.max(length, quantize(component.timeout));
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

    const eases = {
        linear: t => t,
        ease_in: t => t * t,
        ease_out: t => t * (2 - t),
        ease_in_out: t => t * t * (3 - 2 * t)
    };

    function cameraError(camera) {
        const bounded = value => Number.isFinite(value) && value >= 0 && value <= 86400;
        if (camera.mode !== undefined && !['track', 'legacy'].includes(camera.mode))
            return ['mode', 'Choose a camera mode.'];
        if (!bounded(camera.restore_seconds ?? 0.5))
            return ['restore_seconds', 'Specify the return time in seconds.'];
        if (camera.mode === 'legacy' && camera.keys === undefined) return null;
        if (!Array.isArray(camera.keys) || !camera.keys.length || camera.keys.length > 128)
            return ['keys', 'Add between 1 and 128 keys.'];
        let last = -1;
        for (const [i, key] of camera.keys.entries()) {
            if (!bounded(key?.t) || key.t <= last)
                return [`keys.${i}.t`, 'A key time must be greater than the previous key time.'];
            if (!Number.isFinite(key.pos?.x) || !Number.isFinite(key.pos?.y))
                return [`keys.${i}.pos`, 'Specify the key coordinates.'];
            if (!Object.hasOwn(eases, key.ease ?? 'linear'))
                return [`keys.${i}.ease`, 'Choose an interpolation method.'];
            last = key.t;
        }
        return null;
    }

    function cameraPosition(keys, time) {
        const next = keys.findIndex(key => key.t > time);
        if (next === 0) return keys[0].pos;
        if (next < 0) return keys.at(-1).pos;
        const from = keys[next - 1];
        const to = keys[next];
        const amount = (eases[to.ease] || eases.linear)((time - from.t) / (to.t - from.t));
        return { x: from.pos.x + (to.pos.x - from.pos.x) * amount, y: from.pos.y + (to.pos.y - from.pos.y) * amount };
    }

    const TIME_EPSILON = 0.02;

    function cameraSortKeys(keys) {
        return [...keys].sort((a, b) => a.t - b.t);
    }

    function clampTimeBetween(previousT, nextT, time) {
        if (!Number.isFinite(time)) return null;
        const low = previousT === undefined ? 0 : previousT + TIME_EPSILON;
        const high = nextT === undefined ? Infinity : nextT - TIME_EPSILON;
        if (high < low) return null;
        let value = quantize(Math.max(low, Math.min(high, time)));
        if (value < low) value = low;
        if (nextT !== undefined && value >= nextT) value = nextT - TIME_EPSILON;
        if (previousT !== undefined && value <= previousT) value = previousT + TIME_EPSILON;
        return value;
    }

    // Время существующего ключа с сохранением строгого возрастания соседей.
    function cameraClampTime(keys, index, time) {
        return clampTimeBetween(keys[index - 1]?.t, keys[index + 1]?.t, time);
    }

    // Новый ключ на сегмент между keys[index] и keys[index + 1] в точке pos
    // (координаты в пространстве хранения ключей), время — по доле сегмента.
    function cameraInsertKey(keys, segmentIndex, pos, ease) {
        const from = keys[segmentIndex];
        const to = keys[segmentIndex + 1];
        if (!from || !to || keys.length >= 128) return null;
        const dx = to.pos.x - from.pos.x;
        const dy = to.pos.y - from.pos.y;
        const lengthSq = dx * dx + dy * dy;
        const fraction = lengthSq
            ? Math.min(1, Math.max(0, ((pos.x - from.pos.x) * dx + (pos.y - from.pos.y) * dy) / lengthSq))
            : 0.5;
        const t = clampTimeBetween(from.t, to.t, from.t + (to.t - from.t) * fraction);
        if (t === null) return null;
        const key = { pos: { x: Math.round(pos.x), y: Math.round(pos.y) }, t, ease: ease ?? to.ease ?? 'linear' };
        keys.splice(segmentIndex + 1, 0, key);
        return key;
    }

    // Новый ключ в произвольное время (например, по предпросмотру): позиция
    // вставки — по возрастанию t, время клампится между соседями.
    function cameraAddAtTime(keys, time, pos) {
        if (keys.length >= 128) return null;
        const index = keys.findIndex(key => key.t > time);
        const at = index === -1 ? keys.length : index;
        const t = clampTimeBetween(keys[at - 1]?.t, keys[at]?.t, time);
        if (t === null) return null;
        const key = { pos: { x: Math.round(pos.x), y: Math.round(pos.y) }, t, ease: 'linear' };
        keys.splice(at, 0, key);
        return key;
    }

    function cameraDuplicateKey(keys, index) {
        const source = keys[index];
        if (!source || keys.length >= 128) return null;
        const next = keys[index + 1];
        const preferred = next ? source.t + (next.t - source.t) / 2 : source.t + 1;
        const t = clampTimeBetween(source.t, next?.t, preferred);
        if (t === null) return null;
        const copy = { pos: { ...source.pos }, t, ease: source.ease ?? 'linear' };
        keys.splice(index + 1, 0, copy);
        return copy;
    }

    const reversedEases = { linear: 'linear', ease_in: 'ease_out', ease_out: 'ease_in', ease_in_out: 'ease_in_out' };

    // Разворот трека во времени: сегмент идёт назад, его easing — зеркальный
    // (ease_in <-> ease_out на входящем ключе развёрнутого сегмента).
    function cameraReversed(keys) {
        const last = keys.at(-1)?.t ?? 0;
        return keys.map((key, index) => ({
            pos: { ...key.pos },
            t: quantize(last - key.t),
            ease: index === keys.length - 1 ? 'linear' : (reversedEases[keys[index + 1].ease ?? 'linear'] ?? 'linear')
        })).reverse();
    }

    function mapTransform(shot) {
        const { x0, y0, x1, y1 } = shot.viewport;
        const { map_origin_img_x: left, map_origin_img_y: top, map_draw_width_px: width, map_draw_height_px: height } = shot.coordinate_mapping;
        return {
            toImage: ({ x, y }) => ({ x: left + (x - x0) * width / (x1 - x0), y: top + (y - y0) * height / (y1 - y0) }),
            toWorld: ({ x, y }) => ({
                x: Math.round(x0 + Math.max(0, Math.min(1, (x - left) / width)) * (x1 - x0)),
                y: Math.round(y0 + Math.max(0, Math.min(1, (y - top) / height)) * (y1 - y0))
            })
        };
    }

    class CutsceneEditor {
        constructor(editor) {
            this.editor = editor;
            this.skipped = new Set();
            this.diagnostics = [];
            this.sound = new Audio();
            this.sound.onerror = () => editor.showToast('Sound is unavailable.', 'error');
            this.dialog = document.getElementById('sc-cutscene-dialog');
            this.timeline = document.getElementById('sc-cutscene-timeline');
            this.report = document.getElementById('sc-cutscene-report');
            this.timeline.addEventListener('close', () => this.stop());
            document.getElementById('sc-open-timeline').onclick = () => {
                this.skipped.clear();
                this.renderTimeline();
                this.timeline.showModal();
            };
            core.Http.json(audioUrl).then(response => {
                const ids = response.data;
                if (Array.isArray(ids)) core.schemas.componentSchemas.sound.fields.id.ui.options = ['', ...ids];
            }).catch(() => {});
        }

        listen(id) {
            if (!id) return;
            this.sound.src = `${audioUrl}?id=${encodeURIComponent(id)}`;
            this.sound.play().catch(() => this.editor.showToast('Failed to play the sound.', 'error'));
        }

        bindChoicePreview(body) {
            const panel = body.querySelector('[data-choice-preview]');
            const votes = panel.querySelector('[data-choice-votes]');
            const status = panel.querySelector('[data-choice-status]');
            const voter = panel.querySelector('[data-choice-voter]');
            const result = panel.querySelector('output');
            const ballots = new Map();
            const render = () => {
                const choice = this.editor.collectModalFormData();
                if (choice.options === undefined) return;
                const mode = choice.mode || (choice.entire_group ? 'all' : 'first');
                voter.parentElement.hidden = mode === 'first';
                status.textContent = choice.options.some(option => !option.when)
                    ? 'There is an unconditional option.' : 'Add an option without a condition.';
                votes.replaceChildren();
                const counts = choice.options.map((_, option) => [...ballots.values()].filter(vote => vote === option).length);
                choice.options.forEach((option, i) => {
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'editor-btn editor-btn-secondary';
                    const count = mode === 'vote' ? ` (${counts[i]})` : mode === 'all' ? ` (${counts[i]}/4)` : '';
                    button.textContent = `${i + 1}) ${option.label || '…'}${count}`;
                    button.onclick = () => {
                        ballots.set(Number(voter.value), i);
                        render();
                    };
                    votes.append(button);
                });
                let winner;
                const lead = Math.max(...counts);
                const leaders = counts.flatMap((count, i) => count === lead ? [i] : []);
                if (mode === 'first') winner = ballots.values().next().value;
                if (mode === 'all' && lead === 4) winner = leaders[0];
                if (mode === 'vote') {
                    if ((lead === 0 || leaders.length > 1) && choice.tie_break === 'fail_step') {
                        result.textContent = `When the timer ends → ${choice.fail_step_id || '…'}`;
                        return;
                    }
                    if (leaders.length > 1 && choice.tie_break === 'random') {
                        result.textContent = `When the timer ends: a random option of ${leaders.map(i => i + 1).join(', ')}.`;
                        return;
                    }
                    winner = leaders[0];
                }
                const option = choice.options[winner];
                result.textContent = option
                    ? `${mode === 'vote' ? 'When the timer ends: ' : ''}${option.step_id || '…'} · ${option.variable || '…'} = ${option.value}`
                    : '';
            };
            panel.querySelector('[data-choice-reset]').onclick = () => { ballots.clear(); render(); };
            body.querySelector('form').addEventListener('input', render);
            render();
        }

        actorPositions(step) {
            const edit = this.editor;
            const scope = edit.getStepEventKey(step.id);
            const payload = edit.buildScenarioContent();
            const positions = new Map();
            for (const item of (scope ? payload[scope] : payload)?.steps || []) {
                for (const component of item.components || []) {
                    if (component.type === 'actor_create' && component.tag && component.position)
                        positions.set(component.tag, component.position);
                    if (component.type === 'actor_remove') positions.delete(component.tag);
                }
                if (item.id === step.id) break;
            }
            return positions;
        }

        async openCameraMap(camera, step) {
            if (!camera.keys?.length) return;
            const edit = this.editor;
            const context = edit.modal.context;
            const dialog = document.createElement('dialog');
            dialog.className = 'editor-surface sc-cutscene-dialog sc-cutscene-timeline';
            dialog.innerHTML = `
                <h2>Camera track</h2>
                <div class="sc-cutscene-actions">
                    <label>World <select data-world class="form-input"></select></label>
                    <label>Key <select data-key class="form-input"></select></label>
                    <label>Actor <select data-actor class="form-input"></select></label>
                    <button type="button" class="editor-btn editor-btn-secondary" data-use-actor>Take actor position</button>
                </div>
                <p data-map-status role="status"></p>
                <canvas aria-label="Map and camera path" class="sc-camera-map" hidden></canvas>
                <div class="sc-camera-timeline" data-timeline aria-label="Camera keys timeline"></div>
                <div class="sc-cutscene-actions">
                    <button type="button" class="editor-btn editor-btn-secondary" data-play>Play</button>
                    <button type="button" class="editor-btn editor-btn-secondary" data-add-key>Add key at preview</button>
                    <button type="button" class="editor-btn editor-btn-secondary" data-duplicate-key>Duplicate key</button>
                    <button type="button" class="editor-btn editor-btn-secondary" data-delete-key>Delete key</button>
                    <button type="button" class="editor-btn editor-btn-secondary" data-reverse>Reverse track</button>
                </div>
                <div class="sc-cutscene-actions">
                    <label>Time, s <input data-key-time class="form-input" type="number" min="0" step="0.02"></label>
                    <label>X <input data-key-x class="form-input" type="number" step="1"></label>
                    <label>Y <input data-key-y class="form-input" type="number" step="1"></label>
                    <label>Interpolation to key <select data-key-ease class="form-input">
                        <option value="linear">Linear</option>
                        <option value="ease_in">Ease in</option>
                        <option value="ease_out">Ease out</option>
                        <option value="ease_in_out">Ease in-out</option>
                    </select></label>
                </div>
                <label>Interpolation preview <input data-preview type="range" min="0" step="0.01"> <output data-preview-time></output> <output data-coords></output></label>
                <div class="sc-cutscene-actions">
                    <button type="button" class="editor-btn editor-btn-secondary" data-cancel>Cancel</button>
                    <button type="button" class="editor-btn editor-btn-primary" data-apply>Apply points</button>
                </div>`;
            const find = selector => dialog.querySelector(selector);
            const worlds = find('[data-world]');
            const keySelect = find('[data-key]');
            const actor = find('[data-actor]');
            const actors = this.actorPositions(step);
            const anchor = actors.get(camera.follow_tag) || { x: 0, y: 0 };
            const canvas = find('canvas');
            const preview = find('[data-preview]');
            const previewTimeOut = find('[data-preview-time]');
            const coords = find('[data-coords]');
            const status = find('[data-map-status]');
            const timeline = find('[data-timeline]');
            const playButton = find('[data-play]');
            // Рабочая копия ключей: правки не трогают исходный компонент до Apply,
            // Cancel честно отбрасывает всё сделанное в диалоге.
            const keys = cameraSortKeys(camera.keys.map(key => ({ ...key, pos: { ...key.pos } })));
            let selected = keys[0];
            let previewTime = 0;
            let playing = false;
            let playFrame = null;
            let lastPlayStamp = 0;
            let drag = null;
            let suppressClick = false;
            let image, transform, controller;
            const worldPos = pos => ({ x: pos.x + anchor.x, y: pos.y + anchor.y });
            const duration = () => keys.at(-1)?.t ?? 0;
            const selectedIndex = () => keys.indexOf(selected);

            const draw = () => {
                previewTimeOut.textContent = format(previewTime);
                if (!image || !transform) return;
                const ctx = canvas.getContext('2d');
                // Рисуем фактическую траекторию (с easing по сегментам), а не ломаную по ключам.
                const total = duration();
                const samples = Math.max(1, Math.min(240, Math.ceil(total / TIME_EPSILON) || 1));
                ctx.drawImage(image, 0, 0);
                ctx.beginPath();
                for (let i = 0; i <= samples; i++) {
                    const point = transform.toImage(worldPos(cameraPosition(keys, total * i / samples)));
                    i ? ctx.lineTo(point.x, point.y) : ctx.moveTo(point.x, point.y);
                }
                ctx.lineWidth = 3;
                ctx.strokeStyle = '#7ce9ff';
                ctx.stroke();
                if (camera.follow_tag && actors.has(camera.follow_tag)) {
                    const point = transform.toImage(anchor);
                    ctx.beginPath();
                    ctx.moveTo(point.x, point.y - 8);
                    ctx.lineTo(point.x + 8, point.y);
                    ctx.lineTo(point.x, point.y + 8);
                    ctx.lineTo(point.x - 8, point.y);
                    ctx.closePath?.();
                    ctx.strokeStyle = '#fff';
                    ctx.lineWidth = 2;
                    ctx.stroke();
                }
                const current = transform.toImage(worldPos(cameraPosition(keys, previewTime)));
                for (const [i, point] of keys.entries()) {
                    const imagePoint = transform.toImage(worldPos(point.pos));
                    ctx.beginPath();
                    ctx.arc(imagePoint.x, imagePoint.y, point === selected ? 7 : 5, 0, 2 * Math.PI);
                    ctx.fillStyle = point === selected ? '#ffd465' : '#7ce9ff';
                    ctx.fill();
                    ctx.fillText?.(String(i + 1), imagePoint.x + 9, imagePoint.y - 9);
                }
                ctx.beginPath();
                ctx.arc(current.x, current.y, 5, 0, 2 * Math.PI);
                ctx.fillStyle = '#fff';
                ctx.fill();
            };

            const rebuildKeySelect = () => {
                keySelect.replaceChildren(...keys.map((point, i) =>
                    new Option(`Key ${i + 1} · ${format(point.t)}`, i)));
                keySelect.value = String(selectedIndex());
            };

            const syncControls = () => {
                find('[data-key-time]').value = selected ? String(selected.t) : '';
                find('[data-key-x]').value = selected ? String(selected.pos.x) : '';
                find('[data-key-y]').value = selected ? String(selected.pos.y) : '';
                find('[data-key-ease]').value = selected?.ease ?? 'linear';
                find('[data-delete-key]').disabled = keys.length <= 1 || !selected;
                find('[data-duplicate-key]').disabled = keys.length >= 128 || !selected;
                find('[data-add-key]').disabled = keys.length >= 128;
                find('[data-reverse]').disabled = keys.length < 2;
            };

            const renderTimeline = () => {
                timeline.replaceChildren();
                const total = duration();
                for (const [i, point] of keys.entries()) {
                    const marker = document.createElement('button');
                    marker.type = 'button';
                    marker.className = 'sc-camera-tl-key';
                    marker.dataset.keyIndex = String(i);
                    marker.style.left = `${total > 0 ? point.t / total * 100 : 0}%`;
                    marker.textContent = String(i + 1);
                    marker.title = `Key ${i + 1} · ${format(point.t)} · ${point.ease ?? 'linear'}`;
                    marker.setAttribute('aria-pressed', String(point === selected));
                    marker.setAttribute('aria-label', marker.title);
                    timeline.append(marker);
                }
            };

            const refresh = () => {
                preview.max = duration();
                if (previewTime > duration()) previewTime = duration();
                preview.value = previewTime;
                rebuildKeySelect();
                syncControls();
                renderTimeline();
                draw();
            };

            const selectKey = key => {
                selected = key;
                refresh();
            };

            // Селект мог быть выставлен программно без события change —
            // перед действиями с картой приводим выбор к его значению.
            const syncSelectionFromSelect = () => {
                const fromSelect = keys[Number(keySelect.value)];
                if (fromSelect && fromSelect !== selected) selectKey(fromSelect);
            };

            const retimeKey = (key, time, render = true) => {
                const t = cameraClampTime(keys, keys.indexOf(key), time);
                if (t === null) {
                    status.textContent = 'Key time must stay between the neighboring keys.';
                    syncControls();
                    return false;
                }
                key.t = t;
                if (render) refresh();
                else { syncControls(); draw(); }
                return true;
            };

            const setPreview = time => {
                previewTime = Math.max(0, Math.min(duration(), time));
                preview.value = previewTime;
                draw();
            };

            const stopPlay = () => {
                playing = false;
                if (playFrame !== null && window.cancelAnimationFrame) window.cancelAnimationFrame(playFrame);
                playFrame = null;
                playButton.textContent = 'Play';
            };

            const load = async () => {
                controller?.abort();
                controller = new AbortController();
                const { signal } = controller;
                image = transform = null;
                canvas.hidden = true;
                if (worlds.value === '') {
                    status.textContent = 'Choose a world.';
                    return;
                }
                status.textContent = 'Loading map…';
                try {
                    const query = new URLSearchParams({ action: 'map_screenshot', world: worlds.value, mode: 'visual', show_grid: '0' });
                    // Рендер большой карты медленнее обычных ответов API — таймаут Http по умолчанию мал.
                    const response = await core.Http.json(`api/ai.php?${query}`, { signal, timeout: 60000 });
                    const shot = response.data?.screenshot;
                    if (!response.ok || !shot?.data_uri?.startsWith('data:image/png;base64,'))
                        throw new Error('map');
                    const nextImage = new Image();
                    nextImage.src = shot.data_uri;
                    await nextImage.decode();
                    if (signal.aborted) return;
                    image = nextImage;
                    transform = mapTransform(shot);
                    canvas.width = shot.width_px;
                    canvas.height = shot.height_px;
                    canvas.hidden = false;
                    status.textContent = 'Click the map to move the selected key.';
                    if (camera.follow_tag) status.textContent += ' Showing the initial actor position for tracking.';
                    status.textContent += ' Drag keys to move them; click the path to insert a key.';
                    draw();
                } catch {
                    if (!signal.aborted) status.textContent = 'Map unavailable. Coordinates can be set in the key form.';
                }
            };

            const imagePoint = event => {
                const rect = canvas.getBoundingClientRect();
                return {
                    x: (event.clientX - rect.left) * canvas.width / rect.width,
                    y: (event.clientY - rect.top) * canvas.height / rect.height
                };
            };
            const nearestKeyAt = point => {
                let best = -1;
                let bestDistance = Infinity;
                keys.forEach((key, i) => {
                    const imageKey = transform.toImage(worldPos(key.pos));
                    const distance = Math.hypot(imageKey.x - point.x, imageKey.y - point.y);
                    if (distance < bestDistance) { bestDistance = distance; best = i; }
                });
                return bestDistance <= 10 ? best : -1;
            };
            const nearestSegmentAt = point => {
                let best = null;
                for (let i = 0; i + 1 < keys.length; i++) {
                    const a = transform.toImage(worldPos(keys[i].pos));
                    const b = transform.toImage(worldPos(keys[i + 1].pos));
                    const dx = b.x - a.x;
                    const dy = b.y - a.y;
                    const lengthSq = dx * dx + dy * dy;
                    const fraction = lengthSq ? Math.min(1, Math.max(0, ((point.x - a.x) * dx + (point.y - a.y) * dy) / lengthSq)) : 0;
                    const distance = Math.hypot(a.x + dx * fraction - point.x, a.y + dy * fraction - point.y);
                    if (distance <= 6 && (!best || distance < best.distance)) {
                        best = {
                            index: i,
                            distance,
                            pos: {
                                x: keys[i].pos.x + (keys[i + 1].pos.x - keys[i].pos.x) * fraction,
                                y: keys[i].pos.y + (keys[i + 1].pos.y - keys[i].pos.y) * fraction
                            }
                        };
                    }
                }
                return best;
            };
            const moveKeyToWorld = (key, world) => {
                key.pos = { x: world.x - anchor.x, y: world.y - anchor.y };
                syncControls();
                draw();
            };

            canvas.addEventListener('pointerdown', event => {
                if (!transform) return;
                syncSelectionFromSelect();
                const point = imagePoint(event);
                const keyIndex = nearestKeyAt(point);
                if (keyIndex >= 0) {
                    selectKey(keys[keyIndex]);
                    drag = { type: 'key', key: selected };
                    suppressClick = true;
                    canvas.setPointerCapture?.(event.pointerId);
                    return;
                }
                const segment = nearestSegmentAt(point);
                if (segment) {
                    const inserted = cameraInsertKey(keys, segment.index, segment.pos);
                    if (inserted) {
                        suppressClick = true;
                        selectKey(inserted);
                        drag = { type: 'key', key: inserted };
                        canvas.setPointerCapture?.(event.pointerId);
                    }
                }
            });
            canvas.addEventListener('pointermove', event => {
                if (!transform) return;
                const world = transform.toWorld(imagePoint(event));
                coords.textContent = `${world.x}, ${world.y}`;
                if (drag?.type === 'key') moveKeyToWorld(drag.key, world);
            });
            canvas.addEventListener('pointerup', () => { drag = null; });
            canvas.addEventListener('click', event => {
                if (!transform) return;
                if (suppressClick) { suppressClick = false; return; }
                syncSelectionFromSelect();
                if (selected) moveKeyToWorld(selected, transform.toWorld(imagePoint(event)));
            });

            timeline.addEventListener('pointerdown', event => {
                const rect = timeline.getBoundingClientRect();
                const marker = event.target.closest?.('[data-key-index]');
                if (!marker) {
                    setPreview(duration() * Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)));
                    return;
                }
                const key = keys[Number(marker.dataset.keyIndex)];
                if (!key) return;
                selectKey(key);
                drag = { type: 'time', key, startX: event.clientX, startT: key.t, startDuration: duration(), width: rect.width };
                timeline.setPointerCapture?.(event.pointerId);
                event.preventDefault();
            });
            timeline.addEventListener('pointermove', event => {
                if (drag?.type !== 'time') return;
                const shift = (event.clientX - drag.startX) / drag.width * drag.startDuration;
                retimeKey(drag.key, drag.startT + shift, false);
                const marker = timeline.querySelector(`[data-key-index="${selectedIndex()}"]`);
                if (marker) marker.style.left = `${drag.startDuration > 0 ? drag.key.t / drag.startDuration * 100 : 0}%`;
            });
            timeline.addEventListener('pointerup', () => {
                if (drag?.type === 'time') { drag = null; refresh(); }
            });
            timeline.addEventListener('keydown', event => {
                const marker = event.target.closest?.('[data-key-index]');
                if (!marker || !selected) return;
                if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                    event.preventDefault();
                    const delta = (event.shiftKey ? 0.5 : TIME_EPSILON) * (event.key === 'ArrowRight' ? 1 : -1);
                    if (retimeKey(selected, selected.t + delta)) {
                        timeline.querySelector(`[data-key-index="${selectedIndex()}"]`)?.focus();
                    }
                } else if (event.key === 'Delete' || event.key === 'Backspace') {
                    event.preventDefault();
                    find('[data-delete-key]').click();
                }
            });

            keySelect.onchange = () => selectKey(keys[Number(keySelect.value)]);
            preview.oninput = () => {
                stopPlay();
                previewTime = Number(preview.value);
                draw();
            };
            playButton.onclick = () => {
                if (playing) { stopPlay(); return; }
                if (duration() <= 0) return;
                playing = true;
                playButton.textContent = 'Pause';
                lastPlayStamp = performance.now();
                const frame = stamp => {
                    if (!playing) return;
                    const elapsed = (stamp - lastPlayStamp) / 1000;
                    lastPlayStamp = stamp;
                    const next = previewTime + elapsed;
                    setPreview(next > duration() ? 0 : next);
                    playFrame = (window.requestAnimationFrame || (callback => setTimeout(() => callback(performance.now()), 16)))(frame);
                };
                playFrame = (window.requestAnimationFrame || (callback => setTimeout(() => callback(performance.now()), 16)))(frame);
            };
            find('[data-key-time]').onchange = event => {
                if (selected) retimeKey(selected, Number(event.target.value));
            };
            find('[data-key-x]').onchange = event => {
                const value = Number(event.target.value);
                if (selected && Number.isFinite(value)) { selected.pos.x = value; draw(); }
                else syncControls();
            };
            find('[data-key-y]').onchange = event => {
                const value = Number(event.target.value);
                if (selected && Number.isFinite(value)) { selected.pos.y = value; draw(); }
                else syncControls();
            };
            find('[data-key-ease]').onchange = event => {
                if (!selected) return;
                selected.ease = event.target.value;
                renderTimeline();
                draw();
            };
            find('[data-add-key]').onclick = () => {
                const inserted = cameraAddAtTime(keys, previewTime, cameraPosition(keys, previewTime));
                if (inserted) selectKey(inserted);
                else status.textContent = 'Key time must stay between the neighboring keys.';
            };
            find('[data-duplicate-key]').onclick = () => {
                const copy = cameraDuplicateKey(keys, selectedIndex());
                if (copy) selectKey(copy);
                else status.textContent = 'Key time must stay between the neighboring keys.';
            };
            find('[data-delete-key]').onclick = () => {
                if (keys.length <= 1) return;
                const index = selectedIndex();
                keys.splice(index, 1);
                selectKey(keys[Math.min(index, keys.length - 1)]);
            };
            find('[data-reverse]').onclick = () => {
                const index = selectedIndex();
                keys.splice(0, keys.length, ...cameraReversed(keys));
                selectKey(keys[Math.min(index, keys.length - 1)]);
            };
            worlds.onchange = () => {
                core.MapWorlds.rememberWorld(worlds.value);
                load();
            };
            find('[data-use-actor]').disabled = !actors.size;
            find('[data-use-actor]').onclick = () => {
                const position = actors.get(actor.value);
                if (position && selected) moveKeyToWorld(selected, position);
            };
            find('[data-cancel]').onclick = () => dialog.close();
            find('[data-apply]').onclick = () => {
                camera.keys = cameraSortKeys(keys);
                if (edit.modal.context === context) {
                    context.data = camera;
                    edit.renderModalForm(camera, step);
                }
                dialog.close();
            };
            dialog.addEventListener('close', () => { controller?.abort(); stopPlay(); dialog.remove(); });
            document.body.append(dialog);
            dialog.showModal();
            for (const tag of actors.keys()) actor.add(new Option(tag, tag));
            refresh();
            const available = await core.MapWorlds.list();
            if (!dialog.open) return;
            const world = edit.embed.worldId ?? core.MapWorlds.rememberedWorld();
            worlds.add(new Option('Choose a world', ''));
            for (const option of available) worlds.add(new Option(option.name || String(option.id), option.id));
            if (world !== null && world !== undefined && !available.some(option => option.id === world))
                worlds.add(new Option(String(world), world));
            worlds.value = world ?? '';
            worlds.disabled = Number.isSafeInteger(edit.embed.worldId) && edit.embed.worldId >= 0;
            load();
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
                <label><input type="checkbox" name="skippable" ${group.skippable ? 'checked' : ''}> Can be skipped</label>
                <fieldset class="sc-cutscene-fields" ${group.skippable ? '' : 'hidden'}>
                    <label>Mode<select name="skip_mode">${options([
                        ['personal', 'Personal'], ['vote', 'Voting']
                    ], group.skip_mode ?? 'personal')}</select></label>
                    <p data-skip-vote>Skipping needs a majority of active participants. Change your vote with /skip and /skip no.</p>
                    <label>After, s<input type="number" name="skip_after" required min="0" max="86400" step="any" value="${seconds(group.skip_after ?? 3)}"></label>
                    <label>Continue from step<select name="skip_to">${options([
                        ['::end', 'Finish the scenario'], ...targets.map(step => [step.id, step.id])
                    ], group.skip_to ?? next)}</select></label>
                    <label>Invoke<select name="invoke">${options([
                        ['immediately', 'Immediately'], ['enter_area', 'Enter area'], ['timer', 'Timer'],
                        ['interact', 'Actor interaction'], ['event', 'Scenario event']
                    ], group.invoke ?? 'immediately')}</select></label>
                    <label>Rewards<select name="awards">${options([['none', 'Do not award'], ['grant', 'Award']], group.awards ?? 'none')}</select></label>
                    <label data-invoke="timer">Wait, s<input type="number" name="invoke_after" min="0" max="86400" step="any" value="${seconds(group.invoke_after ?? 3)}"></label>
                    <label data-invoke="interact">Actor<select name="tag">${options([['', 'Choose an actor'], ...tags.map(tag => [tag, tag])], group.tag || '')}</select></label>
                    <p data-invoke="interact">The player invokes the scene with /scene_interact near the actor.</p>
                    <p data-invoke="event">Add an event that jumps to the first step of the group.</p>
                    <div data-invoke="enter_area" data-cutscene-area>
                        ${core.FieldRenderer.renderField({
                            path: 'point', field: { label: 'Area center', type: 'vec2', default: { x: 0, y: 0 }, ui: { step: 0.01 } },
                            data: { point: group.area || { x: 0, y: 0 } }, options: core.defaults.getFieldRenderOptions()
                        })}
                        <label>Radius<input type="number" name="radius" min="1" max="32768" step="any" value="${seconds(group.area?.radius ?? 128)}"></label>
                    </div>
                </fieldset>`;
            if (Number.isSafeInteger(edit.embed.worldId)) form.dataset.mapWorldId = String(edit.embed.worldId);
            const update = () => {
                form.querySelector('fieldset').hidden = !form.elements.skippable.checked;
                form.querySelector('fieldset').disabled = !form.elements.skippable.checked;
                form.querySelector('[data-skip-vote]').hidden = readValue('skip_mode') !== 'vote';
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
                        skippable: true, skip_mode: readValue('skip_mode'), skip_after: Number(readValue('skip_after')),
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
            selector.replaceChildren(...scopes.map(([scope]) => new Option(scope || 'Main scenario', scope)));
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
            this.timeline.querySelector('output').textContent = `Estimated time ${format(elapsed)}`;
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
            const chapterTrack = addTrack('Groups');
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
                button.textContent = skipped ? `Restore "${group.name}"` : `Skip "${group.name}"`;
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
                    if (component?.type === 'camera' && Array.isArray(component.keys) && component.keys.length > 1) {
                        for (const [keyIndex, cameraKey] of component.keys.entries()) {
                            const tick = document.createElement('span');
                            tick.className = 'sc-camera-keytick';
                            tick.style.left = `${Math.min(100, Math.max(0, cameraKey.t / Math.max(row.length, 0.02) * 100))}%`;
                            tick.title = `Key ${keyIndex + 1} · ${format(cameraKey.t)}`;
                            marker.append(tick);
                        }
                    }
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
            for (const [issues, prefix] of [[errors, 'Error'], [warnings, 'Warning']]) {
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

    core.ScenarioCutscenes = { CutsceneEditor, runtimeGroups, mergeGroups, estimate, settings, cameraError, cameraPosition, mapTransform, cameraSortKeys, cameraClampTime, cameraInsertKey, cameraAddAtTime, cameraDuplicateKey, cameraReversed };
})();

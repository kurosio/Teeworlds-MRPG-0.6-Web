(() => {
  const namespace = (window.EditorCore = window.EditorCore || {});
  if (namespace.MapOptimizer) return;
  const Page = namespace.Page;
  const API = 'api/map-optimizer.php';
  const $ = (id) => document.getElementById(id);
  const t = (key, args) => Page.t(key, args);
  const number = (value) => { if (value === null || value === undefined || value === '' || typeof value === 'boolean') return null; const n = Number(value); return Number.isFinite(n) ? n : null; };
  const formatNumber = (value) => {
    try { return new Intl.NumberFormat(Page.locale()).format(value); } catch { return String(value); }
  };
  const formatBytes = (value) => {
    const size = number(value);
    if (size === null || size < 0) return '—';
    if (size < 1024) return t('{0} B', [formatNumber(size)]);
    const units = ['KiB', 'MiB', 'GiB'];
    let scaled = size / 1024;
    let unit = 0;
    while (scaled >= 1024 && unit < units.length - 1) { scaled /= 1024; unit++; }
    let label;
    try { label = new Intl.NumberFormat(Page.locale(), { maximumFractionDigits: 2 }).format(scaled); } catch { label = String(Math.round(scaled * 100) / 100); }
    return `${label} ${units[unit]}`;
  };
  const exactBytes = (value) => number(value) === null ? '—' : t('{0} bytes', [formatNumber(value)]);
  const key = (id) => `map-optimizer:job:${id}`;
  const stored = (id) => { try { return sessionStorage.getItem(key(id)) || ''; } catch { return ''; } };
  const remember = (id, token) => { try { if (token) sessionStorage.setItem(key(id), token); else sessionStorage.removeItem(key(id)); } catch { /* private mode */ } };
  const storedWorld = () => { try { return sessionStorage.getItem('map-optimizer:world') || ''; } catch { return ''; } };
  const rememberWorld = (id) => { try { if (id !== '') sessionStorage.setItem('map-optimizer:world', id); } catch { /* private mode */ } };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const request = (action, options = {}) => Page.api(API, action, options);
  const post = (action, body) => request(action, { method: 'POST', body, timeout: 180000 });
  const node = (tag, className, text) => { const el = document.createElement(tag); if (className) el.className = className; if (text != null) el.textContent = text; return el; };

  const state = { worlds: [], selected: '', map: null, job: null, busy: false, loading: false, phase: '', message: '', messageKind: '', mapSequence: 0, controller: null, driveId: 0, cancelToken: '', resumeAfterCancelFailure: false, preview: null, previewMode: 'original', previewKey: '', previewStatus: '', previewStatusKind: '' };

  function setMessage(message = '', kind = '') { state.message = message; state.messageKind = kind; }
  function selectedWorld() { return state.worlds.find((world) => String(world.id) === state.selected) || null; }
  function isBusy() { return state.busy || ['starting', 'applying', 'cancelling'].includes(state.phase); }
  function hasOptimizedPreview() { return state.job?.status === 'ready' ? state.job.preview !== false && number(state.job.result?.saved) > 0 : state.job?.status === 'done' && !!state.job.result?.changed && number(state.job.result?.saved) > 0; }
  function notify(message, kind = 'error') { setMessage(message, kind); if (kind === 'error') Page.toast?.(message, 'error'); }

  function renderWorlds() {
    const select = $('world');
    select.replaceChildren();
    const placeholder = node('option', '', t('Choose a map from worlds')); placeholder.value = ''; select.appendChild(placeholder);
    state.worlds.forEach((world) => {
      const option = document.createElement('option');
      option.value = String(world.id);
      const name = world.name || t('World {0}', [world.id]);
      const file = world.fileName || world.path || t('No map path');
      const size = number(world.size) === null ? '' : ` (${formatBytes(world.size)})`;
      option.textContent = `#${world.id} · ${name} — ${file}${size}`;
      if (!world.path) option.disabled = true;
      select.appendChild(option);
    });
    select.value = state.selected;
    if (select.value !== state.selected) select.value = '';
  }

  function renderControls() {
    const selected = selectedWorld();
    const jobRunning = state.job?.status === 'running';
    const jobReady = state.job?.status === 'ready';
    const map = state.map || selected;
    const writable = !!(map?.writable && state.map?.sha256 && !state.map?.themeError);
    $('world').disabled = isBusy();
    $('refresh').disabled = isBusy() || state.loading;
    $('optimize').disabled = isBusy() || jobReady || !writable || state.loading;
    $('optimize').setAttribute('aria-busy', String(isBusy()));
    const label = jobRunning ? 'Resume optimization' : state.job?.status === 'failed' ? 'Retry optimization' : 'Optimize';
    $('optimize-label').textContent = t(label);
    $('optimize-label').dataset.i18n = label;
    $('decision').hidden = !jobRunning && !jobReady;
    $('apply').hidden = !jobReady;
    $('apply').disabled = !jobReady || isBusy() || state.loading || !writable || !!(state.job?.baseSha256 && state.map?.sha256 !== state.job.baseSha256);
    $('cancel').disabled = (!jobRunning && !jobReady) || state.phase === 'cancelling' || state.phase === 'applying' || state.phase === 'starting' || state.loading;
    $('decision-help').hidden = !jobReady;
    $('preview-original').disabled = state.selected === '';
    $('preview-optimized').disabled = !hasOptimizedPreview() || state.phase === 'applying' || state.phase === 'cancelling';
    const source = $('map-source');
    const sourceKey = map?.source;
    source.hidden = !sourceKey || sourceKey === 'unavailable';
    source.textContent = sourceKey === 'local' ? t('Local map') : sourceKey === 'remote' ? t('Remote · read only') : '';
    source.dataset.kind = sourceKey === 'remote' || (sourceKey === 'local' && !map?.writable) ? 'warning' : '';
    const size = number(map?.size);
    $('map-size').textContent = formatBytes(size);
    $('map-size-exact').textContent = exactBytes(size);
    $('map-size').title = exactBytes(size);
    $('external-count').textContent = number(state.map?.external) === null ? '—' : formatNumber(state.map.external);
    $('embedded-count').textContent = number(state.map?.embedded) === null ? '—' : formatNumber(state.map.embedded);
    const theme = $('map-theme');
    if (theme) { theme.hidden = !state.map?.theme; theme.textContent = state.map?.theme ? t('Applied theme: {0}', [state.map.themeName || t('Active')]) : ''; }
  }

  function renderProgress() {
    const job = state.job;
    const total = number(job?.total) ?? 0;
    const completed = number(job?.completed) ?? 0;
    let percent = 0;
    if (state.phase === 'starting') percent = 3;
    else if (state.phase === 'validating') percent = 95;
    else if (job?.status === 'done' || job?.status === 'ready' || (job?.status === 'cancelled' && job.result?.changed)) percent = 100;
    else if (job?.status === 'running' || job?.status === 'failed' || job?.status === 'cancelled') percent = Math.min(95, 5 + (total ? Math.round(85 * completed / total) : 0));
    const progress = $('progress');
    progress.value = percent; progress.setAttribute('aria-valuenow', String(percent)); progress.textContent = `${percent}%`;
    progress.dataset.state = job?.status || '';
    progress.dataset.busy = String(isBusy());
    $('progress-percent').textContent = `${percent}%`;
    let detail = t('Ready');
    if (state.phase === 'starting') detail = t('Loading map and preparing optimization…');
    else if (state.phase === 'validating') detail = t('Validating optimized map…');
    else if (state.phase === 'applying') detail = t('Applying changes…');
    else if (state.phase === 'cancelling') detail = t('Cancelling optimization…');
    else if (job?.status === 'done') detail = t('Changes applied.');
    else if (job?.status === 'ready') detail = t('Optimization complete. Ready to apply or cancel.');
    else if (job?.status === 'failed') detail = t('Optimization failed.');
    else if (job?.status === 'cancelled') detail = t('Optimization cancelled.');
    else if (job?.status === 'running') {
      const next = (job.steps || []).find((step) => step.status !== 'done');
      if (next) detail = t('Processing texture {0} of {1}: {2}', [Math.min(completed + 1, total), total, next.name || t('Unnamed texture')]);
      else detail = t('All textures processed.');
    }
    $('progress-detail').textContent = detail;
    const status = $('status');
    status.textContent = state.message || '';
    status.dataset.kind = state.messageKind;
  }

  function renderResult() {
    const result = state.job?.result;
    const panel = $('result');
    panel.hidden = !result;
    if (!result) return;
    const before = formatBytes(result.before), after = formatBytes(result.after);
    const delta = number(result.saved) ?? 0;
    const change = delta > 0 ? t('Saved {0}', [formatBytes(delta)]) : delta < 0 ? t('Map grew by {0}', [formatBytes(-delta)]) : t('No size change');
    $('result-before').textContent = before; $('result-before').title = exactBytes(result.before);
    $('result-after').textContent = after; $('result-after').title = exactBytes(result.after);
    $('result-before-exact').textContent = exactBytes(result.before); $('result-after-exact').textContent = exactBytes(result.after);
    $('result-map').textContent = `${t('Map size')}: ${before} → ${after} (${change})`;
    $('result-map').title = `${exactBytes(result.before)} → ${exactBytes(result.after)}`;
    const imagesKey = state.job?.status === 'ready' ? '{0} embedded textures to recompress.' : state.job?.status === 'cancelled' ? '{0} embedded textures were not applied.' : '{0} embedded textures recompressed.';
    $('result-images').textContent = t(imagesKey, [result.embedded]);
  }

  function renderImages() {
    const body = $('images');
    body.replaceChildren();
    if (state.loading && !state.map) { const row = node('tr'); const cell = node('td', '', t('Loading map…')); cell.colSpan = 4; row.appendChild(cell); body.appendChild(row); return; }
    const images = Array.isArray(state.map?.images) ? state.map.images : [];
    if (!images.length) { const row = node('tr'); const cell = node('td', '', state.map ? t('No textures were found in this map.') : t('Choose a map to inspect its textures.')); cell.colSpan = 4; row.appendChild(cell); body.appendChild(row); return; }
    const byOrdinal = new Map();
    (state.job?.steps || []).forEach((step) => (step.ordinals || []).forEach((ordinal) => byOrdinal.set(ordinal, step)));
    images.forEach((image) => {
      const row = node('tr');
      const step = byOrdinal.get(image.ordinal);
      const name = image.name || t('Unnamed texture');
      row.appendChild(node('td', '', name));
      row.appendChild(node('td', '', image.external ? t('External PNG') : t('Embedded')));
      const width = number(step?.width) || number(image.width) || 0;
      const height = number(step?.height) || number(image.height) || 0;
      const size = step?.compressedBefore != null && step?.compressedBytes != null && step.status === 'done' ? `${formatBytes(step.compressedBefore)} → ${formatBytes(step.compressedBytes)}`
        : image.external ? '—' : formatBytes(image.compressedBytes);
      const dimension = width && height ? `${width} × ${height}` : '';
      const sizeCell = node('td', '', [size === '—' ? '' : size, dimension].filter(Boolean).join(' · ') || '—');
      if (step?.compressedBefore != null && step?.compressedBytes != null && step.status === 'done') sizeCell.title = `${exactBytes(step.compressedBefore)} → ${exactBytes(step.compressedBytes)}`;
      else if (!image.external && number(image.compressedBytes) !== null) sizeCell.title = exactBytes(image.compressedBytes);
      row.appendChild(sizeCell);
      let label = image.external ? t('Ignored — external') : t('Embedded');
      let style = '';
      if (step?.status === 'done') {
        if (state.job?.status === 'cancelled') label = t('Discarded');
        else if (state.job?.status === 'done') label = step.changed ? t('Recompressed') : t('Already optimal');
        else label = t('Staged');
        style = state.job?.status === 'cancelled' ? '' : 'is-done';
      } else if (step?.status === 'failed') { label = t('Failed'); style = 'is-failed'; }
      else if (step?.status === 'pending' && state.job?.status === 'running') label = t('Waiting');
      const status = node('td', style, label); if (step?.error) status.title = t(step.error); row.appendChild(status);
      body.appendChild(row);
    });
  }

  function renderPreview() {
    const host = $('map-preview-host');
    if (!state.preview && namespace.MapPreview?.mount && host) {
      state.preview = namespace.MapPreview.mount(host, { translate: t, pickerPath: 'vendor/ddnet-map/picker.html' });
      host.addEventListener('map-preview:ready', () => {
        state.previewStatus = state.previewMode === 'optimized' ? 'Optimized result preview ready.' : 'Map preview ready.';
        state.previewStatusKind = '';
        $('preview-status').textContent = t(state.previewStatus); $('preview-status').dataset.kind = '';
      });
      host.addEventListener('map-preview:error', () => {
        state.previewStatus = 'Could not load the map preview.'; state.previewStatusKind = 'error';
        $('preview-status').textContent = t(state.previewStatus); $('preview-status').dataset.kind = 'error';
      });
    }
    const selected = selectedWorld();
    const optimized = state.previewMode === 'optimized' && hasOptimizedPreview();
    const active = optimized ? 'optimized' : 'original';
    $('preview-original').setAttribute('aria-pressed', String(active === 'original'));
    $('preview-optimized').setAttribute('aria-pressed', String(active === 'optimized'));
    let url = '';
    if (state.selected !== '' && selected?.path) {
      if (optimized && state.job.status === 'ready') url = `../../${API}?action=preview&token=${encodeURIComponent(state.job.token)}`;
      else url = `../../api/map.php?action=file&world=${encodeURIComponent(state.selected)}${state.map?.sha256 ? `&v=${encodeURIComponent(state.map.sha256)}` : ''}`;
    }
    const language = Page.locale?.() || 'en';
    const theme = namespace.theme?.get?.() === 'light' ? 'light' : 'dark';
    const worldName = selected?.name || (state.selected !== '' ? state.selected : '');
    const key = JSON.stringify([url, worldName, language, theme]);
    if (state.preview && key !== state.previewKey) {
      state.previewKey = key;
      state.previewStatus = url ? 'Loading map preview…' : 'Choose a map to preview.';
      state.previewStatusKind = '';
      state.preview.setMap({ url, worldName, language, theme });
    }
    if (!state.preview) state.previewStatus = 'Choose a map to preview.';
    $('preview-status').textContent = t(state.previewStatus || 'Choose a map to preview.');
    $('preview-status').dataset.kind = state.previewStatusKind;
  }

  function render() { renderControls(); renderProgress(); renderResult(); renderImages(); renderPreview(); }

  async function loadMap(worldId, { keepJob = false, autoResume = true } = {}) {
    const sequence = ++state.mapSequence;
    state.controller?.abort();
    state.controller = typeof AbortController === 'function' ? new AbortController() : null;
    const controller = state.controller;
    if (!keepJob) { state.job = null; state.phase = ''; state.map = null; state.previewMode = 'original'; }
    state.loading = true; setMessage(''); render();
    const result = await request('map', { query: { world: worldId }, timeout: 30000, signal: controller?.signal });
    if (sequence !== state.mapSequence) return;
    state.loading = false;
    if (result.ok && result.data) {
      state.map = result.data;
      const listed = state.worlds.find((world) => String(world.id) === String(worldId));
      if (listed) { listed.size = state.map.size; listed.writable = state.map.writable; listed.source = state.map.source; }
      renderWorlds();
      if (state.map.code === 'map_remote_readonly') setMessage(t('This map is read-only. Connect a writable local maps directory to optimize it.'), 'error');
      else if (state.map.code === 'map_readonly') setMessage(t('The map folder is not writable.'), 'error');
      else if (state.map.code === 'map_shared') setMessage(t('This map file is shared by multiple worlds or aliases. Optimization is disabled to protect each world.'), 'error');
      else if (state.map.themeError) setMessage(t(state.map.themeMessage || 'The map theme state is unsafe or unreadable. The map was not changed.'), 'error');
    } else if (!result.cancelled) {
      state.map = { ...(selectedWorld() || {}), sha256: '', external: null, embedded: null, images: [] };
      setMessage(t(result.error || 'Could not load the map.'), 'error');
    }
    render();
    if (keepJob || !autoResume || !state.map?.sha256) return;
    const token = stored(worldId);
    if (!token) return;
    const status = await request('status', { query: { token } });
    if (sequence !== state.mapSequence) return;
    if (status.ok && status.data?.job?.world === Number(worldId)) {
      accept(status.data.job);
      if (state.job.status === 'ready') {
        state.previewMode = 'optimized';
        if (state.job.baseSha256 && state.map?.sha256 !== state.job.baseSha256) setMessage(t('The map changed after optimization. Refresh and start again; the live map was not changed.'), 'error');
        else setMessage(t('Optimization complete. The live map has not changed; apply or cancel the result.'), 'success');
      } else if (state.job.status === 'done') setMessage(t('Changes applied. The live map was updated.'), 'success');
      else if (state.job.status === 'failed') setMessage(t(state.job.error || 'Optimization failed.'), 'error');
      render();
      if (state.job.status === 'running') await drive(state.job);
    } else if ([403, 404, 410].includes(status.status)) remember(worldId, '');
    render();
  }

  async function loadList() {
    const result = await request('list');
    if (!result.ok) { setMessage(t(result.error || 'Could not load world maps.'), 'error'); render(); return; }
    state.worlds = Array.isArray(result.data?.worlds) ? result.data.worlds : [];
    const previous = state.selected || storedWorld();
    state.selected = state.worlds.some((world) => String(world.id) === previous && world.path) ? previous : String(state.worlds.find((world) => world.path)?.id ?? '');
    renderWorlds();
    if (state.selected === '') { state.map = null; state.job = null; state.previewMode = 'original'; setMessage(t('No world map files were found.'), 'error'); render(); return; }
    rememberWorld(state.selected);
    await loadMap(state.selected);
  }

  function accept(job) {
    if (!job?.token || (job.world !== undefined && String(job.world) !== state.selected)) return;
    if (state.job?.token === job.token && ['cancelled', 'done', 'failed'].includes(state.job.status) && ['running', 'ready'].includes(job.status)) return;
    state.job = job;
    remember(state.selected, job.status === 'cancelled' ? '' : job.token);
  }

  async function recover(token, index) {
    for (let attempt = 0; attempt < 3; attempt++) {
      await wait(600);
      const result = await request('status', { query: { token } });
      if (result.ok && result.data?.job) {
        accept(result.data.job); render();
        const job = state.job?.token === token ? state.job : result.data.job;
        if (job.status !== 'running' || job.steps?.[index]?.status === 'done') return job;
      }
      if ([403, 404, 410].includes(result.status)) return null;
    }
    return state.job;
  }

  async function drive(initial) {
    if (state.busy || !initial?.token) return;
    const run = ++state.driveId, token = initial.token;
    const active = () => run === state.driveId && state.job?.token === token && state.phase !== 'cancelling';
    state.busy = true; accept(initial); setMessage(''); render();
    try {
      while (active() && state.job?.status === 'running') {
        const index = (state.job.steps || []).findIndex((step) => step.status !== 'done');
        if (index < 0) break;
        let response;
        for (let attempt = 0; attempt < 3; attempt++) {
          response = await post('step', { token, index });
          if (!active()) return;
          if (response.ok && response.data?.job) { accept(response.data.job); break; }
          if (response.status === 0 || response.code === 'job_busy') {
            const recovered = await recover(token, index);
            if (!active()) return;
            if (recovered && (recovered.status !== 'running' || recovered.steps?.[index]?.status === 'done')) { response = { ok: true, data: { job: recovered } }; break; }
          } else break;
        }
        if (!response?.ok) {
          const latest = await request('status', { query: { token } });
          if (!active()) return;
          if (latest.ok && latest.data?.job) accept(latest.data.job);
          throw new Error(response?.error || t('Could not process the texture.'));
        }
        if (response.data?.job) accept(response.data.job);
        render();
        if (state.job?.status === 'failed') throw new Error(state.job.error || t('Optimization failed.'));
      }
      if (!active() || state.job?.status !== 'running') {
        if (active() && state.job?.status === 'cancelled') setMessage(t('Optimization cancelled. The live map was not changed.'), 'success');
        if (active() && state.job?.status === 'ready') { state.previewMode = 'optimized'; setMessage(t('Optimization complete. The live map has not changed; apply or cancel the result.'), 'success'); }
        return;
      }
      state.phase = 'validating'; render();
      let finish;
      for (let attempt = 0; attempt < 3; attempt++) {
        finish = await post('finish', { token });
        if (!active()) return;
        if (finish.ok && finish.data?.job) { accept(finish.data.job); break; }
        if (finish.status === 0 || finish.code === 'job_busy') {
          const recovered = await recover(token, -1);
          if (!active()) return;
          if (recovered && recovered.status !== 'running') { finish = { ok: true, data: { job: recovered } }; break; }
        } else break;
      }
      if (!finish?.ok) {
        const latest = await request('status', { query: { token } });
        if (!active()) return;
        if (latest.ok && latest.data?.job) accept(latest.data.job);
        throw new Error(finish?.error || t('Could not prepare the optimized map.'));
      }
      if (finish.data?.job) accept(finish.data.job);
      if (state.job?.status === 'failed') throw new Error(state.job.error || t('Optimization failed.'));
      state.phase = '';
      if (state.job?.status === 'ready') {
        state.previewMode = 'optimized';
        setMessage(t('Optimization complete. The live map has not changed; apply or cancel the result.'), 'success');
      } else if (state.job?.status === 'done') {
        setMessage(t('Changes applied. The live map was updated.'), 'success');
      } else if (state.job?.status === 'cancelled') {
        setMessage(state.job.code === 'nothing_to_optimize' ? t(state.job.error) : t('Optimization cancelled. The live map was not changed.'), 'success');
      }
      render();
    } catch (error) {
      if (run !== state.driveId || state.phase === 'cancelling') return;
      state.phase = ''; setMessage(t(error.message || 'Optimization failed.'), 'error');
    } finally {
      if (run === state.driveId) { state.busy = false; if (state.phase === 'validating') state.phase = ''; }
      render();
      if (run === state.driveId && state.resumeAfterCancelFailure && state.job?.status === 'running') {
        state.resumeAfterCancelFailure = false;
        const job = state.job; setTimeout(() => drive(job), 0);
      }
    }
  }

  async function optimize() {
    if (isBusy() || !state.map?.writable || !state.map?.sha256 || state.job?.status === 'ready') return;
    if (state.job?.status === 'running') { await drive(state.job); return; }
    remember(state.selected, '');
    state.driveId++; state.job = null; state.previewMode = 'original'; state.phase = 'starting'; setMessage(''); render();
    const result = await post('start', { world: Number(state.selected), base_sha256: state.map.sha256 });
    if (!result.ok || !result.data?.job) {
      state.phase = '';
      if (result.cancelled && result.status > 0) {
        const reason = t(result.error || 'No images can be optimized safely. The map was not changed.');
        const suffix = result.code === 'nothing_to_optimize' ? '' : ` ${t('The map was not changed.')}`;
        notify(`${t('Optimization cancelled before it started.')} ${reason}${suffix}`);
      } else setMessage(t(result.error || 'Could not start optimization.'), 'error');
      render(); return;
    }
    state.phase = ''; accept(result.data.job);
    await drive(state.job);
  }

  async function apply() {
    if (isBusy() || state.job?.status !== 'ready' || !state.job.token || state.loading) return;
    const token = state.job.token;
    state.phase = 'applying'; setMessage(''); render();
    let response;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        response = await post('apply', { token });
        if (response.ok && response.data?.job) break;
        if (response.status === 0 || response.code === 'job_busy') {
          await wait(600);
          const latest = await request('status', { query: { token } });
          if (latest.ok && latest.data?.job?.status === 'done') { response = latest; break; }
        } else break;
      }
      if (!response?.ok || !response.data?.job) { notify(t(response?.error || 'Could not apply the optimized map.')); return; }
      accept(response.data.job);
      if (state.job?.status !== 'done') return;
      if (state.map && state.job.result) {
        state.map.size = state.job.result.after; state.map.sha256 = state.job.result.sha256;
      }
      state.previewMode = 'optimized';
      setMessage(t('Changes applied. The live map was updated.'), 'success'); render();
      await loadMap(state.selected, { keepJob: true, autoResume: false });
      if (state.map && state.job?.result) { state.map.size = state.job.result.after; state.map.sha256 = state.job.result.sha256; }
      setMessage(t('Changes applied. The live map was updated.'), 'success');
    } finally { state.phase = ''; render(); }
  }

  async function cancel() {
    if (!['running', 'ready'].includes(state.job?.status) || state.phase === 'cancelling' || state.phase === 'applying') return;
    const token = state.job.token;
    state.phase = 'cancelling'; state.cancelToken = token; render();
    let response;
    try {
      for (let attempt = 0; attempt < 3; attempt++) {
        response = await post('cancel', { token });
        if (response.ok && response.data?.job) break;
        if (response.status === 0 || response.code === 'job_busy') {
          await wait(600);
          const latest = await request('status', { query: { token } });
          if (latest.ok && latest.data?.job?.status === 'cancelled') { response = latest; break; }
        } else break;
      }
      if (!response?.ok || !response.data?.job) {
        notify(t(response?.error || 'Could not cancel optimization.'));
        if (state.job?.status === 'running') {
          if (state.busy) state.resumeAfterCancelFailure = true;
          else { const job = state.job; setTimeout(() => drive(job), 0); }
        }
        return;
      }
      accept(response.data.job);
      if (state.job?.status !== 'cancelled') return;
      state.driveId++; state.busy = false; state.previewMode = 'original';
      setMessage(t('Optimization cancelled. The live map was not changed.'), 'success');
    } finally { state.phase = ''; state.cancelToken = ''; render(); }
  }

  function init() {
    if (!$('world') || $('world').dataset.optimizerMounted) return;
    $('world').dataset.optimizerMounted = '1';
    $('world').addEventListener('change', () => { state.driveId++; state.selected = $('world').value; rememberWorld(state.selected); if (state.selected !== '') loadMap(state.selected); else { state.map = null; state.job = null; state.phase = ''; state.previewMode = 'original'; setMessage(''); render(); } });
    $('refresh').addEventListener('click', () => loadList());
    $('optimize').addEventListener('click', optimize);
    $('apply').addEventListener('click', apply);
    $('cancel').addEventListener('click', cancel);
    $('preview-original').addEventListener('click', () => { state.previewMode = 'original'; renderPreview(); renderControls(); });
    $('preview-optimized').addEventListener('click', () => { if (hasOptimizedPreview()) { state.previewMode = 'optimized'; renderPreview(); renderControls(); } });
    namespace.I18n?.onChange?.(() => { renderWorlds(); render(); });
    loadList();
  }

  namespace.MapOptimizer = { API, formatBytes, exactBytes, init };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();

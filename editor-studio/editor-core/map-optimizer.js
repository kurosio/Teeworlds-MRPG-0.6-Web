(() => {
  const namespace = (window.EditorCore = window.EditorCore || {});
  if (namespace.MapOptimizer) return;
  const Page = namespace.Page;
  const API = 'api/map-optimizer.php';
  const THEME_API = 'api/map-theme.php';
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
  const MODES = {
    lossless: 'Exact pixels and alpha; only zlib compression is changed. Recommended for an untouched original.',
    high: 'Target: 256 RGB colors. Minimal color change; a finer fallback preserves quality when a small palette is unsafe.',
    balanced: 'Target: 128 RGB colors. Stronger compression with controlled color differences; alpha is never changed.',
    maximum: 'Target: 64 RGB colors. Strongest compression; visible color changes are possible. Preview before applying.',
    custom: 'Your own degree: 0% keeps the original pixels, 100% cuts colors and pixelates textures for the smallest file. Pick the middle ground that suits you.',
  };
  const validMode = (mode) => Object.hasOwn(MODES, mode) ? mode : 'lossless';
  const STRENGTH_STORAGE_KEY = 'map-optimizer:strength';
  const UPLOAD_STORAGE_KEY = 'map-optimizer:upload';
  const UPLOAD_MODE_KEY = 'map-optimizer:upload:mode';
  const UPLOAD_CLEANUP_KEY = 'map-optimizer:upload:cleanup';
  const DEFAULT_STRENGTH = 40;
  const clampStrength = (value) => { const n = Math.round(Number(value)); return Number.isFinite(n) ? Math.min(100, Math.max(0, n)) : DEFAULT_STRENGTH; };
  const readStrength = () => { try { const raw = sessionStorage.getItem(STRENGTH_STORAGE_KEY); return raw === null ? DEFAULT_STRENGTH : clampStrength(raw); } catch { return DEFAULT_STRENGTH; } };
  const rememberStrength = (value) => { try { sessionStorage.setItem(STRENGTH_STORAGE_KEY, String(value)); } catch { /* private mode */ } };
  const storedUploadToken = () => { try { const raw = sessionStorage.getItem(UPLOAD_STORAGE_KEY); return raw || ''; } catch { return ''; } };
  const rememberUploadToken = (token) => { try { if (token) sessionStorage.setItem(UPLOAD_STORAGE_KEY, token); else sessionStorage.removeItem(UPLOAD_STORAGE_KEY); } catch { /* private mode */ } };
  const rememberUploadMode = (value) => { try { sessionStorage.setItem(UPLOAD_MODE_KEY, validMode(value)); } catch { /* private mode */ } };
  const rememberUploadCleanup = (value) => { try { sessionStorage.setItem(UPLOAD_CLEANUP_KEY, value ? '1' : '0'); } catch { /* private mode */ } };
  const key = (id) => `map-optimizer:job:${id}`;
  const modeKey = (id) => `map-optimizer:mode:${id}`;
  const stored = (id) => { try { return sessionStorage.getItem(key(id)) || ''; } catch { return ''; } };
  const remember = (id, token) => { try { if (token) sessionStorage.setItem(key(id), token); else sessionStorage.removeItem(key(id)); } catch { /* private mode */ } };
  const storedMode = (id) => { try { return validMode(sessionStorage.getItem(modeKey(id))); } catch { return 'lossless'; } };
  const rememberMode = (id, mode) => { try { sessionStorage.setItem(modeKey(id), validMode(mode)); } catch { /* private mode */ } };
  const cleanupKey = (id) => `map-optimizer:cleanup:${id}`;
  const storedCleanup = (id) => { try { return sessionStorage.getItem(cleanupKey(id)) === '1'; } catch { return false; } };
  const rememberCleanup = (id, on) => { try { sessionStorage.setItem(cleanupKey(id), on ? '1' : '0'); } catch { /* private mode */ } };
  const storedWorld = () => { try { return sessionStorage.getItem('map-optimizer:world') || ''; } catch { return ''; } };
  const rememberWorld = (id) => { try { if (id !== '') sessionStorage.setItem('map-optimizer:world', id); } catch { /* private mode */ } };
  const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const request = (action, options = {}) => Page.api(API, action, options);
  const post = (action, body) => request(action, { method: 'POST', body, timeout: 180000 });
  const node = (tag, className, text) => { const el = document.createElement(tag); if (className) el.className = className; if (text != null) el.textContent = text; return el; };

  const state = { worlds: [], selected: '', map: null, job: null, mode: 'lossless', cleanup: false, source: 'world', uploadFile: null, strength: readStrength(), busy: false, loading: false, phase: '', message: '', messageKind: '', mapSequence: 0, controller: null, driveId: 0, resumeAfterCancelFailure: false, preview: null, previewMode: 'original', previewKey: '', previewStatus: '', previewStatusKind: '' };

  function uploadSummaryFromJob(job) {
    const steps = Array.isArray(job.steps) ? job.steps : [];
    return {
      worldId: null, sha256: job.baseSha256 || '', size: number(job.sourceBytes) ?? 0,
      images: steps.flatMap((step) => (Array.isArray(step.ordinals) && step.ordinals.length ? step.ordinals : [step.index]).map((ordinal) => ({ ordinal, name: step.name || '', external: false, compressedBytes: null }))),
      external: 0, embedded: steps.length, writable: false, source: 'upload',
      baseTarget: 'upload', baseIsLive: false, liveSha256: null, fileName: job.fileName || '',
      theme: false, themeId: '', themeName: '', themeRefreshRequired: false, themeError: null, themeMessage: null,
    };
  }
  function fileToBase64(file) {
    return new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(reader.error || new Error('read'));
      reader.onload = () => {
        const raw = String(reader.result || '');
        resolve(raw.startsWith('data:') ? raw.slice(raw.indexOf(',') + 1) : raw);
      };
      reader.readAsDataURL(file);
    });
  }
  function setMessage(message = '', kind = '') { state.message = message; state.messageKind = kind; }
  function selectedWorld() { return state.worlds.find((world) => String(world.id) === state.selected) || null; }
  function isBusy() { return state.busy || ['starting', 'applying', 'cancelling', 'refreshing'].includes(state.phase); }
  function hasOptimizedPreview() { return state.job?.status === 'ready' ? state.job.preview !== false && number(state.job.result?.saved) > 0 : state.job?.status === 'done' && !!state.job.result?.changed && number(state.job.result?.saved) > 0; }
  function notify(message, kind = 'error') { setMessage(message, kind); if (kind === 'error') Page.toast?.(message, 'error'); }
  function themePending() { const theme = state.map?.theme ?? state.job?.theme; return !!(theme && (state.map?.themeRefreshRequired ?? (state.job?.status === 'done' && state.job.themeRefreshRequired))); }
  function appliedMessage() { return themePending() ? t('Changes applied. The base map was updated; reload and update the installed theme.') : t('Changes applied. The base map was updated.'); }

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
    const uploadSource = state.source === 'upload';
    const writable = uploadSource ? Boolean(state.uploadFile || state.map?.sha256) : !!(map?.writable && state.map?.sha256 && !state.map?.themeError);
    const pending = themePending();
    $('world').disabled = isBusy();
    $('refresh').disabled = isBusy() || state.loading;
    $('optimize').disabled = isBusy() || jobReady || !writable || state.loading;
    $('optimize').setAttribute('aria-busy', String(isBusy()));
    const mode = $('compression-mode');
    mode.value = state.mode; mode.disabled = isBusy() || jobReady || jobRunning || state.loading || (!uploadSource && !selected);
    $('mode-help').textContent = t(MODES[state.mode]);
    $('mode-warning').hidden = state.mode === 'lossless';
    const strengthRow = $('strength-row');
    if (strengthRow) {
      strengthRow.hidden = state.mode !== 'custom';
      const strengthInput = $('compression-strength');
      if (strengthInput) {
        if (document.activeElement !== strengthInput) strengthInput.value = String(state.strength);
        strengthInput.disabled = isBusy() || jobReady || jobRunning || state.loading;
        strengthInput.setAttribute('aria-valuenow', String(state.strength));
      }
      const strengthOutput = $('strength-value');
      if (strengthOutput) strengthOutput.textContent = `${state.strength} %`;
    }
    const cleanup = $('structural-cleanup');
    if (cleanup) {
      cleanup.checked = state.cleanup;
      cleanup.disabled = isBusy() || jobReady || jobRunning || state.loading || (!uploadSource && !selected);
    }
    const label = jobRunning ? 'Resume optimization' : state.job?.status === 'failed' ? 'Retry optimization' : 'Optimize';
    $('optimize-label').textContent = t(label);
    $('optimize-label').dataset.i18n = label;
    $('decision').hidden = !jobRunning && !jobReady;
    $('apply').hidden = !jobReady || uploadSource;
    $('apply').disabled = !jobReady || isBusy() || state.loading || !writable || !!(state.job?.baseSha256 && state.map?.sha256 !== state.job.baseSha256);
    const download = $('download');
    if (download) {
      download.hidden = !jobReady || !uploadSource;
      if (!download.hidden && state.job?.token) download.href = `api/map-optimizer.php?action=download&token=${encodeURIComponent(state.job.token)}`;
    }
    $('cancel').disabled = (!jobRunning && !jobReady) || state.phase === 'cancelling' || state.phase === 'applying' || state.phase === 'starting' || state.loading;
    const decisionHelp = $('decision-help');
    if (decisionHelp) {
      const helpKey = uploadSource ? 'The optimized file is ready. Preview it, then download it; no world map was changed.' : 'The base map has not changed. Preview the result, then apply or cancel it.';
      decisionHelp.dataset.i18n = helpKey;
      decisionHelp.textContent = t(helpKey);
      decisionHelp.hidden = !jobReady;
    }
    $('preview-original').disabled = uploadSource ? !state.map?.sha256 : state.selected === '';
    $('preview-optimized').disabled = !hasOptimizedPreview() || state.phase === 'applying' || state.phase === 'cancelling';
    const source = $('map-source');
    const sourceKey = map?.source;
    source.hidden = !sourceKey || sourceKey === 'unavailable';
    source.textContent = sourceKey === 'local' ? t('Local map') : sourceKey === 'remote' ? t('Remote · read only') : sourceKey === 'upload' ? t('Uploaded file') : '';
    source.dataset.kind = sourceKey === 'remote' || (sourceKey === 'local' && !map?.writable) ? 'warning' : '';
    const uploadCurrent = $('upload-current');
    if (uploadCurrent) {
      uploadCurrent.hidden = !state.uploadFile;
      uploadCurrent.textContent = state.uploadFile ? `${state.uploadFile.name} · ${formatBytes(state.uploadFile.size)}` : '';
    }
    const size = number(map?.size);
    $('map-size').textContent = formatBytes(size);
    $('map-size-exact').textContent = exactBytes(size);
    $('map-size').title = exactBytes(size);
    $('external-count').textContent = number(state.map?.external) === null ? '—' : formatNumber(state.map.external);
    $('embedded-count').textContent = number(state.map?.embedded) === null ? '—' : formatNumber(state.map.embedded);
    const theme = $('map-theme');
    if (theme) { theme.hidden = !state.map?.theme; theme.textContent = state.map?.theme ? t('Applied theme: {0}', [state.map.themeName || state.map.themeId || t('Active')]) : ''; }
    $('map-theme-help').hidden = !state.map?.theme;
    $('theme-refresh-prompt').hidden = !pending;
    $('refresh-theme').disabled = isBusy() || state.loading || !pending || !state.map?.themeId || !(state.map?.liveSha256 || state.map?.sha256) || !!state.map?.themeError || ['map_shared', 'map_remote_readonly', 'map_readonly'].includes(state.map?.code);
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
    else if (state.phase === 'refreshing') detail = t('Reloading and updating the theme…');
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
    const percent = number(result.before) > 0 ? Math.round((delta / number(result.before)) * 1000) / 10 : 0;
    const change = delta > 0
      ? t('Saved {0} ({1}%)', [formatBytes(delta), formatNumber(percent)])
      : delta < 0 ? t('Map grew by {0}', [formatBytes(-delta)]) : t('No size change');
    $('result-before').textContent = before; $('result-before').title = exactBytes(result.before);
    $('result-after').textContent = after; $('result-after').title = exactBytes(result.after);
    $('result-before-exact').textContent = exactBytes(result.before); $('result-after-exact').textContent = exactBytes(result.after);
    $('result-map').textContent = `${t('Map size')}: ${before} → ${after} (${change})`;
    // Итоговая выгода — главный результат оптимизации, поэтому она выделена,
    // а не спрятана в строке со списком текстур.
    $('result-map').dataset.kind = delta > 0 ? 'success' : delta < 0 ? 'warning' : 'muted';
    $('result-map').title = `${exactBytes(result.before)} → ${exactBytes(result.after)}`;
    const imagesKey = state.job?.status === 'ready' ? '{0} embedded textures to recompress.' : state.job?.status === 'cancelled' ? '{0} embedded textures were not applied.' : '{0} embedded textures recompressed.';
    $('result-images').textContent = t(imagesKey, [result.embedded]);
    const structural = result.structural;
    const structuralLine = $('result-structural');
    if (structuralLine) {
      structuralLine.hidden = !structural;
      if (structural) structuralLine.textContent = t('Removed {0} quads outside the game zone, {1} empty quad layers, {2} unused animations ({3} points).', [formatNumber(number(structural.quads) ?? 0), formatNumber(number(structural.layers) ?? 0), formatNumber(number(structural.envelopes) ?? 0), formatNumber(number(structural.points) ?? 0)]);
    }
    const quality = $('result-quality');
    quality.hidden = !result.visualChanged && !result.hiddenPixelsChanged;
    if (!quality.hidden) {
      const error = number(result.maxError) ?? 0;
      const average = number(result.rmse) ?? 0;
      quality.textContent = result.visualChanged
        ? t('Colors reduced in {0} textures. Maximum RGB difference: {1}/255; average: {2}. Alpha preserved.', [formatNumber(result.quantized || 0), formatNumber(error), formatNumber(Math.round(average * 100) / 100)])
        : t('Only invisible RGB data was cleaned; visible pixels and alpha are unchanged.');
      quality.dataset.kind = result.visualChanged ? 'warning' : 'success';
    }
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
        else if (state.job?.status === 'done') label = step.changed ? (step.visualChanged ? (step.method === 'palette' ? t('Palette reduced') : t('Colors reduced')) : step.method === 'transparent' ? t('Invisible RGB cleaned') : t('Recompressed')) : t('Already optimal');
        else label = step.visualChanged ? (step.method === 'palette' ? t('Palette reduced') : t('Colors reduced')) : t('Staged');
        style = state.job?.status === 'cancelled' ? '' : 'is-done';
      } else if (step?.status === 'failed') { label = t('Failed'); style = 'is-failed'; }
      else if (step?.status === 'pending' && state.job?.status === 'running') label = t('Waiting');
      const status = node('td', style, label);
      if (step?.error) status.title = t(step.error);
      if (step?.status === 'done' && step.changed && number(step.colorsBefore) !== null && number(step.colorsAfter) !== null && (step.visualChanged || step.method === 'transparent')) {
        const detail = node('small', 'map-optimizer-color-detail', t('Colors: {0} → {1}', [formatNumber(step.colorsBefore), formatNumber(step.colorsAfter)]));
        if (step.visualChanged) detail.title = t('Maximum RGB difference: {0}/255; alpha preserved.', [formatNumber(number(step.maxError) ?? 0)]);
        status.appendChild(detail);
      }
      row.appendChild(status);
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
    if (state.source === 'upload') {
      if (state.job?.token && state.map?.sha256) {
        if (optimized && state.job.status === 'ready') url = `../../${API}?action=preview&token=${encodeURIComponent(state.job.token)}`;
        else url = `../../${API}?action=source&token=${encodeURIComponent(state.job.token)}`;
      }
    } else if (state.selected !== '' && selected?.path && state.map?.sha256) {
      if (optimized && state.job.status === 'ready') url = `../../${API}?action=preview&token=${encodeURIComponent(state.job.token)}`;
      else if (state.map.baseTarget === 'baseline') url = `../../${API}?action=base&world=${encodeURIComponent(state.selected)}&v=${encodeURIComponent(state.map.sha256)}`;
      else url = `../../api/map.php?action=file&world=${encodeURIComponent(state.selected)}&v=${encodeURIComponent(state.map.sha256)}`;
    }
    const language = Page.locale?.() || 'en';
    const theme = namespace.theme?.get?.() === 'light' ? 'light' : 'dark';
    const worldName = state.source === 'upload' ? (state.uploadFile?.name || state.map?.fileName || '') : selected?.name || (state.selected !== '' ? state.selected : '');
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
    if (!keepJob) { state.job = null; state.phase = ''; state.map = null; state.previewMode = 'original'; state.mode = storedMode(worldId); state.cleanup = storedCleanup(worldId); }
    state.loading = true; setMessage(''); render();
    const result = await request('map', { query: { world: worldId }, timeout: 30000, signal: controller?.signal });
    if (sequence !== state.mapSequence) return;
    state.loading = false;
    if (result.ok && result.data) {
      state.map = result.data;
      const listed = state.worlds.find((world) => String(world.id) === String(worldId));
      if (listed) { listed.size = state.map.size; listed.writable = state.map.writable; listed.source = state.map.source; listed.baseTarget = state.map.baseTarget; }
      renderWorlds();
      if (state.map.code === 'map_remote_readonly') setMessage(t('This map is read-only. Connect a writable local maps directory to optimize it.'), 'error');
      else if (state.map.code === 'map_readonly') setMessage(t('The map folder is not writable.'), 'error');
      else if (state.map.code === 'map_shared') setMessage(t('This map file is shared by multiple worlds or aliases. Optimization is disabled to protect each world.'), 'error');
      else if (state.map.themeError) setMessage(t(state.map.themeMessage || 'The map theme state is unsafe or unreadable. The map was not changed.'), 'error');
      else if (state.map.themeRefreshRequired) setMessage(t('The base map was optimized. Reload and update the installed theme to apply it to the updated base map; the live themed map has not changed.'), 'success');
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
        if (state.job.baseSha256 && state.map?.sha256 !== state.job.baseSha256) setMessage(t('The base map changed after optimization. Refresh and start again; the base map was not changed by the optimizer.'), 'error');
        else setMessage(t('Optimization complete. The base map has not changed; apply or cancel the result.'), 'success');
      } else if (state.job.status === 'done') setMessage(appliedMessage(), 'success');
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
    if (!job?.token) return;
    const uploadJob = job.upload === true;
    if (uploadJob) state.source = 'upload';
    else if (job.world !== undefined && job.world !== null && String(job.world) !== state.selected) return;
    if (state.job?.token === job.token && ['cancelled', 'done', 'failed'].includes(state.job.status) && ['running', 'ready'].includes(job.status)) return;
    state.job = job;
    if (uploadJob) {
      state.map = uploadSummaryFromJob(job);
      if (job.fileName) state.uploadFile = state.uploadFile instanceof File ? state.uploadFile : { name: job.fileName, size: number(job.sourceBytes) ?? 0 };
      rememberUploadToken(job.status === 'cancelled' ? '' : job.token);
    }
    if (job.mode) { state.mode = validMode(job.mode); if (uploadJob) rememberUploadMode(state.mode); else rememberMode(state.selected, state.mode); }
    if (typeof job.cleanup === 'boolean') { state.cleanup = job.cleanup; if (uploadJob) rememberUploadCleanup(state.cleanup); else rememberCleanup(state.selected, state.cleanup); }
    if (typeof job.strength === 'number') { state.strength = clampStrength(job.strength); rememberStrength(state.strength); }
    if (!uploadJob) remember(state.selected, job.status === 'cancelled' ? '' : job.token);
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
        if (active() && state.job?.status === 'cancelled') setMessage(t('Optimization cancelled. The base map was not changed.'), 'success');
        if (active() && state.job?.status === 'ready') { state.previewMode = 'optimized'; setMessage(t('Optimization complete. The base map has not changed; apply or cancel the result.'), 'success'); }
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
        setMessage(t('Optimization complete. The base map has not changed; apply or cancel the result.'), 'success');
      } else if (state.job?.status === 'done') {
        setMessage(t('Changes applied. The base map was updated.'), 'success');
      } else if (state.job?.status === 'cancelled') {
        setMessage(state.job.code === 'nothing_to_optimize' ? t(state.job.error) : t('Optimization cancelled. The base map was not changed.'), 'success');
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

  async function upload() {
    const file = state.uploadFile;
    if (!(file instanceof File) || !file.size) { notify(t('Choose a .map file to optimize.')); return; }
    if (isBusy()) return;
    state.driveId++; state.job = null; state.previewMode = 'original'; state.previewKey = ''; state.phase = 'starting'; setMessage(''); render();
    let data;
    try { data = await fileToBase64(file); }
    catch { state.phase = ''; notify(t('Could not read the selected file.')); render(); return; }
    const body = { name: file.name, data, mode: state.mode, cleanup: state.cleanup };
    if (state.mode === 'custom') body.strength = state.strength;
    const result = await post('upload', body);
    if (!result.ok || !result.data?.job) {
      state.phase = '';
      if (result.cancelled && result.status > 0) {
        const reason = t(result.error || 'No images can be optimized safely. The map was not changed.');
        const suffix = result.code === 'nothing_to_optimize' ? '' : ` ${t('The map was not changed.')}`;
        notify(`${t('Optimization cancelled before it started.')} ${reason}${suffix}`);
      } else setMessage(t(result.error || 'Could not upload the map.'), 'error');
      render(); return;
    }
    state.phase = ''; accept(result.data.job);
    await drive(state.job);
  }

  async function optimize() {
    if (state.source === 'upload') { await upload(); return; }
    if (isBusy() || !state.map?.writable || !state.map?.sha256 || state.map?.themeError || state.job?.status === 'ready') return;
    if (state.job?.status === 'running') { await drive(state.job); return; }
    remember(state.selected, '');
    state.driveId++; state.job = null; state.previewMode = 'original'; state.phase = 'starting'; setMessage(''); render();
    const startBody = { world: Number(state.selected), base_sha256: state.map.sha256, mode: state.mode, cleanup: state.cleanup };
    if (state.mode === 'custom') startBody.strength = state.strength;
    const result = await post('start', startBody);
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
    if (state.job.result?.visualChanged && typeof Page.confirm === 'function') {
      const confirmed = await Page.confirm(t('Apply color reduction? Some visible colors may change. Alpha is preserved; compare the preview first.'), { title: t('Confirm color reduction'), confirmText: t('Apply changes'), cancelText: t('Cancel') });
      if (!confirmed || state.job?.token !== token || state.job?.status !== 'ready') return;
    }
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
        if (state.job.themeRefreshRequired) state.map.themeRefreshRequired = true;
      }
      state.previewMode = 'optimized';
      setMessage(appliedMessage(), 'success'); render();
      if (themePending()) Page.toast?.(t('Reload and update the installed theme to apply it to the optimized base map.'), 'info');
      await loadMap(state.selected, { keepJob: true, autoResume: false });
      if (state.map && state.job?.result) {
        if (state.map.sha256 !== state.job.result.sha256 && !state.map.themeError) state.map.sha256 = state.job.result.sha256;
        if (state.map.themeRefreshRequired === undefined && state.job.themeRefreshRequired) state.map.themeRefreshRequired = true;
        if (state.map.baseTarget !== 'baseline' || state.map.baseIsLive) state.map.size = state.job.result.after;
      }
      setMessage(appliedMessage(), 'success');
    } finally { state.phase = ''; render(); }
  }

  async function cancel() {
    if (!['running', 'ready'].includes(state.job?.status) || state.phase === 'cancelling' || state.phase === 'applying') return;
    const token = state.job.token;
    state.phase = 'cancelling'; render();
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
      setMessage(t('Optimization cancelled. The base map was not changed.'), 'success');
    } finally { state.phase = ''; render(); }
  }

  async function refreshTheme() {
    if (isBusy() || state.loading || !themePending() || !state.map?.themeId || !(state.map?.liveSha256 || state.map?.sha256) || state.map?.themeError || ['map_shared', 'map_remote_readonly', 'map_readonly'].includes(state.map?.code)) return;
    const world = state.selected, theme = state.map.themeId, live = state.map.liveSha256 || state.map.sha256;
    state.phase = 'refreshing'; setMessage(''); render();
    try {
      const response = await Page.api(THEME_API, 'refresh', { method: 'POST', body: { action: 'refresh', world: Number(world), theme, base_sha256: live }, timeout: 180000 });
      if (!response.ok || !response.data) {
        if (response.status === 0 || response.code === 'map_conflict' || response.code === 'theme_conflict') {
          await loadMap(world, { keepJob: true, autoResume: false });
          if (state.selected === world && state.map?.themeId === theme && state.map?.themeRefreshRequired === false) { setMessage(t('Theme reloaded and updated from the optimized base map.'), 'success'); return; }
        }
        notify(t(response.error?.message || response.error || 'Could not reload and update the theme.')); return;
      }
      if (state.selected !== world) return;
      if (state.map) { state.map.themeRefreshRequired = false; state.map.liveSha256 = response.data.sha256 || live; }
      if (state.job) state.job.themeRefreshRequired = false;
      await loadMap(world, { keepJob: true, autoResume: false });
      if (state.map) state.map.themeRefreshRequired = false;
      setMessage(t('Theme reloaded and updated from the optimized base map.'), 'success');
    } finally { if (state.selected === world) state.phase = ''; render(); }
  }

  async function resumeUpload() {
    const token = storedUploadToken();
    if (!token) return;
    if (state.job && state.job.upload !== true && ['running', 'ready'].includes(state.job.status)) return;
    const result = await request('status', { query: { token } });
    const job = result.ok ? result.data?.job : null;
    if (!job || job.upload !== true || [403, 404, 410].includes(result.status) || ['cancelled', 'failed'].includes(job.status)) {
      rememberUploadToken('');
      if (state.source === 'upload' && !(state.uploadFile instanceof File)) {
        state.source = 'world'; state.map = null; state.job = null; state.previewKey = '';
        if (state.selected) await loadMap(state.selected); else render();
      }
      return;
    }
    if (state.job?.token === job.token) { render(); return; }
    accept(job);
    render();
    if (job.status === 'running') await drive(job);
    else if (job.status === 'ready') { state.previewMode = 'optimized'; setMessage(t('Optimization complete. The base map has not changed; apply or cancel the result.'), 'success'); render(); }
  }

  function init() {
    if (!$('world') || $('world').dataset.optimizerMounted) return;
    $('world').dataset.optimizerMounted = '1';
    $('world').addEventListener('change', () => {
      state.driveId++; state.selected = $('world').value;
      if (state.source === 'upload') {
        state.source = 'world'; state.uploadFile = null; state.map = null; state.job = null; state.previewKey = '';
        rememberUploadToken('');
        const fileInput = $('upload-file'); if (fileInput) fileInput.value = '';
        state.mode = storedMode(state.selected); state.cleanup = storedCleanup(state.selected);
      }
      rememberWorld(state.selected);
      if (state.selected !== '') loadMap(state.selected); else { state.map = null; state.job = null; state.phase = ''; state.previewMode = 'original'; setMessage(''); render(); }
    });
    $('refresh').addEventListener('click', () => loadList());
    $('optimize').addEventListener('click', optimize);
    $('compression-mode').addEventListener('change', () => { if ($('compression-mode').disabled) return; state.mode = validMode($('compression-mode').value); if (state.source === 'upload') rememberUploadMode(state.mode); else rememberMode(state.selected, state.mode); if (state.job && !['running', 'ready'].includes(state.job.status)) { state.job = null; state.previewMode = 'original'; if (state.source === 'upload') rememberUploadToken(''); else remember(state.selected, ''); setMessage(''); } render(); });
    $('structural-cleanup')?.addEventListener('change', () => { const box = $('structural-cleanup'); if (box.disabled) return; state.cleanup = box.checked; if (state.source === 'upload') rememberUploadCleanup(state.cleanup); else rememberCleanup(state.selected, state.cleanup); if (state.job && !['running', 'ready'].includes(state.job.status)) { state.job = null; state.previewMode = 'original'; if (state.source === 'upload') rememberUploadToken(''); else remember(state.selected, ''); setMessage(''); } render(); });
    const strengthInput = $('compression-strength');
    if (strengthInput) {
      strengthInput.addEventListener('input', () => { state.strength = clampStrength(strengthInput.value); const out = $('strength-value'); if (out) out.textContent = `${state.strength} %`; strengthInput.setAttribute('aria-valuenow', String(state.strength)); });
      strengthInput.addEventListener('change', () => { state.strength = clampStrength(strengthInput.value); rememberStrength(state.strength); if (state.job && !['running', 'ready'].includes(state.job.status)) { state.job = null; state.previewMode = 'original'; if (state.source === 'upload') rememberUploadToken(''); else remember(state.selected, ''); setMessage(''); } render(); });
    }
    const fileInput = $('upload-file');
    if (fileInput) fileInput.addEventListener('change', () => {
      const file = fileInput.files?.[0] || null;
      state.driveId++; state.job = null; state.phase = ''; state.previewMode = 'original'; state.previewKey = ''; state.map = null; setMessage('');
      state.uploadFile = file;
      state.source = file ? 'upload' : 'world';
      if (file) render();
      else { rememberUploadToken(''); state.mode = storedMode(state.selected); state.cleanup = storedCleanup(state.selected); if (state.selected !== '') loadMap(state.selected); else render(); }
    });
    $('apply').addEventListener('click', apply);
    $('cancel').addEventListener('click', cancel);
    $('refresh-theme').addEventListener('click', refreshTheme);
    $('preview-original').addEventListener('click', () => { state.previewMode = 'original'; renderPreview(); renderControls(); });
    $('preview-optimized').addEventListener('click', () => { if (hasOptimizedPreview()) { state.previewMode = 'optimized'; renderPreview(); renderControls(); } });
    namespace.I18n?.onChange?.(() => { renderWorlds(); render(); });
    loadList().finally(() => { resumeUpload().catch(() => { /* the stored job expires harmlessly */ }); });
  }

  namespace.MapOptimizer = { API, formatBytes, exactBytes, init };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true }); else init();
})();

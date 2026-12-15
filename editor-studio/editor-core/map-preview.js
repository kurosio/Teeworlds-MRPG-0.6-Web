/*
 * editor-core/map-preview.js — reusable read-only map preview component.
 *
 * Mount with EditorCore.MapPreview.mount(host, options), then call setMap().
 * The compact view deliberately keeps only its title and map-view controls;
 * expanding it restores the map picker's full viewing tools in a native dialog.
 */
(() => {
  const core = (window.EditorCore = window.EditorCore || {});
  if (core.MapPreview) return;

  const DEFAULT_PICKER_PATH = 'vendor/ddnet-map/picker.html';
  const RESERVED_QUERY = new Set(['map', 'world', 'lang', 'theme', 'preview', 'embedded', 'previewSession']);
  const mountedWidgets = new WeakMap();
  const ICONS = {
    center: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>',
    fit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/></svg>',
    expand: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5M8 8 3 3m13 5 5-5M8 16l-5 5m13-5 5 5"/></svg>',
  };

  const defaultTranslate = (text) => window.EditorCore?.I18n?.t?.(text) || text;
  const createSessionId = () => {
    try { if (window.crypto?.randomUUID) return window.crypto.randomUUID(); } catch { /* use fallback */ }
    return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  };
  const queryValue = (value) => {
    if (value === null || value === undefined) return null;
    if (typeof value === 'boolean') return value ? '1' : '0';
    if (Array.isArray(value)) return value.map(String).join(',');
    if (typeof value === 'object') return JSON.stringify(value);
    return String(value);
  };

  function mount(host, options = {}) {
    if (!host || host.nodeType !== 1 || typeof host.replaceChildren !== 'function') {
      throw new TypeError('MapPreview.mount requires a host element.');
    }
    mountedWidgets.get(host)?.destroy?.();
    const t = typeof options.translate === 'function' ? options.translate : defaultTranslate;
    const controls = Array.isArray(options.controls) ? options.controls : ['center', 'fit', 'expand'];
    const allowedControls = new Set(controls);
    const initialMode = options.mode === 'expanded' ? 'expanded' : 'compact';
    const origin = window.location.origin;
    const pickerPath = String(options.pickerPath || DEFAULT_PICKER_PATH);
    const root = document.createElement('section');
    root.className = 'map-preview-widget';
    root.setAttribute('data-map-preview-widget', '');
    root.innerHTML = `
      <div class="map-preview-heading">
        <div class="map-preview-tools" role="group"></div>
        <strong class="map-preview-title"></strong>
      </div>
      <div class="map-preview-frame">
        <iframe class="map-preview-iframe" loading="lazy" referrerpolicy="same-origin"></iframe>
      </div>
      <dialog class="map-preview-dialog">
        <header class="map-preview-dialog-head">
          <strong class="map-preview-dialog-title"></strong>
          <button type="button" class="map-preview-close"></button>
        </header>
        <div class="map-preview-dialog-body"></div>
      </dialog>`;
    host.replaceChildren(root);

    const tools = root.querySelector('.map-preview-tools');
    const title = root.querySelector('.map-preview-title');
    const dialogTitle = root.querySelector('.map-preview-dialog-title');
    const iframe = root.querySelector('.map-preview-iframe');
    const frameHome = root.querySelector('.map-preview-frame');
    const dialog = root.querySelector('.map-preview-dialog');
    const dialogBody = root.querySelector('.map-preview-dialog-body');
    const closeButton = root.querySelector('.map-preview-close');
    const labels = {
      center: t('Center on point'),
      fit: t('Show full map'),
      expand: t('Expand preview'),
      close: t('Close preview'),
      controls: t('Map preview controls'),
      title: t('Map preview'),
    };
    tools.setAttribute('aria-label', labels.controls);
    iframe.title = labels.title;
    closeButton.textContent = labels.close;
    closeButton.setAttribute('aria-label', labels.close);
    dialog.setAttribute('aria-label', labels.title);

    const actionLabels = { center: labels.center, fit: labels.fit, expand: labels.expand };
    for (const action of ['center', 'fit', 'expand']) {
      if (!allowedControls.has(action)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'map-preview-icon-btn';
      button.dataset.mapPreviewAction = action;
      button.innerHTML = ICONS[action];
      button.title = actionLabels[action];
      button.setAttribute('aria-label', actionLabels[action]);
      if (action === 'expand') button.setAttribute('aria-haspopup', 'dialog');
      tools.appendChild(button);
    }

    let map = null;
    let currentSession = '';
    let ready = false;
    let mode = initialMode;
    let pendingCommands = [];
    let returnFocus = null;
    let destroyed = false;

    const emit = (name, detail = {}) => host.dispatchEvent(new window.CustomEvent(`map-preview:${name}`, { detail }));
    const post = (message) => {
      if (!ready || destroyed || !iframe.contentWindow) return false;
      iframe.contentWindow.postMessage({ ...message, session: currentSession }, origin);
      return true;
    };
    const setMode = (nextMode) => {
      mode = nextMode === 'expanded' ? 'expanded' : 'compact';
      root.dataset.mode = mode;
      post({ type: 'editor-map:embedded-preview', embedded: mode === 'compact' });
    };
    const flushCommands = () => {
      if (!ready) return;
      setMode(mode);
      for (const command of pendingCommands) post({ type: 'editor-map:view-command', command });
      pendingCommands = [];
    };
    const sendCommand = (command) => {
      if (!['center', 'fit'].includes(command)) return false;
      if (post({ type: 'editor-map:view-command', command })) return true;
      pendingCommands = [...pendingCommands, command].slice(-8);
      return false;
    };
    const close = () => {
      if (!dialog.open && !dialog.hasAttribute('open')) return;
      setMode('compact');
      frameHome.appendChild(iframe);
      if (typeof dialog.close === 'function' && dialog.open) dialog.close();
      else dialog.removeAttribute('open');
      if (!destroyed) root.dataset.mode = 'compact';
      try { returnFocus?.focus?.({ preventScroll: true }); } catch { /* source control may have been rerendered */ }
      returnFocus = null;
    };
    const open = () => {
      if (dialog.open || dialog.hasAttribute('open')) return;
      returnFocus = document.activeElement;
      if (typeof dialog.showModal === 'function') dialog.showModal();
      else dialog.setAttribute('open', '');
      dialogBody.appendChild(iframe);
      setMode('expanded');
      root.dataset.mode = 'expanded';
      closeButton.focus();
    };
    const makeUrl = (definition) => {
      const url = new URL(pickerPath, document.baseURI);
      const params = url.searchParams;
      params.set('map', String(definition.url));
      params.set('world', String(definition.worldName || ''));
      params.set('lang', String(definition.language || 'en'));
      params.set('preview', '1');
      params.set('embedded', mode === 'compact' ? '1' : '0');
      params.set('previewSession', currentSession);
      if (definition.theme === 'light' || definition.theme === 'dark') params.set('theme', definition.theme);
      for (const [key, value] of Object.entries(definition.pickerOptions || {})) {
        if (RESERVED_QUERY.has(key)) continue;
        const normalized = queryValue(value);
        if (normalized === null || normalized === '') params.delete(key);
        else params.set(key, normalized);
      }
      return url.href;
    };
    const onMessage = (event) => {
      if (destroyed || event.source !== iframe.contentWindow || event.origin !== origin) return;
      const data = event.data || {};
      if (data.type === 'editor-map:ready' && data.session === currentSession) {
        ready = true;
        root.dataset.ready = 'true';
        flushCommands();
        emit('ready', { session: currentSession, map });
      } else if (data.type === 'editor-map:error' && data.session === currentSession) {
        ready = false;
        root.dataset.ready = 'false';
        emit('error', { code: String(data.code || 'map_error'), map });
      } else if (data.type === 'editor-map:close' && data.session === currentSession) {
        close();
      }
    };

    const onClick = (event) => {
      const button = event.target.closest('[data-map-preview-action]');
      if (!button || !root.contains(button)) return;
      const action = button.dataset.mapPreviewAction;
      if (action === 'center' || action === 'fit') sendCommand(action);
      else if (action === 'expand') open();
    };
    const onDialogClick = (event) => { if (event.target === dialog) close(); };
    const onCancel = (event) => { event.preventDefault(); close(); };

    root.addEventListener('click', onClick);
    closeButton.addEventListener('click', close);
    dialog.addEventListener('click', onDialogClick);
    dialog.addEventListener('cancel', onCancel);
    window.addEventListener('message', onMessage);

    const api = {
      get element() { return root; },
      get iframe() { return iframe; },
      get mode() { return mode; },
      get ready() { return ready; },
      setWorldName(name) {
        const value = String(name || '').trim();
        const text = value || labels.title;
        title.textContent = text;
        dialogTitle.textContent = text;
        iframe.title = text;
        return api;
      },
      setMap(definition = {}) {
        const mapUrl = String(definition.url || '').trim();
        map = { ...definition, url: mapUrl };
        currentSession = createSessionId();
        ready = false;
        pendingCommands = [];
        root.dataset.ready = 'false';
        api.setWorldName(definition.worldName);
        if (!mapUrl) {
          iframe.removeAttribute('src');
          return api;
        }
        iframe.src = makeUrl(definition);
        return api;
      },
      command: sendCommand,
      expand: open,
      close,
      destroy() {
        if (destroyed) return;
        close();
        destroyed = true;
        window.removeEventListener('message', onMessage);
        root.removeEventListener('click', onClick);
        closeButton.removeEventListener('click', close);
        dialog.removeEventListener('click', onDialogClick);
        dialog.removeEventListener('cancel', onCancel);
        iframe.src = 'about:blank';
        root.remove();
        if (mountedWidgets.get(host) === api) mountedWidgets.delete(host);
      },
    };
    mountedWidgets.set(host, api);
    root.dataset.mode = mode;
    api.setWorldName(options.worldName || '');
    if (initialMode === 'expanded') api.expand();
    return api;
  }

  core.MapPreview = { mount };
})();

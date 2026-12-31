/*
 * editor-core/maps/map-preview.js — reusable read-only map preview component.
 *
 * Mount with EditorCore.MapPreview.mount(host, options), then call setMap().
 * The compact view deliberately keeps only its title and map-view controls;
 * expanding it restores the map picker's full viewing tools in a native dialog.
 */
(() => {
  const core = (window.EditorCore = window.EditorCore || {});
  // Помощники диалогов живут в utils: второй showModal на открытом диалоге
  // бросает InvalidStateError, а в старых webview его нет вовсе. Если ядро
  // собрано не полностью (заглушка в тестах, старая сборка), работаем по месту.
  const openDialog = (dialog) => core.utils?.openDialog?.(dialog)
    ?? (dialog?.setAttribute?.('open', ''), false);
  const closeDialog = (dialog) => core.utils?.closeDialog?.(dialog)
    ?? (dialog?.hasAttribute?.('open')
      ? (dialog.removeAttribute('open'), dialog.dispatchEvent(new Event('close')), true)
      : false);
  if (core.MapPreview) return;

  const DEFAULT_PICKER_PATH = 'vendor/ddnet-map/picker.html';
  const RESERVED_QUERY = new Set(['map', 'world', 'lang', 'theme', 'preview', 'embedded', 'previewSession']);
  const mountedWidgets = new WeakMap();
  const ICONS = {
    center: '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="7"/><circle cx="12" cy="12" r="2"/><path d="M12 2v3m0 14v3M2 12h3m14 0h3"/></svg>',
    fit: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 3H3v5m13-5h5v5M3 16v5h5m13-5v5h-5"/></svg>',
    layers: '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 9 5-9 5-9-5 9-5Zm-9 9 9 5 9-5M3 16l9 5 9-5"/></svg>',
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
    const controls = Array.isArray(options.controls) ? options.controls : ['center', 'fit', 'layers', 'expand'];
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
        <div class="map-preview-layer-popover" hidden>
          <div class="map-preview-layer-head"><strong></strong><output class="map-preview-layer-count" aria-live="polite"></output></div>
          <label class="map-preview-layer-search"><span class="sr-only"></span><input type="search" data-layer-search autocomplete="off"></label>
          <div class="map-preview-layer-actions">
            <button type="button" data-layer-hide-all></button>
            <button type="button" data-layer-reset></button>
          </div>
          <div class="map-preview-layer-list" role="group"></div>
          <p class="map-preview-layer-empty"></p>
        </div>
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
    const layerPopover = root.querySelector('.map-preview-layer-popover');
    const layerList = root.querySelector('.map-preview-layer-list');
    const layerEmpty = root.querySelector('.map-preview-layer-empty');
    const layerReset = root.querySelector('[data-layer-reset]');
    const layerHideAll = root.querySelector('[data-layer-hide-all]');
    const layerSearch = root.querySelector('[data-layer-search]');
    const layerCount = root.querySelector('.map-preview-layer-count');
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
      layers: t('Map layers'),
      close: t('Close preview'),
      controls: t('Map preview controls'),
      title: t('Map preview'),
      layerTitle: t('Visible map layers'),
      layerReset: t('Show all layers'),
      layerEmpty: t('No decoration layers on this map.'),
      layerNoMatch: t('No layers match this filter.'),
      layerSearch: t('Filter layers by group, type, or order'),
      layerSearchLabel: t('Filter map layers'),
      layerHideAll: t('Hide all layers'),
    };
    tools.setAttribute('aria-label', labels.controls);
    iframe.title = labels.title;
    closeButton.textContent = labels.close;
    closeButton.setAttribute('aria-label', labels.close);
    dialog.setAttribute('aria-label', labels.title);
    layerPopover.setAttribute('role', 'dialog');
    layerPopover.setAttribute('aria-label', labels.layerTitle);
    layerPopover.querySelector('.map-preview-layer-head strong').textContent = labels.layerTitle;
    layerReset.textContent = labels.layerReset;
    layerHideAll.textContent = labels.layerHideAll;
    layerSearch.placeholder = labels.layerSearch;
    layerSearch.setAttribute('aria-label', labels.layerSearchLabel);
    layerPopover.querySelector('.map-preview-layer-search .sr-only').textContent = labels.layerSearchLabel;
    layerEmpty.textContent = labels.layerEmpty;

    const actionLabels = { center: labels.center, fit: labels.fit, layers: labels.layers, expand: labels.expand };
    for (const action of ['center', 'fit', 'layers', 'expand']) {
      if (!allowedControls.has(action)) continue;
      const button = document.createElement('button');
      button.type = 'button';
      button.className = 'map-preview-icon-btn';
      button.dataset.mapPreviewAction = action;
      button.innerHTML = ICONS[action];
      if (action === 'layers') {
        const label = document.createElement('span');
        label.textContent = labels.layers;
        button.appendChild(label);
      }
      button.title = actionLabels[action];
      button.setAttribute('aria-label', actionLabels[action]);
      if (action === 'expand') button.setAttribute('aria-haspopup', 'dialog');
      if (action === 'layers') {
        button.setAttribute('aria-haspopup', 'dialog');
        button.setAttribute('aria-expanded', 'false');
      }
      tools.appendChild(button);
    }

    let map = null;
    let currentSession = '';
    let ready = false;
    let mode = initialMode;
    let pendingCommands = [];
    let layerItems = [];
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
    const layerButton = tools.querySelector('[data-map-preview-action="layers"]');
    const renderLayers = () => {
      const filter = layerSearch.value.trim().toLocaleLowerCase();
      const filteredLayers = layerItems.filter((layer) => !filter || layer.label.toLocaleLowerCase().includes(filter));
      const visibleCount = layerItems.filter((layer) => layer.visible).length;
      layerCount.textContent = t('Showing {0} of {1}; {2} visible', [filteredLayers.length, layerItems.length, visibleCount]);
      layerList.replaceChildren();
      filteredLayers.forEach((layer) => {
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.checked = layer.visible !== false;
        checkbox.dataset.layerId = layer.id;
        const text = document.createElement('span');
        text.textContent = layer.label;
        label.append(checkbox, text);
        layerList.appendChild(label);
      });
      layerEmpty.hidden = filteredLayers.length > 0;
      layerEmpty.textContent = layerItems.length && filter ? labels.layerNoMatch : labels.layerEmpty;
      layerList.hidden = filteredLayers.length === 0;
      const allVisible = layerItems.every((layer) => layer.visible !== false);
      const allHidden = layerItems.every((layer) => layer.visible === false);
      layerReset.disabled = !layerItems.length || allVisible;
      layerHideAll.disabled = !layerItems.length || allHidden;
      if (layerButton) layerButton.disabled = !ready || !layerItems.length;
    };
    const toggleLayerPopover = (show) => {
      layerPopover.hidden = !show;
      layerButton?.setAttribute('aria-expanded', String(show));
      if (show) layerSearch.focus();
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
      closeDialog(dialog);
      if (!destroyed) root.dataset.mode = 'compact';
      try { returnFocus?.focus?.({ preventScroll: true }); } catch { /* source control may have been rerendered */ }
      returnFocus = null;
    };
    const open = () => {
      if (dialog.open || dialog.hasAttribute('open')) return;
      returnFocus = document.activeElement;
      openDialog(dialog);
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
        post({ type: 'map-preview:layers-get' });
        renderLayers();
        emit('ready', { session: currentSession, map });
      } else if (data.type === 'map-preview:layers' && data.session === currentSession) {
        layerItems = Array.isArray(data.layers) ? data.layers.map((layer) => ({
          id: String(layer.id), label: String(layer.label || ''), visible: layer.visible !== false,
        })) : [];
        renderLayers();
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
      else if (action === 'layers') toggleLayerPopover(layerPopover.hidden);
      else if (action === 'expand') open();
    };
    const onLayerChange = (event) => {
      const input = event.target.closest('[data-layer-id]');
      if (!input || !layerList.contains(input)) return;
      const layer = layerItems.find((item) => item.id === input.dataset.layerId);
      if (!layer) return;
      layer.visible = input.checked;
      renderLayers();
      post({ type: 'map-preview:layer-set', id: layer.id, visible: layer.visible });
    };
    const onLayerReset = () => {
      layerItems = layerItems.map((layer) => ({ ...layer, visible: true }));
      renderLayers();
      post({ type: 'map-preview:layers-reset' });
    };
    const onLayerHideAll = () => {
      layerItems = layerItems.map((layer) => ({ ...layer, visible: false }));
      renderLayers();
      post({ type: 'map-preview:layers-hide-all' });
    };
    const onLayerSearch = () => renderLayers();
    const onOutsideClick = (event) => {
      if (!layerPopover.hidden && !layerPopover.contains(event.target) && !layerButton?.contains(event.target)) toggleLayerPopover(false);
    };
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && !layerPopover.hidden) {
        toggleLayerPopover(false);
        layerButton?.focus();
      }
    };
    const onDialogClick = (event) => { if (event.target === dialog) close(); };
    const onCancel = (event) => { event.preventDefault(); close(); };

    root.addEventListener('click', onClick);
    layerList.addEventListener('change', onLayerChange);
    layerReset.addEventListener('click', onLayerReset);
    layerHideAll.addEventListener('click', onLayerHideAll);
    layerSearch.addEventListener('input', onLayerSearch);
    document.addEventListener('click', onOutsideClick);
    document.addEventListener('keydown', onKeyDown);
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
        // <dialog> без имени читается как «диалог» без контекста: имя
        // повторяет заголовок, который видит пользователь.
        dialog.setAttribute('aria-label', text);
        iframe.title = text;
        return api;
      },
      setMap(definition = {}) {
        const mapUrl = String(definition.url || '').trim();
        map = { ...definition, url: mapUrl };
        currentSession = createSessionId();
        ready = false;
        pendingCommands = [];
        layerItems = [];
        layerSearch.value = '';
        toggleLayerPopover(false);
        renderLayers();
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
        layerList.removeEventListener('change', onLayerChange);
        layerReset.removeEventListener('click', onLayerReset);
        layerHideAll.removeEventListener('click', onLayerHideAll);
        layerSearch.removeEventListener('input', onLayerSearch);
        document.removeEventListener('click', onOutsideClick);
        document.removeEventListener('keydown', onKeyDown);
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

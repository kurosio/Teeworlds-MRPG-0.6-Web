(() => {
  const createElementFromHTML = (html) => {
    const template = document.createElement('template');
    template.innerHTML = html.trim();
    return template.content.firstChild;
  };

  const mountToastContainer = ({ id = 'toast-container', className = 'editor-toast-container', parent = document.body } = {}) => {
    let container = document.getElementById(id);
    if (!container) {
      container = document.createElement('div');
      container.id = id;
      container.className = className;
      parent.appendChild(container);
    }
    return container;
  };

  const mountModal = ({ id, html, parent = document.body }) => {
    let modal = document.getElementById(id);
    if (!modal) {
      modal = createElementFromHTML(html);
      parent.appendChild(modal);
    }
    return modal;
  };

  // One lifecycle for every non-native modal in Editor Studio. The content remains
  // owned by its page; visibility, Escape/backdrop handling and focus are shared here.
  const activeModals = [];
  const modalControllers = new WeakMap();
  const MODAL_FOCUSABLE = [
    'a[href]', 'area[href]', 'button:not([disabled])', 'input:not([disabled]):not([type="hidden"])',
    'select:not([disabled])', 'textarea:not([disabled])', 'iframe', '[tabindex]:not([tabindex="-1"])',
    '[contenteditable="true"]'
  ].join(',');

  const bindModal = (element, cfg = {}) => {
    if (!element?.addEventListener) return null;
    const existing = modalControllers.get(element);
    if (existing) return existing;

    const hiddenClass = cfg.hiddenClass === undefined ? 'hidden' : cfg.hiddenClass;
    const visibleClass = cfg.visibleClass === undefined ? 'flex' : cfg.visibleClass;
    const closeSelector = cfg.closeSelector === false ? '' : (cfg.closeSelector || '[data-modal-close]');
    const closeOnBackdrop = cfg.closeOnBackdrop !== false;
    const closeOnEscape = cfg.closeOnEscape !== false;
    const trapFocus = cfg.trapFocus !== false;
    let opened = false;
    let destroyed = false;
    let returnFocus = null;

    const isTop = () => activeModals[activeModals.length - 1] === controller;
    const focusable = () => Array.from(element.querySelectorAll(MODAL_FOCUSABLE)).filter(node =>
      !node.hidden && !node.disabled && node.getAttribute('aria-disabled') !== 'true' &&
      !node.closest('[hidden], [aria-hidden="true"]')
    );

    const focusInitial = () => {
      const configured = typeof cfg.initialFocus === 'function'
        ? cfg.initialFocus(element)
        : typeof cfg.initialFocus === 'string'
          ? element.querySelector(cfg.initialFocus)
          : cfg.initialFocus;
      const target = configured?.focus ? configured : focusable()[0] || element;
      if (target === element && !element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1');
      target.focus?.({ preventScroll: true });
    };

    const onKeydown = event => {
      if (!opened || !isTop()) return;
      if (event.key === 'Escape' && closeOnEscape) {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== 'Tab' || !trapFocus) return;

      const items = focusable();
      if (!items.length) {
        event.preventDefault();
        if (!element.hasAttribute('tabindex')) element.setAttribute('tabindex', '-1');
        element.focus?.({ preventScroll: true });
        return;
      }
      const first = items[0];
      const last = items[items.length - 1];
      if (event.shiftKey && (document.activeElement === first || !element.contains(document.activeElement))) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !element.contains(document.activeElement))) {
        event.preventDefault();
        first.focus();
      }
    };

    const onBackdropClick = event => {
      if (closeOnBackdrop && event.target === element) close();
    };

    const onCloseControl = event => {
      if (!closeSelector) return;
      const button = event.target?.closest?.(closeSelector);
      if (!button || !element.contains(button)) return;
      event.preventDefault();
      close();
    };

    const open = (trigger) => {
      if (destroyed) return false;
      if (!opened) {
        returnFocus = trigger?.focus ? trigger : document.activeElement;
        opened = true;
        const existing = activeModals.indexOf(controller);
        if (existing >= 0) activeModals.splice(existing, 1);
        activeModals.push(controller);
        if (hiddenClass) element.classList.remove(hiddenClass);
        if (visibleClass) element.classList.add(visibleClass);
        element.setAttribute('aria-hidden', 'false');
        document.addEventListener('keydown', onKeydown, true);
        cfg.onOpen?.(element);
      } else {
        const existing = activeModals.indexOf(controller);
        if (existing >= 0) {
          activeModals.splice(existing, 1);
          activeModals.push(controller);
        }
      }
      focusInitial();
      return true;
    };

    const close = ({ restoreFocus = cfg.restoreFocus !== false, force = false } = {}) => {
      if (!opened || destroyed) return false;
      if (!force && typeof cfg.canClose === 'function' && cfg.canClose(element) === false) return false;
      opened = false;
      const index = activeModals.indexOf(controller);
      if (index >= 0) activeModals.splice(index, 1);
      if (hiddenClass) element.classList.add(hiddenClass);
      if (visibleClass) element.classList.remove(visibleClass);
      element.setAttribute('aria-hidden', 'true');
      document.removeEventListener('keydown', onKeydown, true);
      const target = returnFocus;
      returnFocus = null;
      if (restoreFocus && target?.isConnected && !element.contains(target)) target.focus?.({ preventScroll: true });
      cfg.onClose?.(element);
      return true;
    };

    const controller = {
      element,
      open,
      close,
      isOpen: () => opened,
      destroy: () => {
        if (destroyed) return;
        close({ restoreFocus: false, force: true });
        destroyed = true;
        element.removeEventListener('click', onBackdropClick);
        element.removeEventListener('click', onCloseControl);
        modalControllers.delete(element);
      }
    };

    if (!element.hasAttribute('role')) element.setAttribute('role', 'dialog');
    if (!element.hasAttribute('aria-modal')) element.setAttribute('aria-modal', 'true');
    if (!element.hasAttribute('aria-hidden')) element.setAttribute('aria-hidden', hiddenClass && element.classList.contains(hiddenClass) ? 'true' : 'false');
    element.addEventListener('click', onBackdropClick);
    element.addEventListener('click', onCloseControl);
    modalControllers.set(element, controller);
    return controller;
  };

  const mountListContainer = ({ id, parent, className = '', emptyMessage }) => {
    let container = document.getElementById(id);
    if (!container) {
      container = document.createElement('div');
      container.id = id;
      if (className) {
        container.className = className;
      }
      parent.appendChild(container);
    }
    if (emptyMessage) {
      container.dataset.emptyMessage = emptyMessage;
    }
    return container;
  };

  const applyEmptyStateClass = (container, hasItems, emptyClass) => {
    if (!container || !emptyClass) return;
    container.classList.toggle(emptyClass, !hasItems);
  };


  const mountScenarioEditorUI = () => {
    // Вызов из <head> (до появления <body>) — откладываем монтирование до готовности DOM.
    if (!document.body) {
      document.addEventListener('DOMContentLoaded', mountScenarioEditorUI, { once: true });
      return;
    }

    mountToastContainer({ id: 'toast-container' });

    mountModal({
      id: 'modal-backdrop',
      html: `
        <div id="modal-backdrop" class="hidden fixed inset-0 editor-modal-backdrop z-[200] flex justify-center items-center p-4">
          <div id="modal-content" class="editor-modal-content editor-modal-shell w-full max-w-4xl">
            <div class="editor-modal-head">
              <div class="editor-modal-head-main">
                <i id="modal-icon" class="editor-modal-icon fa-solid fa-puzzle-piece" aria-hidden="true"></i>
                <h3 id="modal-title" class="editor-modal-title">Editing</h3>
              </div>
              <button type="button" class="editor-icon-btn" data-modal-close title="Close"><i class="fa-solid fa-xmark"></i></button>
            </div>
            <div id="modal-form-container" class="editor-modal-body"></div>
            <div class="editor-modal-foot">
              <button id="modal-cancel" class="editor-btn editor-btn-secondary">Cancel</button>
              <button id="modal-save" class="editor-btn editor-btn-primary">Save</button>
            </div>
          </div>
        </div>
      `
    });

    mountModal({
      id: 'delete-group-modal-backdrop',
      html: `
        <div id="delete-group-modal-backdrop" class="hidden fixed inset-0 editor-modal-backdrop z-[300] flex justify-center items-center p-4">
          <div class="editor-modal-content editor-modal-shell w-full max-w-md">
            <div class="editor-modal-head">
              <div class="editor-modal-head-main">
                <i class="editor-modal-icon fa-solid fa-layer-group" aria-hidden="true"></i>
                <h3 class="editor-modal-title">Delete the group</h3>
              </div>
            </div>
            <div class="editor-modal-body">
              <p class="editor-muted-text text-sm">Choose whether to delete only the group frame or the scenario steps inside it as well.</p>
              <p data-delete-group-warning class="sc-delete-group-warning" hidden></p>
            </div>
            <div class="editor-modal-foot">
              <button id="delete-group-cancel-btn" class="editor-btn editor-btn-secondary">Cancel</button>
              <button id="delete-group-only-btn" class="editor-btn editor-btn-secondary">Group only</button>
              <button id="delete-group-and-steps-btn" class="editor-btn editor-btn-danger">Group and steps</button>
            </div>
          </div>
        </div>
      `
    });
  };

  /**
   * Notifications (toasts)
   * Unified helper so editors can call EditorCore.UI.toast(...)
   */


  const scenarioOverlayCleanups = new WeakMap();

  const mountScenarioFieldOverlay = ({ id = 'scenario-field-overlay', parent = document.body } = {}) => {
    let modal = document.getElementById(id);
    if (modal) return modal;
    modal = createElementFromHTML(`
      <div id="${id}" class="hidden fixed inset-0 editor-modal-backdrop z-[520]">
        <div class="editor-modal-content editor-scenario-overlay-panel">
          <div class="editor-scenario-overlay-header">
            <div class="editor-scenario-overlay-title-wrap">
              <div class="editor-scenario-overlay-title" data-role="title">Scenario editor</div>
              <div class="editor-muted-text text-xs" data-role="subtitle">Changes are applied only after pressing “Apply”</div>
            </div>
            <div class="editor-scenario-overlay-controls">
              <button type="button" class="editor-icon-btn" title="Close" data-role="close" data-modal-close><i class="fa-solid fa-xmark"></i></button>
            </div>
          </div>
          <div class="editor-scenario-overlay-body">
            <iframe class="editor-scenario-overlay-frame" data-role="frame" src="about:blank"></iframe>
          </div>
        </div>
      </div>
    `);
    parent.appendChild(modal);
    return modal;
  };

  const openScenarioFieldOverlay = (cfg = {}) => {
    const modal = mountScenarioFieldOverlay();
    const frame = modal.querySelector('[data-role="frame"]');
    const titleEl = modal.querySelector('[data-role="title"]');
    const closeBtn = modal.querySelector('[data-role="close"]');
    const controller = bindModal(modal, {
      initialFocus: closeBtn,
      onClose: () => {
        const cleanup = scenarioOverlayCleanups.get(modal);
        scenarioOverlayCleanups.delete(modal);
        cleanup?.();
      },
    });

    // Reopening an active editor first releases the previous iframe/message session.
    if (controller.isOpen()) controller.close();

    const requestedMode = String(cfg.mode || 'universal').toLowerCase();
    const initialMode = requestedMode === 'dungeon' || requestedMode === 'world'
      ? requestedMode
      : 'universal';
    if (titleEl) titleEl.textContent = cfg.title || 'Scenario editor';

    const onMessage = (event) => {
      if (event.source !== frame.contentWindow || event.origin !== window.location.origin) return;
      const data = event.data || {};
      if (data?.type === 'scenario-editor:ready') {
        frame.contentWindow?.postMessage({
          type: 'scenario-editor:init',
          mode: initialMode,
          worldId: cfg.worldId !== null && cfg.worldId !== undefined && String(cfg.worldId) !== '' &&
            Number.isSafeInteger(Number(cfg.worldId)) && Number(cfg.worldId) >= 0
            ? Number(cfg.worldId)
            : null,
          scenarioText: String(cfg.scenarioText || ''),
        }, window.location.origin);
      }
      if (data?.type === 'scenario-editor:apply') {
        try {
          if (typeof cfg.onApply === 'function') cfg.onApply(String(data.scenarioText || ''));
        } finally {
          controller.close();
        }
      }
      if (data?.type === 'scenario-editor:close') controller.close();
    };

    scenarioOverlayCleanups.set(modal, () => {
      frame.src = 'about:blank';
      window.removeEventListener('message', onMessage);
    });
    window.addEventListener('message', onMessage);

    const rawWorldId = Number(cfg.worldId);
    const worldParam = cfg.worldId !== null && cfg.worldId !== undefined && String(cfg.worldId) !== '' &&
      Number.isSafeInteger(rawWorldId) && rawWorldId >= 0 ? `&world=${rawWorldId}` : '';
    frame.src = `scenario-editor.html?embed=1&mode=${encodeURIComponent(initialMode)}${worldParam}`;
    controller.open();
  };

  const toast = (message, type = 'success', opts = {}) => {
    // In guest mode nothing is written to the database: a "saved" toast would be a lie.
    // Editors keep their generic texts, the wording is adapted in one place.
    if (type === 'success' && window.EditorCore?.Guest?.isGuest?.()) {
      const draftText = {
        'Saved': 'Added to the request draft',
        'Created': 'New record in the request draft',
        'Deleted': 'Deletion added to the request draft',
        'Changes saved': 'Changes added to the request draft',
      }[String(message)];
      if (draftText) {
        message = draftText;
        type = 'info';
      }
    }
    if (window.EditorCore?.utils?.showToast) {
      return window.EditorCore.utils.showToast(message, type, {
        // Theme-friendly defaults
        baseClass: opts.baseClass || 'editor-modal-content border editor-hairline px-4 py-3 rounded-xl shadow-lg transition-all duration-300 transform translate-x-full',
        successClass: opts.successClass || 'border-emerald-400/30',
        warningClass: opts.warningClass || 'border-amber-400/30',
        infoClass: opts.infoClass || 'border-sky-400/30',
        errorClass: opts.errorClass || 'border-red-400/30',
        ttl: typeof opts.ttl === 'number' ? opts.ttl : 2800,
        containerId: opts.containerId || 'toast-container'
      });
    }
  };

  /**
   * Tabs (editor-agnostic)
   * @param {HTMLElement} root
   * @param {{tabs:Array<{id:string,title:string,icon?:string}>, active?:string, onChange?:(id:string)=>void}} cfg
   */
  const mountTabs = (root, cfg = {}) => {
    if (!root) return null;
    const tabs = Array.isArray(cfg.tabs) ? cfg.tabs : [];
    if (!tabs.length) {
      root.replaceChildren();
      return { getActive: () => '', setActive: () => false, destroy: () => root.replaceChildren() };
    }

    const validIds = new Set(tabs.map(tab => String(tab?.id ?? '')).filter(Boolean));
    const state = { active: validIds.has(String(cfg.active ?? '')) ? String(cfg.active) : String(tabs[0].id) };
    const useRoot = cfg.useRoot === true;
    const wrap = useRoot ? root : document.createElement('div');
    const buttonClass = cfg.buttonClass || 'editor-btn editor-btn-secondary';
    const activeClass = cfg.activeClassName === undefined ? 'active' : String(cfg.activeClassName || '');
    const tabRole = cfg.buttonRole === false ? '' : (cfg.buttonRole || 'tab');
    const role = cfg.role === false ? '' : (cfg.role || 'tablist');
    const keyboard = cfg.keyboard !== false;
    const buttons = new Map();

    const update = () => {
      for (const [id, button] of buttons) {
        const active = id === state.active;
        button.classList.toggle(activeClass, !!active && !!activeClass);
        if (tabRole) {
          button.setAttribute('aria-selected', active ? 'true' : 'false');
          button.tabIndex = active ? 0 : -1;
        }
      }
    };

    const setActive = (id, notify = false, focus = false) => {
      const next = String(id ?? '');
      if (!validIds.has(next)) return false;
      const changed = next !== state.active;
      state.active = next;
      update();
      if (focus) buttons.get(next)?.focus();
      if (notify && changed && typeof cfg.onChange === 'function') cfg.onChange(next);
      return changed;
    };

    if (useRoot) {
      root.replaceChildren();
      if (cfg.containerClass) root.classList.add(...String(cfg.containerClass).trim().split(/\s+/).filter(Boolean));
    } else {
      root.replaceChildren();
      wrap.className = cfg.containerClass || 'flex flex-wrap gap-2';
      root.appendChild(wrap);
    }
    if (role) wrap.setAttribute('role', role);
    if (cfg.ariaLabel) wrap.setAttribute('aria-label', String(cfg.ariaLabel));

    for (const tab of tabs) {
      if (!tab || !validIds.has(String(tab.id))) continue;
      const id = String(tab.id);
      const button = document.createElement('button');
      button.type = 'button';
      button.className = tab.className || buttonClass;
      if (tabRole) button.setAttribute('role', tabRole);
      button.dataset.tabId = id;
      if (tab.disabled) button.disabled = true;
      if (tab.title) button.title = String(tab.title);

      if (tab.icon) {
        const icon = document.createElement('i');
        icon.className = `fa-solid ${String(tab.icon)}`;
        icon.setAttribute('aria-hidden', 'true');
        button.appendChild(icon);
      }
      const label = document.createElement('span');
      label.textContent = String(tab.title ?? id);
      button.appendChild(label);

      if (tab.badgeId || tab.badge !== undefined && tab.badge !== null) {
        const badge = document.createElement('span');
        if (tab.badgeId) badge.id = String(tab.badgeId);
        badge.className = tab.badgeClassName || cfg.badgeClassName || 'editor-tab-count';
        badge.textContent = String(tab.badge ?? '');
        if (tab.badgeLabel) badge.setAttribute('aria-label', String(tab.badgeLabel));
        if (tab.badgeData && typeof tab.badgeData === 'object') {
          for (const [key, value] of Object.entries(tab.badgeData)) {
            if (/^[a-z][a-z0-9-]*$/i.test(key) && value != null) badge.dataset[key] = String(value);
          }
        }
        button.appendChild(badge);
      }

      if (tab.data && typeof tab.data === 'object') {
        for (const [key, value] of Object.entries(tab.data)) {
          if (!/^[a-z][a-z0-9-]*$/i.test(key) || value == null) continue;
          button.dataset[key] = String(value);
        }
      }
      if (tab.panelId) button.setAttribute('aria-controls', String(tab.panelId));
      if (tabRole) button.setAttribute('aria-selected', id === state.active ? 'true' : 'false');
      button.tabIndex = tabRole ? (id === state.active ? 0 : -1) : 0;
      button.addEventListener('click', () => setActive(id, true));
      buttons.set(id, button);
      wrap.appendChild(button);
    }

    if (keyboard && tabRole) {
      wrap.addEventListener('keydown', event => {
        if (!['ArrowRight', 'ArrowLeft', 'Home', 'End'].includes(event.key)) return;
        const enabled = tabs.map(tab => String(tab?.id ?? '')).filter(id =>
          buttons.has(id) && !buttons.get(id).disabled
        );
        if (!enabled.length) return;
        const current = Math.max(0, enabled.indexOf(state.active));
        const index = event.key === 'Home' ? 0
          : event.key === 'End' ? enabled.length - 1
            : (current + (event.key === 'ArrowRight' ? 1 : -1) + enabled.length) % enabled.length;
        event.preventDefault();
        setActive(enabled[index], true, true);
      });
    }

    update();
    return {
      getActive: () => state.active,
      setActive: id => setActive(id),
      destroy: () => root.replaceChildren()
    };
  };

  /**
   * Date/Time picker in a modal (reusable).
   * Uses the shared modal styling from editor-theme.css.
   * @param {{title?:string, valueSec?:number, onApply?:(sec:number)=>void, withTime?:boolean}} cfg
   */
  const openDateTimeModal = (cfg = {}) => {
    const id = 'editor-datetime-modal';
    mountModal({
      id,
      html: `
        <div id="${id}" class="fixed inset-0 z-[500] items-center justify-center hidden editor-modal-backdrop">
          <div class="editor-modal-content p-6 w-full max-w-md">
            <h3 class="text-xl font-bold mb-4" id="${id}-title"></h3>
            <div class="space-y-2">
              <label class="editor-label">Date and time</label>
              <input id="${id}-input" type="datetime-local" class="w-full form-input" />
              <div class="editor-muted-text text-sm">Stored as Unix time (seconds).</div>
            </div>
            <div class="flex justify-end gap-2 mt-6">
              <button id="${id}-cancel" type="button" class="editor-btn editor-btn-secondary" data-modal-close>Cancel</button>
              <button id="${id}-apply" class="editor-btn editor-btn-primary">Apply</button>
            </div>
          </div>
        </div>
      `
    });

    const modal = document.getElementById(id);
    const title = document.getElementById(`${id}-title`);
    const input = document.getElementById(`${id}-input`);
    const cancel = document.getElementById(`${id}-cancel`);
    const apply = document.getElementById(`${id}-apply`);

    const toLocalInput = (sec) => {
      if (!sec) return '';
      const d = new Date(sec * 1000);
      const pad = (n) => String(n).padStart(2, '0');
      const yyyy = d.getFullYear();
      const mm = pad(d.getMonth() + 1);
      const dd = pad(d.getDate());
      const hh = pad(d.getHours());
      const mi = pad(d.getMinutes());
      return `${yyyy}-${mm}-${dd}T${hh}:${mi}`;
    };

    title.textContent = cfg.title || 'Pick a date';
    input.value = toLocalInput(Number(cfg.valueSec || 0));

    const controller = bindModal(modal, { initialFocus: input });
    apply.onclick = () => {
      const dt = input.value ? new Date(input.value) : null;
      const sec = dt ? Math.floor(dt.getTime() / 1000) : 0;
      if (typeof cfg.onApply === 'function') cfg.onApply(Number.isFinite(sec) ? sec : 0);
      controller.close();
    };

    controller.open();
  };

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.UI = {
    mountToastContainer,
    mountModal,
    bindModal,
    mountListContainer,
    applyEmptyStateClass,
    mountScenarioEditorUI,
    toast,
    mountTabs,
    openDateTimeModal,
    mountScenarioFieldOverlay,
    openScenarioFieldOverlay
  };
})();

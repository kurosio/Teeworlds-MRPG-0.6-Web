/* Persistent, editor-wide notices. Notices remain until the server-side condition is resolved. */
(() => {
  const core = (window.EditorCore = window.EditorCore || {});
  if (core.SystemNotifications) return;

  const API = 'api/map-theme.php?action=notifications';
  const t = (key, args = []) => core.I18n?.t?.(key, args) || key.replace(/\{(\d+)\}/g, (_, index) => String(args[Number(index)] ?? ''));
  let root = null;
  let inFlight = false;
  let lastNotices = [];

  /**
   * Notices are editor-wide: index.html (the studio shell) already mounts this
   * block, so a page opened inside a shell iframe must not mount a second copy
   * — the duplicate pushed the tab content down and read as a double message.
   * Standalone (top-level) editor pages keep their own copy.
   */
  const framed = () => { try { return window.top !== window.self; } catch { return true; } };

  /**
   * The shell never scrolls (body overflow:hidden, .studio-app viewport-high),
   * so the in-flow aside would push the app past the window bottom. Shrink the
   * app by the measured notice height; standalone pages are unaffected.
   */
  function syncLayout() {
    try {
      const visible = Boolean(root?.isConnected && !root.hidden);
      document.documentElement.style.setProperty('--system-notices-h', `${visible ? root.offsetHeight : 0}px`);
      document.body.classList.toggle('has-system-notices', visible);
    } catch { /* layout is cosmetic; the notices themselves stay visible */ }
  }

  const text = (tag, className, value) => {
    const node = document.createElement(tag);
    if (className) node.className = className;
    node.textContent = value;
    return node;
  };

  function mount() {
    if (root?.isConnected) return root;
    root = document.createElement('aside');
    root.className = 'editor-system-notices';
    root.hidden = true;
    root.setAttribute('aria-label', t('Important editor notices'));
    root.setAttribute('aria-live', 'assertive');
    root.setAttribute('aria-atomic', 'false');
    root.addEventListener('click', async event => {
      const button = event.target.closest?.('button[data-repair]');
      if (!button || button.disabled) return;
      const operation = button.dataset.repair;
      const rebuild = operation === 'rebuild';
      const prompt = rebuild
        ? t('Rebuild every applied theme from its current baseline?')
        : t('Update all maps from their baselines? Applied themes will be removed and those maps will return to Base.');
      if (!window.confirm(prompt)) return;
      button.disabled = true;
      button.textContent = t('Working…');
      try {
        const response = await core.Http?.json?.('api/map-theme.php', {
          method: 'POST', body: { action: rebuild ? 'bulk-rebuild-themes' : 'bulk-update-maps' }, timeout: 120000,
        });
        const payload = response?.data;
        if (!response?.ok || payload?.ok !== true) throw new Error(response?.error || t('Bulk map repair failed.'));
        const failed = Number(payload.failed || 0);
        button.textContent = failed ? t('Completed with {0} errors', [failed]) : t('Complete');
        await refresh();
      } catch (error) {
        button.disabled = false;
        button.textContent = t('Retry');
        button.title = error?.message || t('Bulk map repair failed.');
      }
    });
    document.body.prepend(root);
    return root;
  }

  function render(notices) {
    lastNotices = Array.isArray(notices) ? notices.filter(item => item && typeof item === 'object') : [];
    const host = mount();
    host.replaceChildren();
    host.hidden = lastNotices.length === 0;
    if (!lastNotices.length) { syncLayout(); return; }

    const heading = text('strong', 'editor-system-notices-heading', t('Important editor notices'));
    const list = document.createElement('div');
    list.className = 'editor-system-notices-list';
    list.setAttribute('role', 'list');
    for (const notice of lastNotices) {
      const row = document.createElement('section');
      row.className = `editor-system-notice editor-system-notice--${/^(warning|error|info)$/.test(notice.severity) ? notice.severity : 'info'}`;
      row.setAttribute('role', 'listitem');
      const copy = document.createElement('div');
      copy.className = 'editor-system-notice-copy';
      const title = notice.kind === 'theme-base-outdated'
        ? t('Map theme needs rebuilding')
        : notice.kind === 'maps-outdated' ? t('Maps need updating') : String(notice.title || t('Important notice'));
      const message = notice.kind === 'theme-base-outdated'
        ? t('The base map for {0} changed after theme “{1}” was applied. Rebuild the theme so the live map uses the updated base.', [notice.worldName || notice.worldId, notice.themeName || ''])
        : notice.kind === 'maps-outdated'
          ? t('Map {0} changed outside the editor. Update maps from baseline or inspect it first.', [notice.worldName || notice.worldId])
          : String(notice.message || title);
      copy.append(text('strong', '', title), text('span', '', message));
      row.appendChild(copy);
      const action = document.createElement('button');
      action.type = 'button';
      action.className = 'editor-btn editor-btn-primary editor-btn--sm editor-system-notice-action';
      action.dataset.repair = notice.kind === 'theme-base-outdated' ? 'rebuild' : 'update';
      action.textContent = notice.kind === 'theme-base-outdated' ? t('Rebuild all themes') : t('Update all maps');
      row.appendChild(action);
      if (typeof notice.href === 'string' && notice.href.trim()) {
        const open = document.createElement('a');
        open.className = 'editor-btn editor-btn-secondary editor-btn--sm editor-system-notice-action';
        open.href = notice.href;
        open.target = '_blank';
        open.rel = 'noopener';
        open.textContent = t('Open map styles');
        row.appendChild(open);
      }
      list.appendChild(row);
    }
    host.append(heading, list);
    syncLayout();
  }

  async function refresh() {
    if (framed()) return lastNotices;
    if (inFlight || document.visibilityState === 'hidden') return lastNotices;
    inFlight = true;
    try {
      const response = await core.Http?.json?.(API);
      if (!response?.ok) return lastNotices;
      const payload = response.data;
      if (payload?.ok === true && Array.isArray(payload.notifications)) render(payload.notifications);
    } catch { /* Notifications are additive; an offline editor stays usable. */ }
    finally { inFlight = false; }
    return lastNotices;
  }

  core.SystemNotifications = Object.freeze({ refresh, get current() { return [...lastNotices]; } });
  const start = () => {
    if (framed()) return;
    mount();
    refresh();
    if (typeof ResizeObserver === 'function') new ResizeObserver(() => syncLayout()).observe(root);
    else window.addEventListener('resize', syncLayout);
    window.setInterval(refresh, 60000);
    document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', start, { once: true });
  else start();
})();

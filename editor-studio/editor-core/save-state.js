// Универсальный индикатор состояния сохранения для всех редакторов.
//
// Один и тот же набор состояний во всех CRUD-редакторах: «Сохранено»,
// «Есть несохранённые изменения», «Сохранение…», «Только что сохранено»,
// «Ошибка сохранения» и «Черновик / на проверке». Смысл передаётся текстом и
// иконкой, а не только цветом, а изменения объявляются через aria-live.
//
// Модуль не зависит от остальных частей editor-core, поэтому его можно
// использовать и в лёгких редакторах без DbEditor.
(() => {
  if (typeof window === 'undefined') return;

  const STATES = {
    saved: { label: 'Saved', icon: 'fa-check', tone: 'ok' },
    dirty: { label: 'Unsaved changes', icon: 'fa-pen', tone: 'warn' },
    saving: { label: 'Saving…', icon: 'fa-spinner', tone: 'busy' },
    savedNow: { label: 'Saved just now', icon: 'fa-circle-check', tone: 'ok' },
    error: { label: 'Save failed', icon: 'fa-triangle-exclamation', tone: 'err' },
    draft: { label: 'Draft — awaiting review', icon: 'fa-hourglass-half', tone: 'warn' },
  };

  const normalize = (name) => (STATES[name] ? name : 'saved');

  const escapeHtml = (value) => String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

  /**
   * Создаёт индикатор. `host` — готовый элемент страницы, иначе используется
   * `nextTo` (кнопка Save): чип встаёт слева от неё в той же панели действий.
   * Без обоих элемент просто не создаётся, и все методы становятся no-op —
   * редактор без индикатора продолжает работать.
   */
  const create = ({ host = null, nextTo = null, state = 'saved', hideDelay = 4000, onState = null, onRetry = null } = {}) => {
    let el = host || null;
    if (!el && nextTo?.parentElement) {
      const parent = nextTo.parentElement;
      // Не плодим второй чип, если он уже создан (например, DbEditor успел
      // раньше, а страница создаёт свой трекер несохранённых правок).
      el = parent.querySelector?.('.editor-save-state') || null;
      if (!el) {
        el = (nextTo.ownerDocument || document).createElement('span');
        parent.insertBefore(el, nextTo);
      }
    }
    // Один DOM-элемент — один индикатор: страница и общий трекер правок могут
    // запросить его независимо, но состояние должно быть одно.
    if (el?.__editorSaveState) return el.__editorSaveState;
    let current = 'saved';
    let timer = null;
    let destroyed = false;

    if (el) {
      el.classList.add('editor-save-state');
      el.setAttribute('role', 'status');
      el.setAttribute('aria-live', 'polite');
      el.setAttribute('aria-atomic', 'true');
    }

    const render = (name, { detail = '', retry = false } = {}) => {
      if (!el || destroyed) return;
      const spec = STATES[name];
      el.dataset.state = name;
      el.classList.toggle('hidden', name === 'saved');
      el.setAttribute('aria-hidden', name === 'saved' ? 'true' : 'false');
      if (name === 'saved') {
        el.textContent = '';
        return;
      }
      const detailText = String(detail || '').trim();
      el.innerHTML = `<i class="fa-solid ${spec.icon}${name === 'saving' ? ' fa-spin' : ''}" aria-hidden="true"></i>`
        + `<span class="editor-save-state-text">${escapeHtml(spec.label)}</span>`
        + (name === 'error' && detailText ? `<span class="editor-save-state-detail">${escapeHtml(detailText)}</span>` : '');
      if (name === 'error' && (retry || typeof onRetry === 'function')) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'editor-save-state-retry';
        btn.textContent = 'Retry';
        btn.addEventListener('click', () => onRetry?.(api));
        el.appendChild(btn);
      }
    };

    const api = {
      el,
      get state() { return current; },
      /** Текст чипа без разметки — используется тестами и скринридерами. */
      get text() {
        if (!el || current === 'saved') return '';
        return (el.textContent || '').replace(/\s+/g, ' ').trim();
      },
      set(name, options = {}) {
        if (destroyed) return api;
        const next = normalize(name);
        // «Мягкое» обновление от общего трекера правок не должно стирать
        // осмысленный результат сохранения («только что сохранено», черновик):
        // трекер знает лишь «есть правки / нет правок».
        if (options.soft && next === 'saved' && (current === 'savedNow' || current === 'draft')) return api;
        current = next;
        if (timer != null) { clearTimeout(timer); timer = null; }
        render(current, options);
        if (current === 'savedNow' && hideDelay > 0) {
          timer = setTimeout(() => {
            timer = null;
            if (current === 'savedNow') { current = 'saved'; render('saved'); }
          }, hideDelay);
          timer?.unref?.();
        }
        try { onState?.(current, options); } catch { /* наблюдатель не должен ломать сохранение */ }
        return api;
      },
      destroy() {
        destroyed = true;
        if (timer != null) { clearTimeout(timer); timer = null; }
        el = null;
      },
    };

    if (el) el.__editorSaveState = api;
    render(current);
    return api;
  };

  /** Ярлыки состояний — только для чтения; полезно документации и тестам. */
  const labels = () => Object.fromEntries(Object.entries(STATES).map(([key, value]) => [key, value.label]));

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.SaveState = { create, labels, STATES };
})();

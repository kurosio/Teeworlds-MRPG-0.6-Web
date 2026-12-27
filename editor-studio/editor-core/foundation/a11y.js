// Общие правила доступности для всех страниц Studio.
//
// Кнопки-иконки в редакторах исторически подписывались только через `title`:
// подсказка видна мышью, но скринридер читает её не всегда, а мобильные
// браузеры не показывают вовсе. Здесь один раз на страницу:
//
//   • `title` копируется в `aria-label`, если своей подписи у кнопки нет;
//   • декоративные иконки внутри кнопок помечаются `aria-hidden`;
//   • то же применяется к элементам, добавленным позже (списки, карточки,
//     диалоги рисуются из JS после загрузки страницы).
//
// Явный `aria-label` всегда главнее `title` и никогда не перезаписывается.
(() => {
  if (typeof window === 'undefined' || typeof document === 'undefined') return;

  const CONTROL_SELECTOR = 'button, [role="button"], a[href], input[type="submit"], input[type="button"]';

  const isVisibleText = (element) => (element.textContent || '').replace(/\s+/g, ' ').trim().length > 0;

  /** Подпись элемента: явная > title > текст. */
  const labelOf = (element) => {
    const explicit = element.getAttribute('aria-label');
    if (explicit && explicit.trim()) return null;
    const title = (element.getAttribute('title') || '').trim();
    if (title) return title;
    return null;
  };

  const apply = (root) => {
    if (!root?.querySelectorAll) return;
    const nodes = [];
    if (root.matches?.(CONTROL_SELECTOR)) nodes.push(root);
    root.querySelectorAll?.(CONTROL_SELECTOR).forEach((el) => nodes.push(el));
    for (const element of nodes) {
      const label = labelOf(element);
      if (label) element.setAttribute('aria-label', label);
      // Иконка внутри подписанной кнопки не должна читаться дважды.
      const hasLabel = element.getAttribute('aria-label')?.trim() || isVisibleText(element);
      if (!hasLabel) continue;
      element.querySelectorAll(':scope > i[class*="fa-"]').forEach((icon) => icon.setAttribute('aria-hidden', 'true'));
    }
  };

  const start = () => {
    if (!document.documentElement) return;
    apply(document.documentElement);

    // Динамические списки: подписываем только добавленные поддеревья, целиком
    // document не пересканируем — иначе длинные таблицы тормозят.
    const observer = new MutationObserver((records) => {
      for (const record of records) {
        if (record.type === 'attributes') {
          if (record.attributeName === 'title') apply(record.target);
          continue;
        }
        for (const node of record.addedNodes) {
          if (node.nodeType === 1) apply(node);
        }
      }
    });
    observer.observe(document.documentElement, {
      childList: true,
      subtree: true,
      attributes: true,
      attributeFilter: ['title'],
    });
    window.EditorCore.a11y = { apply };
  };

  window.EditorCore = window.EditorCore || {};
  // Разметка до этого скрипта уже разобрана (page-loader подключает модули в
  // конце head), поэтому подписываем сразу; повторный проход после
  // DOMContentLoaded страхует страницы, где модуль подключён раньше разметки.
  start();
  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', () => apply(document.documentElement), { once: true });
  }
})();

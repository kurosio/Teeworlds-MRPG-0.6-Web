(() => {
  if (window.__editorCorePageLoader) return;
  window.__editorCorePageLoader = true;


  // Иконки — локальные (vendor/), шрифты — системные: редактор работает
  // офлайн и не ходит на CDN за стилями и шрифтами.
  //
  // Карточные модули мира (миров, окна карты, пикер позиции) требуются не
  // всем страницам: страницы, которые пользуются редактором мирового
  // размещения, объявляют их на самом теге loader'а, например:
  //   <script src="editor-core/page-loader.js" data-map-modules="position-picker.js"></script>
  // Остальным страницам они не нужны — мы не грузим ~150 КБ лишнего JS и
  // лишний CSS позиции. Сами теги остаются строковыми константами, чтобы их
  // можно было сопоставить статически.
  const MAP_MODULE_TAGS = {
    'map-worlds.js': '<script src="editor-core/map-worlds.js"></script>',
    'point-map.js': '<script src="editor-core/point-map.js"></script>',
    'position-picker.js': '<script src="editor-core/position-picker.js"></script>',
    'map-preview.js': '<script src="editor-core/map-preview.js"></script>',
  };
  const MAP_MODULE_DEPENDENCIES = {
    'point-map.js': ['map-worlds.js'],
    'position-picker.js': ['map-worlds.js', 'point-map.js'],
  };
  const MAP_MODULE_ORDER = ['map-worlds.js', 'point-map.js', 'position-picker.js', 'map-preview.js'];
  const MAP_MODULE_STYLES = {
    'position-picker.js': '<link rel="stylesheet" href="editor-core/position-picker.css">',
    'map-preview.js': '<link rel="stylesheet" href="editor-core/map-preview.css">',
  };

  const requestedMapModules = () => {
    // document.currentScript — только во время синхронного исполнения loader'а;
    // fallback нужен для случаев, когда loader выполняется позже (iframe-сценарии).
    const tag = (typeof document !== 'undefined' && document.currentScript)
      || (typeof document !== 'undefined' && document.querySelector?.('script[src*="page-loader.js"]'));
    const raw = tag && typeof tag.getAttribute === 'function' ? tag.getAttribute('data-map-modules') : null;
    if (typeof raw !== 'string' || !raw.trim()) return [];
    const requested = new Set();
    const include = (name) => {
      if (!MAP_MODULE_TAGS[name] || requested.has(name)) return;
      (MAP_MODULE_DEPENDENCIES[name] || []).forEach(include);
      requested.add(name);
    };
    raw.split(/\s+/).forEach(include);
    return MAP_MODULE_ORDER.filter((name) => requested.has(name));
  };
  const mapModules = requestedMapModules();
  const mapScripts = mapModules.map((name) => MAP_MODULE_TAGS[name]);
  const mapLinks = [...new Set(mapModules.map((name) => MAP_MODULE_STYLES[name]).filter(Boolean))];

  const linkTags = [
    '<link rel="stylesheet" href="vendor/fontawesome/css/all.min.css">',
    '<link rel="stylesheet" href="editor-core/editor-theme.css">',
    ...mapLinks,
    '<link rel="stylesheet" href="editor-core/system-notifications.css">',
    '<link rel="stylesheet" href="editor-core/editor-template.css">',
    '<link rel="stylesheet" href="editor-core/tailwind.css">'
  ];

  /**
   * Теги языковых файлов строятся по манифесту `localization/index.js`, а не
   * перечислены здесь: добавили `lang_de.js` в манифест — он загрузится сам.
   */
  const languageTags = (registry) => {
    const files = Array.isArray(registry?.files) ? registry.files : [];
    return files.map((file) => `<script src="localization/${file}"></script>`);
  };

  // В document.write-пути манифест уже прочитан (index.js объявлен выше по
  // списку), поэтому языковые теги можно записать прямо в поток разбора.
  const LANGUAGE_PLACEHOLDER = '<script>'
    + 'window.EditorCoreLocalization && window.EditorCoreLocalization.files.forEach(function (file) {'
    + '  document.write("<script src=\\"localization/" + file + "\\"><\\/script>");'
    + '});'
    + '</script>';

  /**
   * Порядок подключения — это и есть карта ядра: слои идут сверху вниз, каждый
   * следующий может пользоваться предыдущими. Добавляя модуль, ставьте его в
   * свой слой, а не в конец списка.
   *
   *   1. Основа       — тема, сеть, утилиты
   *   2. Справочники  — манифест, словари значений, гостевые правки, диплинки
   *   3. Каркас       — реестр, поля, формы, диалоги
   *   4. Данные       — селекты из БД, CRUD, общий UI, значения по умолчанию
   *   5. Страница     — язык, помощники страниц, справка, бутстрап, синхронизация
   */
  const scriptTags = [
    // ── 1. Основа ────────────────────────────────────────────────────────────
    '<script src="editor-core/tailwind-theme.js"></script>',
    // Сетевой слой подключается первым: им пользуются все остальные модули.
    '<script src="editor-core/http.js"></script>',
    '<script src="editor-core/utils.js"></script>',

    // ── 2. Справочники и гостевые правки ─────────────────────────────────────
    '<script src="studio.manifest.js"></script>',
    '<script src="editor-core/reference-data.js"></script>',
    '<script src="editor-core/guest-mode.js"></script>',
    '<script src="editor-core/change-markers.js"></script>',
    '<script src="editor-core/request-context.js"></script>',
    // Ссылки «открыть запись» из вкладки «Запросы» (?record=&field=).
    '<script src="editor-core/deep-link.js"></script>',

    // ── 3. Каркас: реестр, поля, формы, диалоги ──────────────────────────────
    '<script src="editor-core/registry.js"></script>',
    '<script src="editor-core/core.js"></script>',
    '<script src="editor-core/field-renderer.js"></script>',
    '<script src="editor-core/dependent-select.js"></script>',
    '<script src="editor-core/form-runtime.js"></script>',
    '<script src="editor-core/dialog-editor.js"></script>',

    // ── 4. Данные: селекты из БД, CRUD и общий UI ────────────────────────────
    '<script src="editor-core/db-map.js"></script>',
    '<script src="editor-core/related-records.js"></script>',
    '<script src="editor-core/db.js"></script>',
    '<script src="editor-core/db-crud.js"></script>',
    '<script src="editor-core/ui.js"></script>',
    '<script src="editor-core/validation.js"></script>',
    '<script src="editor-core/ui-manager.js"></script>',
    '<script src="editor-core/defaults.js"></script>',
    // Единый индикатор «сохранено / есть правки / сохранение / ошибка».
    '<script src="editor-core/save-state.js"></script>',
    // ── 5. Из чего собирается страница ──────────────────────────────────────
    // Языки интерфейса: манифест папки `localization/` (какие файлы грузить и
    // какой язык по умолчанию), затем сами языковые файлы из манифеста, затем
    // движок перевода. Новый язык = файл `lang_xx.js` + строка в манифесте.
    '<script src="localization/index.js"></script>',
    LANGUAGE_PLACEHOLDER,
    '<script src="editor-core/i18n.js"></script>',
    '<script src="editor-core/system-notifications.js"></script>',
    '<script src="editor-core/page-kit.js"></script>',
    '<script src="editor-core/help.js"></script>',
    '<script src="editor-core/bootstrap.js"></script>',
    // Доступность: подписи icon-only кнопок и декоративные иконки.
    '<script src="editor-core/a11y.js"></script>',
    '<script src="editor-core/db-editor-runtime.js"></script>',
    // Выбор позиции: общие данные о мирах, окно карты и единый UI-элемент.
    // Загружаются только на страницах с data-map-modules (см. linkTags выше);
    // map-themes.js / map-templates.js подключает сама страница темы —
    // loader подключает их сюда не должен (сейчас они встроены в саму страницу).
    ...mapScripts,
    '<script src="editor-core/db-sync.js"></script>',
    // История изменений БД: модель вкладки «История» (подписи, различия, отмена).
    '<script src="editor-core/db-history.js"></script>',
    '<script src="editor-core/request-workbench.js"></script>',
    // Единая точка входа — EditorCore.bootstrapEditor(): она идемпотентна,
    // поэтому страницы зовут её напрямую и не держат глобальную копию.
    '<script>window.EditorCore?.bootstrapEditor?.();</script>'
  ];

  // Check the compiled stylesheet rather than a CDN runtime global.
  const isTailwindApplied = () => {
    const probe = document.createElement('div');
    probe.className = 'flex items-center';
    probe.style.cssText = 'position:absolute;left:-9999px;top:0';
    (document.body || document.documentElement).appendChild(probe);
    const applied = window.getComputedStyle(probe).display === 'flex';
    probe.remove();
    return applied;
  };

  const warnIfStylingMissing = () => {
    if (window.__editorStylingWarned) return;
    if (!document.body || isTailwindApplied()) return;
    window.__editorStylingWarned = true;
    const box = document.createElement('div');
    box.setAttribute('role', 'status');
    box.style.cssText = 'position:fixed;left:12px;bottom:12px;z-index:2147483001;max-width:420px;padding:10px 12px;'
      + 'border-radius:12px;font:13px/1.45 system-ui,sans-serif;color:#ffd7a3;background:#2a1f10;border:1px solid #7c5a25;'
      + 'display:flex;gap:8px;align-items:flex-start';
    box.innerHTML = '<span aria-hidden="true">⚠</span><span>Failed to load the local styles. '
      + 'The editor still works, but the interface may look simplified.</span>';
    box.addEventListener('click', () => box.remove());
    document.body?.appendChild(box);
    // Медленная сеть: если оформление всё же догрузилось — убираем предупреждение.
    window.setTimeout(() => { if (isTailwindApplied()) box.remove(); }, 12000);
  };

  // ── Непредвиденные ошибки ────────────────────────────────────────────────
  // Ошибка в одном обработчике не должна оставлять пользователя с «мёртвой»
  // кнопкой и пустым экраном: показываем одну понятную плашку, подробности
  // остаются в консоли разработчика.
  let reportedErrors = 0;
  const reportUnexpectedError = (detail) => {
    if (reportedErrors >= 3) return;
    reportedErrors += 1;
    console.error('[editor-studio]', detail);
    const toast = window.EditorCore?.UI?.toast;
    const text = 'Something went wrong. Reload the page; if the error repeats, tell the administrator.';
    if (typeof toast === 'function') toast(text, 'error');
  };

  if (!window.__editorErrorHooks) {
    window.__editorErrorHooks = true;
    window.addEventListener('unhandledrejection', (event) => {
      reportUnexpectedError(event?.reason || 'unhandled rejection');
    });
    window.addEventListener('error', (event) => {
      // Ресурсные ошибки (картинка, шрифт) не интересны пользователю.
      if (!(event instanceof ErrorEvent) || !event.message) return;
      reportUnexpectedError(event.error || event.message);
    });
  }

  if (document.readyState === 'loading') {
    document.write([...linkTags, ...scriptTags].join('\n'));
    window.setTimeout(warnIfStylingMissing, 4000);
    return;
  }

  const head = document.head || document.getElementsByTagName('head')[0] || document.documentElement;
  const body = document.body || document.getElementsByTagName('body')[0] || document.documentElement;

  const appendHtml = (html, parent) => {
    const template = document.createElement('template');
    template.innerHTML = html.trim();
    parent.appendChild(template.content.firstChild);
  };

  const appendScript = (tag) => new Promise((resolve, reject) => {
    const template = document.createElement('template');
    template.innerHTML = tag.trim();
    const source = template.content.firstChild;
    const script = document.createElement('script');
    for (const attr of source.attributes) script.setAttribute(attr.name, attr.value);
    script.textContent = source.textContent;
    if (!script.src) {
      body.appendChild(script);
      resolve();
      return;
    }
    script.async = false;
    script.addEventListener('load', resolve, { once: true });
    script.addEventListener('error', () => reject(new Error(`Could not load ${script.src}`)), { once: true });
    body.appendChild(script);
  });

  const loadScripts = async () => {
    // Dynamic scripts are async by default; awaiting each one preserves the
    // same dependency order as the document.write path above.
    for (const tag of scriptTags) {
      if (tag !== LANGUAGE_PLACEHOLDER) { await appendScript(tag); continue; }
      // Языковые файлы берём из манифеста уже загруженного реестра.
      for (const languageTag of languageTags(window.EditorCoreLocalization)) {
        await appendScript(languageTag);
      }
    }
  };

  linkTags.forEach(tag => appendHtml(tag, head));
  loadScripts().catch(reportUnexpectedError);
  window.setTimeout(warnIfStylingMissing, 4000);
})();

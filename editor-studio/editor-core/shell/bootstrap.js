(() => {
  const assertReady = () => {
    if (!window.EditorCore) throw new Error('EditorCore is missing.');
    if (!window.EditorCore.UI) throw new Error('EditorCore.UI is missing. Load ui.js first.');
    if (!window.EditorCore.defaults) throw new Error('EditorCore.defaults is missing. Load defaults.js.');
  };

  /**
   * One-liner setup for any editor page.
   * - mounts shared modals / toasts
   * - provides shared defaults (FieldRenderer options)
   */
  /**
   * page-loader.js подключает модули из <head> (через document.write), поэтому
   * bootstrapEditor() часто вызывается раньше появления <body>. Всё, что строит
   * DOM страницы, откладываем до DOMContentLoaded: иначе appendChild на null.
   */
  const whenBodyReady = (fn) => {
    if (document.readyState !== 'loading') {
      fn();
      return;
    }
    document.addEventListener('DOMContentLoaded', () => fn(), { once: true });
  };

  let initialization = null;
  const bootstrapEditor = () => {
    assertReady();
    if (initialization) return initialization;

    const ready = new Promise(resolve => whenBodyReady(resolve)).then(async () => {
      try {
        window.EditorCore.UI.mountScenarioEditorUI();
        // Core UI init (DB-backed selects, validation hints, etc.)
        if (window.EditorCore.UIManager?.init) {
          await window.EditorCore.UIManager.init(document);
        }

      } catch (error) {
        window.EditorCore.Page?.report?.('Editor initialization failed', error);
        window.EditorCore.Page?.toast?.('Some editor tools could not load. Refresh the page to retry.', 'error');
      }
    });

    initialization = {
      ready,
      fieldRenderOptions: window.EditorCore.defaults.getFieldRenderOptions(),
    };
    return initialization;
  };

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.bootstrapEditor = bootstrapEditor;
})();

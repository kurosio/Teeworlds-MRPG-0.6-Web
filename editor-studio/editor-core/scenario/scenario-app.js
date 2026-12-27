/* ============================================================
   Scenario editor bootstrap: creates the editor app, mounts it
   on DOMContentLoaded and keeps the top-chrome CSS variables in
   sync with the sticky header height.
   ============================================================ */
(() => {
    const ScenarioApp = EditorCore.createEditorApp({
        id: 'scenario-editor',
        state: {},
        init: async (app) => {
            // The shared modals and toasts are mounted by bootstrapEditor() once the body
            // exists; wait for it explicitly instead of relying on listener/microtask order.
            await EditorCore.bootstrapEditor?.()?.ready;
            EditorCore.UI.mountListContainer({
                id: 'navigator-tree',
                parent: document.getElementById('navigator-tree-root'),
                className: 'space-y-2'
            });
            const editor = new window.ScenarioEditor();
            app.state.editor = editor;
            editor.navigatorSearch?.addEventListener('input', () => editor.applyNavigatorFilter());
            EditorCore.Dirty.bindShellStatus(() => editor.dirty?.isDirty?.());
        }
    });

    document.addEventListener('DOMContentLoaded', () => {
        ScenarioApp.mount();
        if (window.__MRPG_TEST_HOOK__) window.__app = ScenarioApp;

        // Sync CSS vars with actual top chrome height (stable sticky header + navigator offset).
        const header = document.getElementById('scenario-header');
        const topChrome = document.getElementById('scenario-top-chrome');
        const syncTopVars = () => {
            if (header) {
                document.documentElement.style.setProperty('--scenario-header-h', `${header.offsetHeight}px`);
            }
            if (topChrome) {
                document.documentElement.style.setProperty('--scenario-top-h', `${topChrome.offsetHeight}px`);
            }
        };

        const throttled = window.EditorCore?.utils?.rafThrottle ? window.EditorCore.utils.rafThrottle(syncTopVars) : syncTopVars;
        syncTopVars();
        window.addEventListener('resize', throttled);

        if (window.ResizeObserver && topChrome) {
            const observer = new ResizeObserver(throttled);
            observer.observe(topChrome);
        }

        // In case fonts load late.
        setTimeout(syncTopVars, 80);
    });
})();

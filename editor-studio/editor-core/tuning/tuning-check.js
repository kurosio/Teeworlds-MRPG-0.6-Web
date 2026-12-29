window.attachTuningCheck = function (save, resource, read) {
  if (!save) return;
  const check = document.createElement('button');
  check.type = 'button';
  check.className = 'editor-btn editor-btn-secondary';
  check.textContent = 'Check';
  save.before(check);
  check.onclick = async () => {
    const row = {...read()};
    if (!Object.keys(row).length) return EditorCore.UI.toast('Select a record', 'warning');
    check.disabled = true;
    try {
      const result = await EditorCore.Http.json('api/balance.php?action=content', {method:'POST', body:{resource,row}});
      if (!result.ok) return EditorCore.UI.toast(result.error,'warning');
      const notices = [...(result.issues ?? []), ...(result.warnings ?? [])];
      const text = notices.length ? notices.join('\n') : result.missing || 'Check passed';
      const dialog = document.createElement('dialog');
      const title = document.createElement('strong');
      title.textContent = text;
      const metrics = document.createElement('pre');
      metrics.textContent = JSON.stringify(result.metrics ?? {},null,2);
      const close = document.createElement('button');
      close.textContent = 'Close';
      close.onclick = () => dialog.close();
      dialog.onclose = () => dialog.remove();
      dialog.append(title,metrics,close);
      document.body.append(dialog);
      dialog.showModal();
    } catch (e) {
      EditorCore.UI.toast(e?.message || 'Network error','warning');
    } finally { check.disabled = false; }
  };
};

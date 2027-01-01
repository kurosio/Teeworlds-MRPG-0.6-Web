window.attachTuningCheck = function (save, resource, read) {
  if (!save) return;
  const check = document.createElement('button');
  // Помощники диалогов живут в utils: второй showModal на открытом диалоге
  // бросает InvalidStateError, а в старых webview его нет вовсе. Если ядро
  // собрано не полностью (заглушка в тестах, старая сборка), работаем по месту.
  const openDialog = (dialog) => window.EditorCore.utils?.openDialog?.(dialog)
    ?? (dialog?.setAttribute?.('open', ''), false);
  const closeDialog = (dialog) => window.EditorCore.utils?.closeDialog?.(dialog)
    ?? (dialog?.hasAttribute?.('open')
      ? (dialog.removeAttribute('open'), dialog.dispatchEvent(new Event('close')), true)
      : false);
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
      dialog.setAttribute('aria-label', window.EditorCore?.I18n?.t?.('Check result') || 'Check result');
      const title = document.createElement('strong');
      title.textContent = text;
      const metrics = document.createElement('pre');
      metrics.textContent = JSON.stringify(result.metrics ?? {},null,2);
      const close = document.createElement('button');
      close.textContent = 'Close';
      close.onclick = () => closeDialog(dialog);
      dialog.onclose = () => dialog.remove();
      dialog.append(title);
      if (resource === 'crafts' && result.metrics?.units) {
        const summary = document.createElement('dl');
        const format = new Intl.NumberFormat(undefined, { maximumFractionDigits: 2 });
        for (const [key, label] of Object.entries({
          units: 'Batch size', fee_per_unit: 'Fee per unit', material_price_per_unit: 'Materials per unit',
          base_cost_per_unit: 'Total per unit', output_initial_price: 'Base output price',
          price_gap_per_unit: 'Base price minus costs',
        })) {
          const term = document.createElement('dt');
          const value = document.createElement('dd');
          term.textContent = label;
          value.textContent = result.metrics[key] == null ? 'Unavailable price' : format.format(result.metrics[key]);
          summary.append(term, value);
        }
        const note = document.createElement('small');
        note.textContent = 'Estimate based on initial prices, before personal discounts or bonus items.';
        const details = document.createElement('details');
        const heading = document.createElement('summary');
        heading.textContent = 'Calculation details';
        details.append(heading, metrics);
        dialog.append(summary, note, details);
      } else dialog.append(metrics);
      dialog.append(close);
      document.body.append(dialog);
      openDialog(dialog);
    } catch (e) {
      EditorCore.UI.toast(e?.message || 'Network error','warning');
    } finally { check.disabled = false; }
  };
};

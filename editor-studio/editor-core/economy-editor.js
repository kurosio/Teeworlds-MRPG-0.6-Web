/** Economy MVP editor: version browser, JSON workflow and guest proposals. */
(() => {
  if (window.EditorCore?.EconomyEditor) return;
  const namespace = (window.EditorCore = window.EditorCore || {});
  const Model = () => namespace.EconomyModel;
  const Page = () => namespace.Page;
  const $ = (id) => document.getElementById(id);
  const t = (text, vars) => Page()?.t ? Page().t(text, vars) : String(text ?? '');
  const clone = (value) => namespace.utils?.cloneData ? namespace.utils.cloneData(value) : value;
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

  const state = {
    rows: [],
    items: [],
    itemsLoaded: false,
    itemsFailed: false,
    selectedId: null,
    role: null,
    editing: false,
    mode: 'update',
    validationErrors: [],
    validationMessage: '',
    busy: false,
    requestId: '',
    tab: 'model',
    loadSequence: 0,
  };
  let dirty = null;
  let mounted = false;
  let baselineTimer = null;

  const selectedRow = () => state.rows.find((row) => String(row?.ID) === String(state.selectedId)) || null;
  const isGuest = () => state.role === 'guest';
  const canWrite = () => state.role === 'admin' || state.role === 'guest';
  const isBusy = () => state.busy;

  const setStatus = (message = '', type = '') => {
    const box = $('economy-status');
    if (!box) return;
    box.textContent = String(message || '');
    box.classList.toggle('is-error', type === 'error');
    box.classList.toggle('is-success', type === 'success');
  };

  const setValidation = (box, errors = [], message = '') => {
    if (!box) return;
    box.replaceChildren();
    box.classList.remove('is-error', 'is-success');
    if (errors.length) {
      box.classList.add('is-error');
      const title = document.createElement('div');
      title.textContent = t('Fix the following errors:');
      box.appendChild(title);
      const list = document.createElement('ul');
      for (const item of errors) {
        const row = document.createElement('li');
        const path = document.createElement('code');
        path.textContent = item.path || 'model';
        row.appendChild(path);
        row.appendChild(document.createTextNode(`: ${t(item.message || 'is invalid')}`));
        list.appendChild(row);
      }
      box.appendChild(list);
      return;
    }
    if (message) {
      box.classList.add('is-success');
      box.textContent = message;
    }
  };

  const renderValidation = () => setValidation(
    $('economy-validation'), state.validationErrors, state.validationMessage,
  );

  const formatNumber = (value) => {
    if (value === null || value === undefined || !Number.isFinite(Number(value))) return '—';
    try {
      return new Intl.NumberFormat(Page()?.locale?.() || 'en-US', { maximumFractionDigits: 2 }).format(Number(value));
    } catch {
      return String(value);
    }
  };

  const rowName = (row) => String(row?.Name || t('Unnamed'));
  const rowVersion = (row) => Number(row?.Version) || 0;
  const rowLabel = (row) => `${t('Version {0}', [rowVersion(row)])} · ${rowName(row)}`;

  const activeRow = () => state.rows
    .filter((row) => Number(row?.Active) === 1)
    .sort((a, b) => String(b?.UpdatedAt || '').localeCompare(String(a?.UpdatedAt || ''))
      || Number(b?.ID || 0) - Number(a?.ID || 0))[0] || null;

  const renderVersions = () => {
    const select = $('economy-version-select');
    if (!select) return;
    select.replaceChildren();
    if (!state.rows.length) {
      const option = document.createElement('option');
      option.value = '';
      option.textContent = t('No model versions');
      select.appendChild(option);
      select.disabled = true;
    } else {
      select.disabled = false;
      for (const row of state.rows) {
        const option = document.createElement('option');
        option.value = String(row.ID);
        option.textContent = `${rowLabel(row)}${Number(row.Active) === 1 ? ` · ${t('Active')}` : ''}`;
        select.appendChild(option);
      }
      select.value = String(state.selectedId || '');
    }
    const count = $('economy-count');
    if (count) count.textContent = String(state.rows.length);
    const active = activeRow();
    const summary = $('economy-active-summary');
    if (summary) {
      summary.replaceChildren();
      if (active) {
        const strong = document.createElement('strong');
        strong.textContent = t('Active');
        summary.appendChild(strong);
        summary.appendChild(document.createTextNode(` · ${rowLabel(active)}`));
      } else {
        summary.textContent = t('No active version');
      }
      const activeCount = state.rows.filter((row) => Number(row.Active) === 1).length;
      if (activeCount > 1) summary.appendChild(document.createTextNode(` · ${t('Multiple active rows; the newest will be used')}`));
    }
  };

  const renderDocumentStatus = (box, documentResult) => {
    if (!box) return;
    if (documentResult.error) {
      setValidation(box, [documentResult.error]);
      return;
    }
    if (documentResult.value === null || documentResult.value === undefined) {
      setValidation(box, [], t('The document is empty.'));
      return;
    }
    const result = Model().validateModel(documentResult.value);
    setValidation(box, result.errors, result.ok ? '' : '');
  };

  const renderView = (row) => {
    const documentResult = Model().rowDocument(row);
    $('economy-view-title').textContent = rowName(row);
    $('economy-view-meta').textContent = t('ID {0} · Version {1} · Updated {2}', [
      row.ID ?? '—', rowVersion(row), Page().fmtDate(row.UpdatedAt),
    ]);
    const badge = $('economy-view-badge');
    badge.textContent = Number(row.Active) === 1 ? t('Active') : t('Inactive');
    badge.classList.toggle('is-active', Number(row.Active) === 1);
    $('economy-view-json').textContent = documentResult.error
      ? documentResult.raw
      : documentResult.value !== null && documentResult.value !== undefined
        ? JSON.stringify(documentResult.value, null, 2) : documentResult.raw;
    renderDocumentStatus($('economy-view-status'), documentResult);
  };

  const renderFormButtons = () => {
    const row = selectedRow();
    const next = Model().nextVersion(state.rows);
    const creating = state.mode === 'create';
    $('economy-form-title').textContent = creating ? t('New model version') : t('Edit model');
    $('economy-form-badge').textContent = creating ? t('New version') : (Number(row?.Active) === 1 ? t('Active') : t('Inactive'));
    $('economy-form-badge').classList.toggle('is-active', !creating && Number(row?.Active) === 1);
    $('economy-version-label').textContent = t('Version {0}', [creating ? next : rowVersion(row)]);
    $('economy-save-update').hidden = creating;
    $('economy-save-new').hidden = false;
    $('economy-save-new').querySelector('span').textContent = creating && !row
      ? t('Create first version')
      : t('Save as version {0}', [next]);
    $('economy-guest-fields').hidden = !isGuest();
    for (const id of ['economy-check', 'economy-format', 'economy-cancel']) {
      const button = $(id);
      if (button) button.disabled = isBusy();
    }
    for (const id of ['economy-save-update', 'economy-save-new']) {
      const button = $(id);
      if (button) button.disabled = isBusy() || !canWrite();
    }
  };

  const renderBaseline = (documentOverride = null) => {
    const host = $('economy-baseline-content');
    if (!host) return;
    host.replaceChildren();
    if (state.itemsFailed) {
      host.textContent = t('Price hints are unavailable.');
      return;
    }
    if (!state.itemsLoaded) {
      host.textContent = t('Loading price hints…');
      return;
    }
    let documentResult;
    if (documentOverride) documentResult = { value: documentOverride, error: null };
    else if (state.editing) {
      const parsed = Model().parseModel($('economy-json').value);
      documentResult = parsed.ok ? { value: parsed.value, error: null } : { value: null, error: parsed.errors[0] };
    } else {
      const row = selectedRow();
      documentResult = row ? Model().rowDocument(row) : { value: null, error: null };
    }
    if (!documentResult.value || documentResult.error
      || !Model().validateModel(documentResult.value).ok) {
      host.textContent = t('Check a valid model to see price hints.');
      return;
    }
    const rows = Model().baselineByTier(state.items, documentResult.value);
    if (!rows.length) {
      host.textContent = t('No item prices available.');
      return;
    }
    const grid = document.createElement('div');
    grid.className = 'economy-baseline-grid';
    for (const item of rows) {
      const card = document.createElement('div');
      card.className = 'economy-baseline-item';
      const title = document.createElement('strong');
      title.textContent = t('Tier {0}', [item.tier]);
      const value = document.createElement('span');
      value.textContent = item.median === null ? t('No prices') : formatNumber(item.median);
      const count = document.createElement('span');
      count.textContent = item.unmapped
        ? t('Items: {0} · Unmapped: {1}', [item.count, item.unmapped])
        : t('Items: {0}', [item.count]);
      card.append(title, value, count);
      grid.appendChild(card);
    }
    host.appendChild(grid);
  };

  const render = () => {
    const row = selectedRow();
    renderVersions();
    $('economy-empty').hidden = !!row || state.editing;
    $('economy-view').hidden = !row || state.editing;
    $('economy-form').hidden = !state.editing;
    $('economy-edit').disabled = !row || state.editing || isBusy() || !canWrite();
    $('economy-view-new').disabled = !row || state.editing || isBusy() || !canWrite();
    $('economy-make-active').disabled = !row || Number(row?.Active) === 1 || isBusy() || !canWrite();
    $('economy-create-first').disabled = isBusy() || !canWrite();
    $('economy-refresh').disabled = isBusy();
    if (row && !state.editing) renderView(row);
    if (state.editing) renderFormButtons();
    renderValidation();
    renderBaseline();
  };

  const confirmDiscard = async () => Page().confirmDiscard(() => dirty?.isDirty?.());

  const exitEdit = () => {
    state.editing = false;
    state.mode = 'update';
    state.validationErrors = [];
    state.validationMessage = '';
    dirty?.setClean?.();
    render();
  };

  const startEdit = async (mode = 'update') => {
    if (isBusy() || !canWrite() || !await confirmDiscard()) return;
    const row = selectedRow();
    if (mode === 'update' && !row) return;
    const next = Model().nextVersion(state.rows);
    let documentResult;
    let name = '';
    let note = '';
    if (mode === 'create') {
      const base = row ? Model().rowDocument(row) : null;
      const documentValue = base?.value ? clone(base.value) : Model().starterModel(next, t('Initial baseline'));
      if (!isObject(documentValue.meta)) documentValue.meta = {};
      documentValue.meta.version = next;
      documentResult = { value: documentValue, raw: JSON.stringify(documentValue, null, 2), error: null };
      name = row?.Name || `v${next}-baseline`;
      note = row?.Note || '';
    } else {
      documentResult = Model().rowDocument(row);
      name = row?.Name || '';
      note = row?.Note || '';
    }
    state.editing = true;
    state.mode = mode;
    state.validationErrors = documentResult.error ? [documentResult.error] : [];
    state.validationMessage = '';
    state.requestId = '';
    $('economy-name').value = name;
    $('economy-note').value = note;
    $('economy-json').value = documentResult.error
      ? documentResult.raw
      : documentResult.value !== null && documentResult.value !== undefined
        ? JSON.stringify(documentResult.value, null, 2) : documentResult.raw;
    if (isGuest()) {
      const accountName = namespace.Guest?.account?.()?.name || namespace.Guest?.accountLabel?.() || '';
      $('economy-nickname').value = namespace.Page.storage.readText('economy.nickname', accountName);
      $('economy-comment').value = mode === 'create'
        ? t('Create economy model version {0}', [next])
        : t('Update economy model version {0}', [rowVersion(row)]);
    }
    dirty?.setClean?.();
    render();
    window.setTimeout(() => $('economy-json')?.focus(), 0);
  };

  const checkCurrent = () => {
    const parsed = Model().parseModel($('economy-json').value);
    if (!parsed.ok) {
      state.validationErrors = parsed.errors;
      state.validationMessage = '';
      renderValidation();
      return null;
    }
    const result = Model().validateModel(parsed.value);
    state.validationErrors = result.errors;
    state.validationMessage = result.ok ? t('Model is valid') : '';
    renderValidation();
    if (result.ok) renderBaseline(parsed.value);
    return result.ok ? parsed.value : null;
  };

  const formatCurrent = () => {
    const parsed = Model().parseModel($('economy-json').value);
    if (!parsed.ok) {
      state.validationErrors = parsed.errors;
      state.validationMessage = '';
      renderValidation();
      return;
    }
    $('economy-json').value = JSON.stringify(parsed.value, null, 2);
    state.validationErrors = [];
    state.validationMessage = '';
    dirty?.markDirty?.();
    renderValidation();
    renderBaseline(parsed.value);
  };

  const hashFingerprint = (value) => {
    let hash = 2166136261;
    const text = String(value || '');
    for (let index = 0; index < text.length; index += 1) {
      hash ^= text.charCodeAt(index);
      hash = Math.imul(hash, 16777619);
    }
    return `${text.length.toString(16)}-${(hash >>> 0).toString(16)}`;
  };

  const submitKey = (fingerprint) => {
    const account = namespace.Guest?.accountId?.() || 'guest';
    const storageKey = `economy.submit.${account}.${hashFingerprint(fingerprint)}`;
    let key = Page().storage.readText(storageKey, '');
    if (!/^[A-Za-z0-9-]{16,80}$/.test(key)) {
      key = `economy-${namespace.utils.uuid().replace(/-/g, '')}`;
      Page().storage.writeText(storageKey, key);
    }
    return { key, storageKey };
  };

  const guestNickname = () => {
    const accountName = namespace.Guest?.account?.()?.name || namespace.Guest?.accountLabel?.() || '';
    return ($('economy-nickname').value || Page().storage.readText('economy.nickname', accountName) || accountName || 'Guest').trim();
  };

  const submitGuest = async (operations, fingerprint, commentOverride = null) => {
    const guest = namespace.Guest;
    await guest.loadConfig();
    const limits = guest.config()?.limits || { nickname: { min: 2, max: 32 }, message: { min: 10, max: 2000 } };
    const nickname = guestNickname();
    const comment = String(commentOverride ?? ($('economy-comment').value || '')).trim();
    if (nickname.length < limits.nickname.min || nickname.length > limits.nickname.max) {
      throw new Error(t('Enter a nickname from {0} to {1} characters.', [limits.nickname.min, limits.nickname.max]));
    }
    if (comment.length < limits.message.min || comment.length > limits.message.max) {
      throw new Error(t('Describe the change in {0} to {1} characters.', [limits.message.min, limits.message.max]));
    }
    Page().storage.writeText('economy.nickname', nickname);
    const idempotency = submitKey(fingerprint);
    const body = { nickname, message: comment, operations, idempotency_key: idempotency.key };
    const response = await namespace.Http.json('api/change-requests.php?action=submit', { method: 'POST', body });
    if (!response.ok) throw new Error(response.error || t('Could not create the change request.'));
    const requestId = String(response.request?.id || response.id || '');
    if (!requestId) throw new Error(t('The server did not return a change request ID.'));
    Page().storage.remove(idempotency.storageKey);
    return requestId;
  };

  const expectedBefore = (row) => {
    if (!row) return undefined;
    const result = {};
    for (const column of ['Version', 'Name', 'Doc', 'Note', 'Active', 'UpdatedAt']) {
      if (Object.prototype.hasOwnProperty.call(row, column)) result[column] = row[column];
    }
    return result;
  };

  const save = async (mode) => {
    if (isBusy() || !canWrite()) return;
    let documentValue = checkCurrent();
    if (!documentValue) return;
    const row = selectedRow();
    const next = Model().nextVersion(state.rows);
    if (mode === 'create') {
      documentValue.meta.version = next;
      const result = Model().validateModel(documentValue);
      if (!result.ok) {
        state.validationErrors = result.errors;
        state.validationMessage = '';
        renderValidation();
        return;
      }
    }
    const name = $('economy-name').value.trim();
    const note = $('economy-note').value.trim();
    const fieldErrors = [];
    if (!name) fieldErrors.push({ path: 'Name', message: 'is required' });
    if (name.length > 64) fieldErrors.push({ path: 'Name', message: 'is too long' });
    if (note.length > 255) fieldErrors.push({ path: 'Note', message: 'is too long' });
    if (fieldErrors.length) {
      state.validationErrors = fieldErrors;
      state.validationMessage = '';
      renderValidation();
      return;
    }
    const data = { Name: name, Note: note, Doc: documentValue };
    if (mode === 'create') {
      data.Version = next;
      data.Active = row && state.rows.length ? 0 : 1;
    }
    const operation = mode === 'create'
      ? { type: 'create', resource: 'economy_model', tempId: namespace.Guest.TEMP_ID_BASE + 1, data }
      : { type: 'update', resource: 'economy_model', id: Number(row.ID), data, expected_before: expectedBefore(row) };
    const fingerprint = JSON.stringify(operation);
    setStatus(mode === 'create' ? t('Saving a new model version…') : t('Saving model changes…'));
    setBusy(true);
    try {
      let requestId = '';
      if (isGuest()) {
        requestId = await submitGuest([operation], fingerprint);
      } else if (mode === 'create') {
        const response = await namespace.DBCrud.create('economy_model', data);
        requestId = String(response?.id || '');
      } else {
        await namespace.DBCrud.update('economy_model', Number(row.ID), data);
      }
      state.editing = false;
      state.mode = 'update';
      state.validationErrors = [];
      state.validationMessage = '';
      state.requestId = requestId;
      dirty?.setClean?.();
      let refreshFailed = false;
      if (!isGuest()) {
        try {
          await loadModels(mode === 'create' ? requestId : row.ID);
        } catch {
          // The mutation already succeeded; do not offer a duplicate retry just
          // because the follow-up list request failed.
          refreshFailed = true;
        }
      } else {
        render();
      }
      const savedMessage = requestId && isGuest()
        ? t('Change request {0} was created and is awaiting administrator review.', [requestId])
        : t('Model saved.');
      setStatus(refreshFailed ? t('Model saved, but the list could not be refreshed.') : savedMessage, 'success');
      Page().toast(savedMessage, 'success');
    } catch (error) {
      setStatus(error?.message || t('Could not save the model.'), 'error');
      Page().toast(error?.message || t('Could not save the model.'), 'error');
    } finally {
      setBusy(false);
      render();
    }
  };

  const setBusy = (value) => {
    state.busy = !!value;
    render();
  };

  const activate = async () => {
    const row = selectedRow();
    if (!row || Number(row.Active) === 1 || isBusy() || !canWrite() || !await confirmDiscard()) return;
    const others = state.rows.filter((item) => Number(item.Active) === 1 && String(item.ID) !== String(row.ID));
    const operations = [
      ...others.map((item) => ({
        type: 'update', resource: 'economy_model', id: Number(item.ID), data: { Active: 0 }, expected_before: expectedBefore(item),
      })),
      { type: 'update', resource: 'economy_model', id: Number(row.ID), data: { Active: 1 }, expected_before: expectedBefore(row) },
    ];
    if (!await Page().confirm(t('Make version {0} active?', [rowVersion(row)]))) return;
    setBusy(true);
    setStatus(t('Changing the active model version…'));
    try {
      let requestId = '';
      if (isGuest()) {
        const comment = t('Activate economy model version {0}', [rowVersion(row)]);
        requestId = await submitGuest(operations, JSON.stringify(operations), comment);
        state.requestId = requestId;
        render();
        setStatus(t('Change request {0} was created and is awaiting administrator review.', [requestId]), 'success');
      } else {
        for (const operation of operations) {
          await namespace.DBCrud.update('economy_model', operation.id, operation.data);
        }
        let refreshFailed = false;
        try {
          await loadModels(row.ID);
        } catch {
          refreshFailed = true;
        }
        setStatus(refreshFailed
          ? t('Active model version changed, but the list could not be refreshed.')
          : t('Active model version changed.'), 'success');
      }
      Page().toast(isGuest() ? t('Change request {0} created.', [requestId]) : t('Active model version changed.'), 'success');
    } catch (error) {
      setStatus(error?.message || t('Could not change the active version.'), 'error');
      Page().toast(error?.message || t('Could not change the active version.'), 'error');
      await loadModels(row.ID).catch(() => {});
    } finally {
      setBusy(false);
      render();
    }
  };

  const loadModels = async (preferredId = null) => {
    const sequence = ++state.loadSequence;
    const response = await namespace.DBCrud.list('economy_model', { limit: 5000 });
    if (response?.ok === false) throw new Error(response.error || t('Could not load economy models.'));
    if (sequence !== state.loadSequence) return;
    state.rows = Array.isArray(response?.rows) ? response.rows : [];
    const requested = preferredId === null ? null : state.rows.find((row) => String(row.ID) === String(preferredId));
    const fallback = activeRow() || state.rows[0] || null;
    state.selectedId = String((requested || fallback)?.ID || '');
    state.editing = false;
    state.validationErrors = [];
    state.validationMessage = '';
    dirty?.setClean?.();
    render();
  };

  const loadItems = async () => {
    try {
      const response = await namespace.DBCrud.list('items', { limit: 5000 });
      if (response?.ok === false) throw new Error(response.error || t('Price hints are unavailable.'));
      state.items = Array.isArray(response?.rows) ? response.rows : [];
      state.itemsLoaded = true;
    } catch {
      state.itemsFailed = true;
      state.itemsLoaded = false;
    }
    renderBaseline();
  };

  const refresh = async () => {
    if (isBusy() || !await confirmDiscard()) return;
    setStatus(t('Loading economy models…'));
    setBusy(true);
    try {
      await loadModels();
      setStatus('');
    } catch (error) {
      setStatus(error?.message || t('Could not load economy models.'), 'error');
    } finally {
      setBusy(false);
      render();
    }
  };

  const selectVersion = async () => {
    const nextId = $('economy-version-select').value;
    if (String(nextId) === String(state.selectedId)) return;
    if (!await confirmDiscard()) {
      $('economy-version-select').value = String(state.selectedId || '');
      return;
    }
    state.selectedId = nextId;
    state.editing = false;
    state.validationErrors = [];
    state.validationMessage = '';
    dirty?.setClean?.();
    render();
  };

  const activateTab = (name, focus = false) => {
    if (!['model', 'data', 'charts'].includes(name)) return;
    state.tab = name;
    for (const tab of document.querySelectorAll('[data-economy-tab]')) {
      const selected = tab.dataset.economyTab === name;
      tab.setAttribute('aria-selected', String(selected));
      tab.tabIndex = selected ? 0 : -1;
      if (selected && focus) tab.focus();
    }
    for (const panel of ['model', 'data', 'charts']) {
      const element = $(`economy-panel-${panel}`);
      if (element) element.hidden = panel !== name;
    }
  };

  const bindEvents = () => {
    $('economy-refresh').addEventListener('click', refresh);
    $('economy-version-select').addEventListener('change', selectVersion);
    $('economy-make-active').addEventListener('click', activate);
    $('economy-edit').addEventListener('click', () => startEdit('update'));
    $('economy-view-new').addEventListener('click', () => startEdit('create'));
    $('economy-create-first').addEventListener('click', () => startEdit('create'));
    $('economy-cancel').addEventListener('click', async () => { if (await confirmDiscard()) exitEdit(); });
    $('economy-check').addEventListener('click', checkCurrent);
    $('economy-format').addEventListener('click', formatCurrent);
    $('economy-save-update').addEventListener('click', () => save('update'));
    $('economy-save-new').addEventListener('click', () => save('create'));
    $('economy-form').addEventListener('input', (event) => {
      if (event.target?.id === 'economy-nickname' || event.target?.id === 'economy-comment') return;
      state.validationErrors = [];
      state.validationMessage = '';
      state.requestId = '';
      renderValidation();
      clearTimeout(baselineTimer);
      baselineTimer = setTimeout(() => renderBaseline(), 250);
    });
    $('economy-nickname').addEventListener('input', () => Page().storage.writeText('economy.nickname', $('economy-nickname').value.trim()));
    for (const tab of document.querySelectorAll('[data-economy-tab]')) {
      tab.addEventListener('click', () => activateTab(tab.dataset.economyTab));
      tab.addEventListener('keydown', (event) => {
        const tabs = [...document.querySelectorAll('[data-economy-tab]')];
        const index = tabs.indexOf(tab);
        let next = null;
        if (event.key === 'ArrowRight') next = tabs[(index + 1) % tabs.length];
        if (event.key === 'ArrowLeft') next = tabs[(index - 1 + tabs.length) % tabs.length];
        if (event.key === 'Home') next = tabs[0];
        if (event.key === 'End') next = tabs[tabs.length - 1];
        if (!next) return;
        event.preventDefault();
        activateTab(next.dataset.economyTab, true);
      });
    }
  };

  const mount = async () => {
    if (mounted) return;
    mounted = true;
    bindEvents();
    activateTab('model');
    dirty = namespace.Dirty.createPage({
      root: $('economy-form'),
      pill: $('economy-dirty'),
      cancelButtons: [$('economy-cancel')],
      ignore: '[data-dirty-ignore]',
    });
    namespace.Dirty.bindShellStatus(() => dirty?.isDirty?.());
    render();
    setStatus(t('Loading economy models…'));
    try {
      state.role = await namespace.Guest.ready();
      if (!state.role) throw new Error(t('Could not determine your editor access.'));
      await Promise.all([loadModels(), loadItems()]);
      setStatus('');
    } catch (error) {
      setStatus(error?.message || t('Could not load economy models.'), 'error');
      render();
    }
  };

  namespace.EconomyEditor = {
    mount,
    validateModel: (value) => Model().validateModel(value),
    parseModel: (value) => Model().parseModel(value),
    nextVersion: (rows) => Model().nextVersion(rows),
    baselineByTier: (items, model) => Model().baselineByTier(items, model),
  };
})();

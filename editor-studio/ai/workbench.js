'use strict';

(() => {
  const get = name => document.getElementById('ai-' + name);
  const input = get('operations');
  if (!input) return;

  const studioPath = location.pathname.replace(/\/ai(?:\/index\.php|\/)?$/, '/');
  const key = get('token-input');
  const message = get('message');
  const status = get('review-status');
  const result = get('review-result');
  const confirm = get('confirm');
  const submit = get('submit');
  const maxBytes = 2 * 1024 * 1024;
  const controls = [key, input, message, confirm, get('json-file'), get('format'), get('preview')];
  let review = null;
  let attempt = null;
  let busy = false;

  function append(parent, tag, value) {
    const element = document.createElement(tag);
    if (value !== undefined) element.textContent = value;
    parent.append(element);
    return element;
  }

  function details(parent, title, render) {
    const row = append(parent, 'details');
    append(row, 'summary', title);
    row.addEventListener('toggle', () => {
      if (row.open && row.children.length === 1) render(row);
    });
  }

  function json(parent, value) {
    append(parent, 'pre', JSON.stringify(value, null, 2)).className = 'ai-pre';
  }

  function sync() {
    controls.forEach(control => { control.disabled = busy; });
    get('confirm-row').hidden = !review?.requires_confirmation;
    submit.disabled = busy || !review?.submission?.allowed || !review.preview_hash
      || Array.from(message.value.trim()).length < 3 || (review.requires_confirmation && !confirm.checked);
  }

  function clearReview() {
    review = null;
    confirm.checked = false;
    result.replaceChildren();
    status.textContent = 'Preview the current package before sending.';
    sync();
  }

  function operations() {
    if (new TextEncoder().encode(input.value).length > maxBytes) throw Error('The JSON exceeds the 2 MiB request limit.');
    const data = JSON.parse(input.value);
    const ops = Array.isArray(data) ? data : data?.operations;
    if (!Array.isArray(ops) || !ops.length) throw Error('Provide a non-empty operations array.');
    return ops;
  }

  async function request(action, payload, params = {}) {
    const body = payload === undefined ? undefined : JSON.stringify(payload);
    if (body && new TextEncoder().encode(body).length > maxBytes) throw Error('The request exceeds the 2 MiB limit.');
    const token = key.value.trim();
    const response = await fetch(studioPath + 'api/ai.php?' + new URLSearchParams({action, ...params}), {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        ...(body !== undefined && {'Content-Type': 'application/json'}),
        ...(token && {Authorization: 'Bearer ' + token}),
      },
      credentials: token ? 'omit' : 'same-origin',
      cache: 'no-store',
      redirect: 'error',
      signal: AbortSignal.timeout(90000),
      body,
    });
    const data = await response.json().catch(() => null);
    if (!response.ok || !data?.ok) {
      const error = Error(data?.error || `Request failed (HTTP ${response.status}).`);
      error.payload = data;
      throw error;
    }
    return data;
  }

  function issues(title, values) {
    if (!values?.length) return;
    append(result, 'h4', title + ' (' + values.length + ')');
    const list = append(result, 'ul');
    // Keep an expandable row for the full diagnostic, including map suggestions.
    for (const issue of values) {
      const item = append(list, 'li');
      if (typeof issue === 'string') {
        item.textContent = issue;
        continue;
      }
      const index = issue.op_index ?? issue.operationIndex;
      const location = [index == null ? null : 'Operation ' + (index + 1), issue.path || issue.field].filter(Boolean).join(' · ');
      details(item, [location, issue.message || issue.text || issue.code].filter(Boolean).join(' — '), row => json(row, issue));
    }
  }

  function render() {
    const { analysis, batch, placement_maps: maps } = review;
    const {create, update, delete: removed} = analysis.summary;
    status.textContent = `${create} created · ${update} updated · ${removed} deleted`;
    issues('Blocking analysis findings', analysis.errors);
    issues('Confirmation required', review.dangerous_actions);
    issues('Validation warnings', review.warnings);
    if (review.submission.missing_scopes.length) {
      append(result, 'p', `Missing key scopes: ${review.submission.missing_scopes.join(', ')}`);
    } else if (batch.has_submittable_changes && !review.submission.allowed) {
      append(result, 'p', 'A guest session or guest AI key is required to send this package.');
    } else if (!batch.has_submittable_changes && !analysis.errors.length) {
      append(result, 'p', 'This package has no changes to send.');
    }
    if (Object.keys(maps).length) {
      details(result, 'Map revisions by world ID', row => json(row, maps));
    }
    if (Object.keys(review.resolved_refs).length) {
      details(result, 'References within this package', row => json(row, review.resolved_refs));
    }
    for (const [resource, counts] of Object.entries(batch.counts_by_resource)) {
      const count = Object.values(counts).reduce((sum, n) => sum + n, 0);
      details(result, resource + ' · ' + count, group => {
        for (const operation of analysis.operations.filter(op => op.resource === resource)) {
          const label = operation.title || operation.filename || operation.resource;
          details(group, label + (operation.noop ? ' · No change' : ''), row => {
            const {changes, warnings, impact, error} = operation;
            if (error) append(row, 'p', error);
            for (const change of changes) {
              details(row, change.column, field => {
                const columns = append(field, 'div');
                columns.className = 'ai-field-diff';
                for (const [label, value, ref] of [
                  ['Before', change.before, change.refBefore],
                  ['After', change.after, change.refAfter],
                ]) {
                  const panel = append(columns, 'section');
                  append(panel, 'h4', label);
                  json(panel, value);
                  if (ref) append(panel, 'p', ref);
                }
                if (change.json_diff) details(field, 'JSON paths changed', pathList => json(pathList, change.json_diff));
              });
            }
            if (warnings.length || impact.length) details(row, 'Details', body => json(body, {warnings, impact}));
          });
        }
      });
    }
  }

  async function run(action) {
    if (busy) return;
    busy = true;
    sync();
    try {
      await action();
    } catch (error) {
      status.textContent = error.message;
      const payload = error.payload;
      if (['preview_changed', 'version_conflict', 'base_hash_mismatch'].includes(payload?.code)) {
        clearReview();
        status.textContent = error.message;
      } else if (!review) {
        issues('Errors', payload?.errors ?? payload?.details?.errors);
        issues('Warnings', payload?.warnings ?? payload?.details?.warnings);
      }
    } finally {
      busy = false;
      sync();
    }
  }

  const searchForm = get('search-form');
  const searchStatus = get('search-status');
  const searchResult = get('search-result');
  let searchGeneration = 0;
  key.addEventListener('input', () => {
    attempt = null;
    searchGeneration++;
    searchResult.replaceChildren();
    searchStatus.textContent = '';
  });
  searchForm.addEventListener('submit', async event => {
    event.preventDefault();
    const generation = ++searchGeneration;
    searchResult.replaceChildren();
    searchStatus.textContent = 'Searching accessible resources…';
    try {
      const data = await request('search', undefined, {q: get('query').value.trim(), max_matches: 20});
      if (generation !== searchGeneration) return;
      searchStatus.textContent = `${data.top_matches.length} matches across ${data.matched_resources_count} resources.`;
      for (const hit of data.top_matches) {
        details(searchResult, hit.label + ' · ' + hit.resource + ' · ' + hit.id, row => {
          const button = append(row, 'button', 'Load record context');
          button.type = 'button';
          button.className = 'editor-btn editor-btn-secondary';
          const output = append(row, 'div');
          button.addEventListener('click', async () => {
            button.disabled = true;
            output.textContent = 'Loading context…';
            try {
              const context = await request('context', undefined, {resource: hit.resource, id: hit.id});
              output.replaceChildren();
              json(output, context);
              button.remove();
            } catch (error) {
              output.textContent = error.message;
              button.disabled = false;
            }
          });
        });
      }
    } catch (error) {
      if (generation === searchGeneration) searchStatus.textContent = error.message;
    }
  });

  input.addEventListener('input', clearReview);
  key.addEventListener('input', clearReview);
  message.addEventListener('input', sync);
  confirm.addEventListener('change', sync);
  get('format').addEventListener('click', () => run(() => {
    input.value = JSON.stringify({operations: operations()}, null, 2);
    clearReview();
  }));
  get('json-file').addEventListener('change', event => run(async () => {
    const file = event.target.files[0];
    if (!file) return;
    event.target.value = '';
    if (file.size > maxBytes) throw Error('The file exceeds 2 MiB.');
    const text = await file.text();
    JSON.parse(text);
    input.value = text;
    clearReview();
  }));
  get('preview').addEventListener('click', () => run(async () => {
    clearReview();
    status.textContent = 'Checking live records and map placement…';
    const ops = operations();
    review = await request('preview', {operations: ops});
    review.operations = ops;
    render();
  }));
  submit.addEventListener('click', () => run(async () => {
    const payload = {
      operations: review.operations,
      message: message.value.trim(),
      preview_hash: review.preview_hash,
      confirm_dangerous: confirm.checked,
    };
    const signature = JSON.stringify(payload);
    const token = key.value.trim();
    if (attempt?.signature !== signature || attempt?.token !== token) {
      const nonce = Array.from(crypto.getRandomValues(new Uint8Array(16)), n => n.toString(16).padStart(2, '0')).join('');
      attempt = {signature, token, nonce};
    }
    status.textContent = 'Sending to the review queue…';
    const sent = await request('propose', {...payload, idempotency_key: attempt.nonce});
    review = null;
    status.textContent = 'Change Request queued.';
    result.replaceChildren();
    const link = append(result, 'a', `Open request ${sent.request.id}`);
    link.href = studioPath + 'change-requests.html?request=' + encodeURIComponent(sent.request.id);
    link.className = 'editor-btn editor-btn-secondary';
  }));
  sync();
})();

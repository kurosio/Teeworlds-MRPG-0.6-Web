// Встроенный ИИ-чат редактора: сворачивающаяся панель во всех редакторах,
// переписка идёт через AI API (action=chat, провайдер настраивается на сервере
// переменными EDITOR_STUDIO_LLM_*). Чат ничего не пишет в данные: правки
// по-прежнему оформляются Change Request'ами, ассистент помогает советами
// и черновиками. История и состояние панели хранятся в localStorage.
(() => {
  if (window.EditorCore?.AiChat) return;

  const STORAGE_OPEN = 'editorStudio.aiChat.open';
  const STORAGE_HISTORY = 'editorStudio.aiChat.history';
  const MAX_HISTORY = 40;
  const CHAT_URL = 'api/ai-chat.php?action=chat';
  const STATUS_URL = 'api/ai-chat.php?action=chat_status';

  /** Быстрые вопросы по редакторам (ключ — data-editor у <body>). */
  const SUGGESTIONS = {
    items: [
      'How does the item Group define the fields?',
      'How do item event scenarios (on_use) work?',
      'How can I find similar items to avoid duplicates?',
    ],
    scenario: [
      'How do completion_logic modes differ?',
      'Show a camera track example for a cutscene',
      'How does mob_distance routing work?',
    ],
    quests: [
      'How do quest steps and objectives connect?',
      'Where do I attach a scenario to a quest bot?',
    ],
    dungeons: [
      'How is a dungeon scenario run structured?',
      'How do doors and dungeon_complete work?',
    ],
    worlds: [
      'What does RespawnWorldID do?',
      'How do world flags affect gameplay?',
    ],
    bots_mobs: [
      'How do mob tags work in scenarios?',
      'What does Behavior in spawn_mobs do?',
    ],
    crafts: [
      'How does a craft recipe reference items?',
    ],
    warehouses: [
      'How do warehouse trades reference items?',
      'What trade types exist?',
    ],
  };
  const GENERIC_SUGGESTIONS = [
    'What can this editor do?',
    'How do I propose a change through the AI API?',
    'Explain the current page',
  ];

  const storage = {
    get(key) {
      try { return window.localStorage?.getItem(key) ?? null; } catch { return null; }
    },
    set(key, value) {
      try { window.localStorage?.setItem(key, value); } catch { /* приватный режим */ }
    },
  };

  const escapeHtml = (text) => String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;');

  // Минимальная разметка ответов модели: экранирование всего текста, затем
  // код-блоки, `code`, **bold**, *italic* и ссылки только на http(s).
  const renderInline = (escaped) => escaped
    .replace(/`([^`]+)`/g, '<code>$1</code>')
    .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
    .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
    .replace(/\[([^\]]+)\]\(((?:https?:\/\/[^\s)]+)|(?:[a-z0-9][a-z0-9\-]*\.html(?:\?[^\s)]*)?))\)/g, '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>')
    .replace(/(^|[\s(])((?:https?:\/\/)[^\s<]+)/g, '$1<a href="$2" target="_blank" rel="noopener noreferrer">$2</a>');

  const renderBlocks = (part) => {
    const lines = String(part).split('\n');
    let html = '';
    let listOpen = false;
    let needsBreak = false;
    const closeList = () => { if (listOpen) { html += '</ul>'; listOpen = false; } };
    const pushBlock = (chunk) => { closeList(); html += chunk; needsBreak = false; };
    const pushText = (chunk) => { if (needsBreak) html += '<br>'; html += chunk; needsBreak = true; };
    for (let i = 0; i < lines.length; i++) {
      const trimmed = lines[i].trim();
      if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|?[\s:|-]+\|?$/.test(lines[i + 1].trim()) && lines[i + 1].includes('-')) {
        const rows = [trimmed];
        i += 1;
        while (i + 1 < lines.length && lines[i + 1].trim().startsWith('|')) { i += 1; rows.push(lines[i].trim()); }
        const renderRow = (row, tag) => '<tr>' + row.replace(/^\||\|$/g, '').split('|').map(cell => `<${tag}>${renderInline(escapeHtml(cell.trim()))}</${tag}>`).join('') + '</tr>';
        pushBlock('<div class="ai-chat-table-wrap"><table class="ai-chat-table">' + renderRow(rows[0], 'th') + rows.slice(1).map(r => renderRow(r, 'td')).join('') + '</table></div>');
        continue;
      }
      const heading = trimmed.match(/^(#{1,3})\s+(.+)$/);
      if (heading) {
        pushBlock(`<div class="ai-chat-h">${renderInline(escapeHtml(heading[2]))}</div>`);
        continue;
      }
      const item = trimmed.match(/^[-*]\s+(.+)$/) || trimmed.match(/^\d+[.)]\s+(.+)$/);
      if (item) {
        if (!listOpen) { html += '<ul class="ai-chat-list">'; listOpen = true; needsBreak = false; }
        html += `<li>${renderInline(escapeHtml(item[1]))}</li>`;
        continue;
      }
      if (trimmed === '') { closeList(); needsBreak = true; continue; }
      pushText(renderInline(escapeHtml(lines[i])));
    }
    closeList();
    return html;
  };

  const renderRich = (text) => String(text ?? '').split('```').map((part, index) => {
    if (index % 2 === 1) {
      const lines = part.split('\n');
      if (lines.length && /^[a-z0-9_-]*$/i.test(lines[0].trim())) lines.shift();
      return `<pre class="ai-chat-code">${escapeHtml(lines.join('\n'))}</pre>`;
    }
    return renderBlocks(part);
  }).join('');

  let els = null;
  let isOpen = false;
  let history = [];
  let configured = null; // null — ещё не спрашивали, true/false — ответ chat_status
  let sending = false;
  let unread = 0;
  let lastFailedText = '';

  const editorKey = () => String(document.body?.dataset?.editor || '').trim();
  const pageName = () => {
    const path = String(window.location?.pathname || '');
    return path.split('/').pop() || path;
  };
  const http = () => window.EditorCore?.Http;

  const loadHistory = () => {
    try {
      const parsed = JSON.parse(storage.get(STORAGE_HISTORY) || '[]');
      if (Array.isArray(parsed)) {
        history = parsed
          .filter(m => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string')
          .slice(-MAX_HISTORY);
      }
    } catch { history = []; }
  };

  const persistHistory = () => {
    storage.set(STORAGE_HISTORY, JSON.stringify(history.slice(-MAX_HISTORY)));
  };

  const suggestionsFor = () => SUGGESTIONS[editorKey()] || GENERIC_SUGGESTIONS;

  const bubbleHtml = (message) => message.role === 'user'
    ? `<div class="ai-chat-msg ai-chat-msg--user">${escapeHtml(message.content).replace(/\n/g, '<br>')}</div>`
    : `<div class="ai-chat-msg ai-chat-msg--assistant">${renderRich(message.content)}</div>`;

  const renderEmptyState = () => {
    const chips = suggestionsFor()
      .map(text => `<button type="button" class="ai-chat-chip" data-prompt="${escapeHtml(text)}">${escapeHtml(text)}</button>`)
      .join('');
    els.messages.innerHTML = '<div class="ai-chat-empty">'
      + 'Hi! I can explain this editor, its fields and mechanics, and help draft scenarios and Change Requests through the AI API. The current page is included in every request.'
      + `<div class="ai-chat-chips">${chips}</div></div>`;
  };

  const renderHistory = () => {
    if (history.length === 0) {
      renderEmptyState();
      return;
    }
    els.messages.innerHTML = history.map(bubbleHtml).join('');
    scrollToBottom();
  };

  const scrollToBottom = () => {
    els.messages.scrollTop = els.messages.scrollHeight;
  };

  const appendHtml = (html) => {
    const holder = document.createElement('div');
    holder.innerHTML = html;
    const node = holder.firstElementChild;
    if (node) els.messages.appendChild(node);
    if (els.messages.querySelector('.ai-chat-empty')) renderEmptyStateClean();
    scrollToBottom();
    return node;
  };

  const renderEmptyStateClean = () => {
    els.messages.querySelector('.ai-chat-empty')?.remove();
  };

  const updateStatusUI = () => {
    if (!els) return;
    const dot = els.statusDot;
    const label = els.statusText;
    if (configured === true) {
      dot.className = 'ai-chat-dot is-ready';
      label.textContent = 'Ready';
    } else if (configured === false) {
      dot.className = 'ai-chat-dot is-off';
      label.textContent = 'Not configured';
    } else {
      dot.className = 'ai-chat-dot';
      label.textContent = 'Checking…';
    }
    els.notice.hidden = configured !== false;
  };

  const probeStatus = async () => {
    if (configured !== null) return;
    const transport = http();
    if (!transport) { configured = false; updateStatusUI(); return; }
    try {
      const res = await transport.json(STATUS_URL, { timeout: 8000 });
      configured = res?.ok === true && res?.configured === true;
    } catch {
      configured = false;
    }
    updateStatusUI();
  };

  const updateBadge = () => {
    if (!els) return;
    els.badge.hidden = unread === 0;
    els.badge.textContent = unread > 9 ? '9+' : String(unread);
  };

  const setOpen = (next) => {
    isOpen = next;
    if (!els) return;
    els.launcher.hidden = next;
    els.panel.hidden = !next;
    els.launcher.setAttribute('aria-expanded', String(next));
    storage.set(STORAGE_OPEN, next ? '1' : '0');
    if (next) {
      unread = 0;
      updateBadge();
      void probeStatus();
      els.textarea.focus();
      scrollToBottom();
    }
  };

  const appendTyping = () => appendHtml(
    '<div class="ai-chat-msg ai-chat-msg--assistant" data-typing="1" role="status" aria-label="Assistant is typing">'
    + '<span class="ai-chat-typing" aria-hidden="true"><span></span><span></span><span></span></span></div>'
  );

  const appendError = (text) => {
    const node = appendHtml('<div class="ai-chat-msg ai-chat-msg--error" role="alert"></div>');
    if (!node) return;
    node.textContent = text;
    const retry = document.createElement('button');
    retry.type = 'button';
    retry.className = 'ai-chat-chip ai-chat-retry';
    retry.textContent = 'Retry';
    retry.addEventListener('click', () => {
      node.remove();
      void sendMessage(lastFailedText, { retry: true });
    });
    node.appendChild(document.createElement('br'));
    node.appendChild(retry);
  };

  const isSafeChatUrl = (url) => typeof url === 'string'
    && (/^(https?:\/\/|\/?[a-z0-9][a-z0-9\-.\/]*\.html(\?|$))/i.test(url));

  const appendAction = (action) => {
    if (!action || typeof action.url !== 'string') return;
    if (!isSafeChatUrl(action.url)) return;
    const icons = { create_change_request: 'fa-list-check', entity_context: 'fa-database', open_entity: 'fa-folder-open', editor_link: 'fa-arrow-up-right-from-square' };
    const node = document.createElement('div');
    node.className = 'ai-chat-action';
    const icon = document.createElement('i');
    icon.className = 'fa-solid ' + (icons[action.tool] || 'fa-link');
    icon.setAttribute('aria-hidden', 'true');
    const label = document.createElement('span');
    label.textContent = String(action.label || 'Open in editor');
    const link = document.createElement('a');
    link.href = action.url;
    link.textContent = 'Open';
    node.append(icon, label, link);
    if (els.messages.querySelector('.ai-chat-empty')) renderEmptyStateClean();
    els.messages.appendChild(node);
    scrollToBottom();
  };

  const appendChanges = (changes, total) => {
    if (!Array.isArray(changes) || changes.length === 0) return;
    const badges = { create: ['Create', 'is-create'], update: ['Update', 'is-update'], delete: ['Delete', 'is-delete'] };
    const displayValue = (value) => (value === null || value === undefined || value === '') ? '—' : String(value);
    const root = document.createElement('div');
    root.className = 'ai-chat-changes';
    const head = document.createElement('div');
    head.className = 'ai-chat-changes-head';
    const headIcon = document.createElement('i');
    headIcon.className = 'fa-solid fa-list-check';
    headIcon.setAttribute('aria-hidden', 'true');
    const headText = document.createElement('span');
    headText.textContent = 'Changes';
    head.append(headIcon, headText);
    root.appendChild(head);
    for (const change of changes) {
      if (!change || typeof change !== 'object') continue;
      const card = document.createElement('div');
      card.className = 'ai-chat-change';
      const cardHead = document.createElement('div');
      cardHead.className = 'ai-chat-change-head';
      const [badgeText, badgeClass] = badges[change.type] || badges.update;
      const badge = document.createElement('span');
      badge.className = 'ai-chat-change-badge ' + badgeClass;
      badge.textContent = badgeText;
      const title = document.createElement('span');
      title.className = 'ai-chat-change-title';
      const label = String(change.label || '');
      const resource = String(change.resource || '');
      title.textContent = label ? `${label} · ${resource}` : resource;
      cardHead.append(badge, title);
      if (typeof change.url === 'string' && isSafeChatUrl(change.url)) {
        const link = document.createElement('a');
        link.href = change.url;
        link.textContent = 'Open';
        link.className = 'ai-chat-change-link';
        cardHead.appendChild(link);
      }
      card.appendChild(cardHead);
      const rows = document.createElement('div');
      rows.className = 'ai-chat-change-rows';
      const fields = Array.isArray(change.fields) ? change.fields : [];
      for (const field of fields) {
        if (!field || typeof field !== 'object') continue;
        const row = document.createElement('div');
        row.className = 'ai-chat-change-row';
        const name = document.createElement('span');
        name.className = 'ai-chat-change-field';
        name.textContent = String(field.name || '');
        const before = document.createElement('span');
        before.className = 'ai-chat-change-before';
        before.textContent = displayValue(field.before);
        const arrow = document.createElement('i');
        arrow.className = 'fa-solid fa-arrow-right ai-chat-change-arrow';
        arrow.setAttribute('aria-hidden', 'true');
        const after = document.createElement('span');
        after.className = 'ai-chat-change-after';
        after.textContent = displayValue(field.after);
        row.append(name, before, arrow, after);
        rows.appendChild(row);
      }
      card.appendChild(rows);
      root.appendChild(card);
    }
    const shown = root.querySelectorAll('.ai-chat-change').length;
    const totalCount = Number.isInteger(total) && total > shown ? total : shown;
    if (totalCount > shown) {
      const more = document.createElement('div');
      more.className = 'ai-chat-changes-more';
      more.textContent = '+' + (totalCount - shown) + ' more';
      root.appendChild(more);
    }
    if (els.messages.querySelector('.ai-chat-empty')) renderEmptyStateClean();
    els.messages.appendChild(root);
    scrollToBottom();
  };

  const sendMessage = async (rawText, { retry = false } = {}) => {
    const text = String(rawText ?? '').trim();
    if (!text || sending) return;
    const transport = http();
    if (!transport) return;

    sending = true;
    els.send.disabled = true;
    if (!retry) {
      history.push({ role: 'user', content: text });
      persistHistory();
      appendHtml(bubbleHtml(history[history.length - 1]));
    }
    // При retry пользовательское сообщение уже в истории; ключ конфигурации
    // мог появиться на сервере, поэтому статус перепроверяем перед отправкой.
    if (retry || configured === null) {
      configured = null;
      void probeStatus();
    }
    const typing = appendTyping();
    const payload = history.slice(-MAX_HISTORY).map(m => ({ role: m.role, content: m.content }));
    let res = null;
    try {
      res = await transport.json(CHAT_URL, {
        method: 'POST',
        body: JSON.stringify({ messages: payload, editor: editorKey() || null, page: pageName() }),
        timeout: 120000,
      });
    } catch {
      res = null;
    }
    typing?.remove();
    sending = false;
    els.send.disabled = false;
    els.textarea.focus();

    if (res?.ok === true && typeof res.reply === 'string' && res.reply.trim() !== '') {
      configured = true;
      updateStatusUI();
      const reply = { role: 'assistant', content: res.reply };
      history.push(reply);
      persistHistory();
      appendHtml(bubbleHtml(reply));
      if (Array.isArray(res.actions)) for (const action of res.actions) appendAction(action);
      if (Array.isArray(res.changes)) appendChanges(res.changes, res.changes_total);
      if (!isOpen) {
        unread += 1;
        updateBadge();
      }
      return;
    }

    lastFailedText = text;
    if (res?.code === 'chat_not_configured') {
      configured = false;
      updateStatusUI();
    }
    appendError(String(res?.error || 'The assistant could not answer. Try again.'));
  };

  const clearHistory = () => {
    history = [];
    persistHistory();
    lastFailedText = '';
    renderHistory();
    els.textarea.focus();
  };

  const buildDom = () => {
    const root = document.createElement('div');
    root.className = 'ai-chat-root';
    root.innerHTML = `
      <button type="button" class="ai-chat-launcher" aria-expanded="false" aria-haspopup="dialog" aria-label="AI assistant">
        <i class="fa-solid fa-robot" aria-hidden="true"></i><span>AI assistant</span>
        <span class="ai-chat-badge" hidden></span>
      </button>
      <section class="ai-chat-panel" role="dialog" aria-label="AI assistant" hidden>
        <div class="ai-chat-head">
          <i class="fa-solid fa-robot ai-chat-head-icon" aria-hidden="true"></i>
          <div>
            <div class="ai-chat-head-title">AI assistant</div>
            <div class="ai-chat-head-sub"><span class="ai-chat-dot"></span><span data-ai-chat-status>Checking…</span></div>
          </div>
          <div class="ai-chat-head-actions">
            <button type="button" class="ai-chat-icon-btn" data-ai-chat-clear title="Clear chat" aria-label="Clear chat"><i class="fa-solid fa-trash" aria-hidden="true"></i></button>
            <button type="button" class="ai-chat-icon-btn" data-ai-chat-collapse title="Collapse" aria-label="Collapse"><i class="fa-solid fa-chevron-down" aria-hidden="true"></i></button>
          </div>
        </div>
        <div class="ai-chat-notice" data-ai-chat-notice hidden>AI chat is not configured on the server yet. Set EDITOR_STUDIO_LLM_API_KEY and EDITOR_STUDIO_LLM_MODEL environment variables, then reload the page.</div>
        <div class="ai-chat-messages" data-ai-chat-messages aria-live="polite"></div>
        <form class="ai-chat-form" data-ai-chat-form>
          <div class="ai-chat-input-row">
            <textarea class="ai-chat-textarea" rows="2" placeholder="Ask about this editor…" aria-label="Ask about this editor…"></textarea>
            <button type="submit" class="ai-chat-send" title="Send" aria-label="Send"><i class="fa-solid fa-paper-plane" aria-hidden="true"></i></button>
          </div>
          <div class="ai-chat-hint">Enter to send · Shift+Enter for a new line · Ctrl+/ to toggle</div>
        </form>
      </section>`;
    document.body.appendChild(root);

    els = {
      root,
      launcher: root.querySelector('.ai-chat-launcher'),
      badge: root.querySelector('.ai-chat-badge'),
      panel: root.querySelector('.ai-chat-panel'),
      statusDot: root.querySelector('.ai-chat-dot'),
      statusText: root.querySelector('[data-ai-chat-status]'),
      notice: root.querySelector('[data-ai-chat-notice]'),
      messages: root.querySelector('[data-ai-chat-messages]'),
      form: root.querySelector('[data-ai-chat-form]'),
      textarea: root.querySelector('.ai-chat-textarea'),
      send: root.querySelector('.ai-chat-send'),
      clear: root.querySelector('[data-ai-chat-clear]'),
      collapse: root.querySelector('[data-ai-chat-collapse]'),
    };

    els.launcher.addEventListener('click', () => setOpen(true));
    els.collapse.addEventListener('click', () => setOpen(false));
    els.clear.addEventListener('click', clearHistory);
    els.form.addEventListener('submit', (event) => {
      event.preventDefault();
      const text = els.textarea.value;
      els.textarea.value = '';
      void sendMessage(text);
    });
    els.textarea.addEventListener('keydown', (event) => {
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        els.form.requestSubmit();
      }
      if (event.key === 'Escape') setOpen(false);
    });
    els.messages.addEventListener('click', (event) => {
      const chip = event.target.closest?.('[data-prompt]');
      if (chip) void sendMessage(chip.getAttribute('data-prompt'));
    });
    document.addEventListener('keydown', (event) => {
      if (event.ctrlKey && event.key === '/') {
        const inField = event.target?.closest?.('input, textarea, select, [contenteditable="true"]');
        if (inField && event.target !== els.textarea) return;
        event.preventDefault();
        setOpen(!isOpen);
      }
    });
  };

  const init = () => {
    if (els || !document.body) return;
    loadHistory();
    buildDom();
    renderHistory();
    updateStatusUI();
    if (storage.get(STORAGE_OPEN) === '1') setOpen(true);
  };

  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init, { once: true });
  else init();

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.AiChat = {
    open: () => setOpen(true),
    close: () => setOpen(false),
    toggle: () => setOpen(!isOpen),
    send: (text) => sendMessage(text),
    isOpen: () => isOpen,
    renderRich,
    escapeHtml,
  };
})();

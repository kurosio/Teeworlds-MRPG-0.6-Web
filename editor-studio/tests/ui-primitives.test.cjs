'use strict';

const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { JSDOM } = require('jsdom');

const uiSource = fs.readFileSync(path.join(__dirname, '../editor-core/forms/ui.js'), 'utf8');

function createUI(markup) {
  const dom = new JSDOM(markup || '<main></main>', { runScripts: 'outside-only', url: 'https://editor.test/' });
  dom.window.eval(uiSource);
  return { dom, window: dom.window, document: dom.window.document, UI: dom.window.EditorCore.UI };
}

test('bindModal owns visibility, Escape, backdrop and focus restoration', (t) => {
  const { dom, window: w, document, UI } = createUI(
    '<button id="open">Open</button><div id="modal" class="hidden"><section><input id="name" /><button id="close" data-modal-close>Close</button></section></div>'
  );
  t.after(() => dom.window.close());

  const trigger = document.getElementById('open');
  const modal = document.getElementById('modal');
  let closed = 0;
  const controller = UI.bindModal(modal, {
    initialFocus: '#name',
    onClose: () => { closed++; }
  });

  trigger.focus();
  assert.equal(controller.open(trigger), true);
  assert.equal(controller.isOpen(), true);
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(modal.getAttribute('aria-hidden'), 'false');
  assert.equal(document.activeElement.id, 'name');

  const escape = new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true });
  document.dispatchEvent(escape);
  assert.equal(escape.defaultPrevented, true);
  assert.equal(controller.isOpen(), false);
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(modal.getAttribute('aria-hidden'), 'true');
  assert.equal(document.activeElement, trigger);
  assert.equal(closed, 1);
});

test('bindModal supports nested dialogs and only closes the topmost one', (t) => {
  const { dom, window: w, document, UI } = createUI(
    '<button id="open">Open</button><div id="outer" class="hidden"><button id="open-inner">Open inner</button></div><div id="inner" class="hidden"><button id="inner-close" data-modal-close>Close inner</button></div>'
  );
  t.after(() => dom.window.close());

  const trigger = document.getElementById('open');
  const outer = UI.bindModal(document.getElementById('outer'));
  const inner = UI.bindModal(document.getElementById('inner'));
  trigger.focus();
  outer.open(trigger);
  const innerTrigger = document.getElementById('open-inner');
  innerTrigger.focus();
  inner.open(innerTrigger);

  document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(inner.isOpen(), false);
  assert.equal(outer.isOpen(), true);
  assert.equal(document.activeElement, innerTrigger);

  document.dispatchEvent(new w.KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
  assert.equal(outer.isOpen(), false);
  assert.equal(document.activeElement, trigger);
});

test('bindModal closes from backdrop and close controls', (t) => {
  const { dom, document, UI } = createUI(
    '<button id="open">Open</button><div id="modal" class="hidden"><button id="close" type="button" data-modal-close>Close</button></div>'
  );
  t.after(() => dom.window.close());

  const modal = document.getElementById('modal');
  const controller = UI.bindModal(modal);
  controller.open(document.getElementById('open'));
  document.getElementById('close').click();
  assert.equal(controller.isOpen(), false);

  controller.open(document.getElementById('open'));
  modal.dispatchEvent(new dom.window.MouseEvent('click', { bubbles: true }));
  assert.equal(controller.isOpen(), false);
});

test('mountTabs supports shared tab roots, badges, data attributes and keyboard navigation', (t) => {
  const { dom, window: w, document, UI } = createUI('<div id="tabs" class="tabs"></div>');
  t.after(() => dom.window.close());

  const changes = [];
  const root = document.getElementById('tabs');
  const tabs = UI.mountTabs(root, {
    useRoot: true,
    containerClass: 'tabs flex flex-wrap',
    buttonClass: 'tab',
    activeClassName: 'is-active',
    role: 'tablist',
    ariaLabel: 'Views',
    active: 'draft',
    tabs: [
      { id: 'draft', title: 'Draft', badge: 0, badgeId: 'draft-count', badgeClassName: 'count', data: { guestTab: 'draft' } },
      { id: 'mine', title: 'My requests', icon: 'fa-inbox', badge: 3, badgeClassName: 'count', badgeData: { count: 'mine' }, data: { guestTab: 'mine' } }
    ],
    onChange: id => changes.push(id)
  });

  const buttons = Array.from(root.querySelectorAll('button'));
  assert.equal(root.getAttribute('role'), 'tablist');
  assert.equal(root.getAttribute('aria-label'), 'Views');
  assert.equal(buttons.length, 2);
  assert.equal(buttons[0].getAttribute('aria-selected'), 'true');
  assert.equal(buttons[0].dataset.guestTab, 'draft');
  assert.equal(root.querySelector('#draft-count').textContent, '0');
  assert.equal(buttons[1].querySelector('[data-count="mine"]').textContent, '3');

  buttons[1].click();
  assert.equal(tabs.getActive(), 'mine');
  assert.equal(buttons[1].classList.contains('is-active'), true);
  assert.deepEqual(changes, ['mine']);

  buttons[1].dispatchEvent(new w.KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true, cancelable: true }));
  assert.equal(tabs.getActive(), 'draft');
  assert.equal(document.activeElement, buttons[0]);
  assert.deepEqual(changes, ['mine', 'draft']);
});

test('mountTabs keeps the legacy wrapper API used by existing editors', (t) => {
  const { dom, document, UI } = createUI('<div id="root"></div>');
  t.after(() => dom.window.close());

  const root = document.getElementById('root');
  const tabs = UI.mountTabs(root, {
    tabs: [{ id: 'basic', title: 'General' }, { id: 'drop', title: 'Drop' }],
    active: 'basic'
  });

  assert.equal(root.children.length, 1);
  assert.equal(root.firstElementChild.className, 'flex flex-wrap gap-2');
  assert.equal(tabs.getActive(), 'basic');
  assert.equal(tabs.setActive('drop'), true);
  assert.equal(tabs.getActive(), 'drop');
});


test('openDateTimeModal reuses the shared modal lifecycle on repeated opens', (t) => {
  const { dom, document, UI } = createUI();
  t.after(() => dom.window.close());

  const applied = [];
  UI.openDateTimeModal({ title: 'Choose time', valueSec: 0, onApply: value => applied.push(value) });
  const modal = document.getElementById('editor-datetime-modal');
  const input = document.getElementById('editor-datetime-modal-input');
  assert.equal(modal.classList.contains('hidden'), false);
  assert.equal(document.activeElement, input);

  document.getElementById('editor-datetime-modal-cancel').click();
  assert.equal(modal.classList.contains('hidden'), true);

  UI.openDateTimeModal({ title: 'Choose again', valueSec: 0, onApply: value => applied.push(value) });
  assert.equal(document.activeElement, input);
  input.value = '2026-01-02T03:04';
  document.getElementById('editor-datetime-modal-apply').click();
  assert.equal(modal.classList.contains('hidden'), true);
  assert.equal(applied.length, 1);
  assert.ok(applied[0] > 0);
});

/* ============================================================
   Blueprint (Unreal Engine style) graph view for the Scenario
   Editor.  Additive feature — it visualises the SAME data
   (steps as nodes, components as rows, link fields as wires)
   on a pannable / zoomable canvas.

   It does NOT change the scenario data structure.  The only thing
   it persists is editor-only metadata inside `editor_data.blueprint`
   (node positions + empty-group anchors) — exactly like the existing
   `editor_data.groups`.  Camera (pan/zoom) is kept in localStorage so
   panning never marks the document dirty.

   Features:
   - grey group frames (name + event flag) that auto-grow / shrink
     around their member steps; drag steps in/out to change membership;
   - a connection dot next to every component to drag a link to a step
     (drop on empty canvas creates + links a new step);
   - implicit "by list order" arrows when a step has no explicit links;
   - add components / edit / delete without leaving the graph.
   ============================================================ */
(() => {
  const CLASS_COLORS = {
    info: '#3b82f6',
    interactive: '#f59e0b',
    combat: '#ef4444',
    camera: '#14b8a6',
    condition: '#a78bfa',
    logic: '#22d3ee',
    quest: '#34d399',
    actor: '#e07bb5',
    default: '#64748b'
  };

  const WIRE_COLORS = {
    less_step_id: '#f59e0b',
    equal_step_id: '#a78bfa',
    greater_step_id: '#14b8a6',
    next_step_id: 'var(--bp-wire-exec)',
    true_step_id: 'var(--bp-wire-true)',
    false_step_id: 'var(--bp-wire-false)',
    in_range_step_id: 'var(--bp-wire-true)',
    out_of_range_step_id: 'var(--bp-wire-false)',
    pass_step_id: 'var(--bp-wire-true)',
    fail_step_id: 'var(--bp-wire-false)',
    timeout_step_id: 'var(--editor-warning, #e1a64d)',
    _data: 'var(--bp-wire-data)'
  };

  // Short pin labels for fields when a component exposes several.
  const FIELD_SHORT = {
    less_step_id: '<',
    equal_step_id: '=',
    greater_step_id: '>',
    next_step_id: '',
    true_step_id: 'T',
    false_step_id: 'F',
    in_range_step_id: 'IN',
    out_of_range_step_id: 'OUT',
    pass_step_id: 'OK',
    fail_step_id: 'TO',
    target_step_id: '→'
  };

  const NODE_W = 260;
  const FRAME_W = 230;        // trigger / variable columns
  const TRIGGER_COLOR = 'var(--sc-trigger-color, #8b70e0)';
  const COL_GAP = 150;        // horizontal gap between layout columns
  const ROW_GAP = 48;         // vertical gap between nodes in a column
  const MIN_SCALE = 0.2;
  const MAX_SCALE = 2.2;
  const GROUP_PAD = 26;       // padding inside a group frame
  const GROUP_HEADER = 36;    // group frame header height
  const GROUP_GAP = 70;       // vertical gap between group bands
  const SVG_NS = 'http://www.w3.org/2000/svg';

  class BlueprintView {
    constructor(editor, canvas) {
      this.editor = editor;
      this.canvas = canvas;
      this.world = canvas.querySelector('#bp-world');
      this.wires = canvas.querySelector('#bp-wires');
      this.zoomLabel = document.getElementById('bp-zoom-label');

      this.nodeEls = new Map();      // stepId -> node element
      this.groupEls = new Map();     // groupId -> frame element
      this.pinOut = new Map();       // `${stepId}:${componentId}:${field}` -> { pin, row }
      this.stepGroup = new Map();    // stepId -> groupId | null
      this._wireMeta = new WeakMap();
      this._dropGroupId = null;

      this.view = { x: 80, y: 80, scale: 1 };
      this.active = false;
      this._raf = null;
      this._connect = null;          // live connection-drag state
      this.selected = new Set();          // selected step ids (marquee / shift-click)
      this.selectedGroups = new Set();    // selected group ids
      this.selectedComments = new Set();  // selected comment ids
      this._marquee = null;               // live marquee state

      this.minimap = document.getElementById('bp-minimap');
      this.minimapOn = false;
      try { this.minimapOn = localStorage.getItem('scenario-studio:bp-minimap') === '1'; } catch { /* ignore */ }

      // Remember what kind of pointer was used last: a few interactions
      // (tap-to-rename) make sense with a mouse but not with a finger.
      this.lastPointerType = 'mouse';
      document.addEventListener('pointerdown', (e) => { this.lastPointerType = e.pointerType || 'mouse'; }, true);

      this.bindWireEvents();
      this.bindCanvasEvents();
      this.bindMinimap();
    }

    bindWireEvents() {
      if (!this.wires) return;
      this.wires.addEventListener('mouseover', (ev) => {
        const meta = this._wireMeta.get(ev.target);
        if (meta?.path) meta.path.classList.add('is-highlight');
      });
      this.wires.addEventListener('mouseout', (ev) => {
        const meta = this._wireMeta.get(ev.target);
        if (meta?.path) meta.path.classList.remove('is-highlight');
      });
      this.wires.addEventListener('click', (ev) => {
        const meta = this._wireMeta.get(ev.target);
        if (!meta) return;
        ev.stopPropagation();
        // Alt+click cuts the wire (as in Unreal); a plain click shows where it goes
        if (ev.altKey && !meta.knot) {
          if (meta.trigger) this.applyTriggerLink(meta.trigger.scope, meta.trigger.index, '');
          else this.clearLink(meta.from, meta.compId, meta.field);
          return;
        }
        if (ev.altKey && meta.knot) { this.removeKnot(meta.key, meta.knot.index); return; }
        if (!meta.knot) this.flashNode(meta.to);
      });
      // Double-click on a wire drops a reroute knot there; on a knot removes it.
      // (Deleting a link stays on its pin: double-click the pin, or Alt+click the wire.)
      this.wires.addEventListener('dblclick', (ev) => {
        const meta = this._wireMeta.get(ev.target);
        if (!meta) return;
        ev.preventDefault();
        ev.stopPropagation();
        if (meta.knot) this.removeKnot(meta.key, meta.knot.index);
        else if (meta.key) this.addKnot(meta.key, this.clientToWorld(ev.clientX, ev.clientY), meta.a, meta.b);
      });
      this.wires.addEventListener('pointerdown', (ev) => {
        const meta = this._wireMeta.get(ev.target);
        if (!meta?.knot || ev.button > 0) return;
        ev.stopPropagation();
        // Alt+click removes the knot at once: a drag would redraw the wires
        // before the click arrives, and the click would miss the old knot.
        if (ev.altKey) { ev.preventDefault(); this.removeKnot(meta.key, meta.knot.index); return; }
        this.dragKnot(meta, ev);
      });
    }

    // ---- reroute knots ------------------------------------------
    // A knot only bends the drawing of one wire (editor metadata in
    // editor_data.blueprint.reroutes, saved in the top-level blueprint block);
    // the scenario logic never sees it. Keys follow the pins:
    //   component link  `${stepId}:${componentId}:${field}` (step timer: componentId '')
    //   trigger link    `@${scope}#${index}`
    wireKey(spec) {
      return spec.trigger ? `@${spec.trigger.scope}#${spec.trigger.index}` : `${spec.from}:${spec.compId ?? ''}:${spec.field}`;
    }

    knotsOf(key) {
      const list = this.bp.reroutes[key];
      return Array.isArray(list) ? list.filter(p => p && Number.isFinite(p.x) && Number.isFinite(p.y)) : [];
    }

    // Smooth path through the knots: every knot is passed horizontally, like
    // the reroute nodes of an Unreal blueprint. A knot on a wire that runs back
    // to the left is passed leftwards, so a returning wire does not loop.
    routedPath(a, knots, b) {
      if (!knots.length) return this.bezier(a, b);
      const points = [a, ...knots, b];
      const dir = points.map((p, i) => (i === 0 || i === points.length - 1) ? 1
        : Math.sign(points[i + 1].x - points[i - 1].x) || 1);
      let d = `M ${a.x} ${a.y}`;
      for (let i = 1; i < points.length; i++) {
        const p = points[i - 1];
        const q = points[i];
        const dx = Math.max(i === 1 || i === points.length - 1 ? 40 : 24, Math.abs(q.x - p.x) * 0.5);
        d += ` C ${p.x + dir[i - 1] * dx} ${p.y}, ${q.x - dir[i] * dx} ${q.y}, ${q.x} ${q.y}`;
      }
      return d;
    }

    addKnot(key, point, a, b) {
      const knots = this.knotsOf(key);
      // insert where the detour is shortest, so the knot lands on the clicked stretch
      const points = [a || point, ...knots, b || point];
      const dist = (p, q) => Math.hypot(p.x - q.x, p.y - q.y);
      let at = knots.length;
      let best = Infinity;
      for (let i = 1; i < points.length; i++) {
        const extra = dist(points[i - 1], point) + dist(point, points[i]) - dist(points[i - 1], points[i]);
        if (extra < best) { best = extra; at = i - 1; }
      }
      knots.splice(at, 0, { x: Math.round(point.x), y: Math.round(point.y) });
      this.bp.reroutes[key] = knots;
      this.editor.dirty?.markDirty?.();
      this.drawWires();
    }

    removeKnot(key, index) {
      const knots = this.knotsOf(key);
      if (!knots[index]) return;
      knots.splice(index, 1);
      if (knots.length) this.bp.reroutes[key] = knots; else delete this.bp.reroutes[key];
      this.editor.dirty?.markDirty?.();
      this.drawWires();
    }

    dragKnot(meta, e) {
      const knot = this.knotsOf(meta.key)[meta.knot.index];
      if (!knot) return;
      this.bp.reroutes[meta.key] = this.knotsOf(meta.key);
      const live = this.bp.reroutes[meta.key][meta.knot.index];
      const start = { x: live.x, y: live.y };
      const drag = this.dragOrigin(e);
      const grid = 8;
      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          // Shift keeps the knot free; otherwise it snaps to a small grid so wires line up
          const snap = v => ev.shiftKey ? Math.round(v) : Math.round(v / grid) * grid;
          live.x = snap(start.x + dx);
          live.y = snap(start.y + dy);
          this.scheduleWireRedraw();
        },
        end: (ev, cancelled) => {
          // A plain click must keep the same knot element, so that its
          // dblclick (remove) still reaches it: redraw only after a move.
          if (cancelled) { live.x = start.x; live.y = start.y; this.drawWires(); }
          else if (drag.isMoved()) { this.editor.dirty?.markDirty?.(); this.drawWires(); }
        }
      });
    }

    // Knots of a link that no longer exists are dropped (renamed or removed pins).
    pruneKnots() {
      const reroutes = this.bp.reroutes;
      const keys = Object.keys(reroutes);
      if (!keys.length) return;
      const links = new Set(this.getEdges().map(({ from, comp, field }) => this.wireKey({ from, compId: comp?.component_id ?? '', field })));
      for (const key of keys) {
        if (key.startsWith('@')) {
          const [, scope, index] = key.match(/^@(.*)#(\d+)$/) || [];
          if (scope === undefined || !this.editor.getRunTriggers?.(scope)?.[Number(index)]?.goto) delete reroutes[key];
        } else if (!links.has(key)) {
          delete reroutes[key];
        }
      }
    }


    // ---- pointer plumbing (mouse / touch / pen) ----------------
    // Every drag in the graph goes through this one helper. Pointer events
    // cover mouse, touch and pen with the same code path, so a finger can
    // move nodes / groups / comments / wires exactly like a cursor does.
    // The returned function cancels the drag (used by pinch-to-zoom, which
    // must be able to abort a one-finger drag when a second finger lands).
    startPointerDrag(startEvent, handlers = {}) {
      // While two fingers pinch, a second pointerdown must NOT start a new
      // drag (that finger belongs to the zoom gesture).
      if (this._pinch) return () => {};
      const id = startEvent?.pointerId;
      const isTouch = startEvent?.pointerType === 'touch';
      let finished = false;
      const samePointer = (ev) => id == null || ev.pointerId === id;

      const onMove = ev => {
        if (!samePointer(ev) || finished) return;
        // Touch scrolling/zooming is disabled on the canvas (touch-action:none),
        // this only stops the browser from also panning the page on some
        // Android builds.
        if (isTouch && ev.cancelable) ev.preventDefault();
        handlers.move?.(ev);
      };
      const finish = (ev, cancelled) => {
        if (finished) return;
        finished = true;
        window.removeEventListener('pointermove', onMove);
        window.removeEventListener('pointerup', onUp);
        window.removeEventListener('pointercancel', onCancel);
        if (this._dragCancel === cancel) this._dragCancel = null;
        handlers.end?.(ev, cancelled);
      };
      const onUp = ev => { if (samePointer(ev)) finish(ev, false); };
      const onCancel = ev => { if (samePointer(ev)) finish(ev, true); };
      const cancel = () => finish(null, true);

      this._dragCancel?.();     // never keep two drags alive at once
      this._dragCancel = cancel;
      window.addEventListener('pointermove', onMove, { passive: false });
      window.addEventListener('pointerup', onUp);
      window.addEventListener('pointercancel', onCancel);
      return cancel;
    }

    // ---- drag измерения ---------------------------------------
    // Точка захвата и перевод движения курсора в мировые координаты холста.
    // Раньше каждый обработчик (узлы, группы, комментарии, связи) повторял
    // эти строки сам — вместе с «порогом сдвига» и делением на масштаб.
    // Теперь измерение одно, поэтому `moved` у всех одинаковый.
    dragOrigin(e) {
      const start = { x: e.clientX, y: e.clientY };
      let moved = false;
      return {
        delta: (ev) => {
          const scale = this.view.scale || 1;
          const dx = (ev.clientX - start.x) / scale;
          const dy = (ev.clientY - start.y) / scale;
          if (Math.abs(dx) > 1 || Math.abs(dy) > 1) moved = true;
          return { dx, dy };
        },
        isMoved: () => moved,
      };
    }

    // Снимок начального положения выделения: смещение всегда считается от
    // копии, поэтому отпущенный на полпути жест возвращает всё на место.
    selectionStart(moveSet) {
      const startNode = new Map();
      moveSet.stepIds.forEach(id => startNode.set(id, { ...(this.bp.positions[id] || { x: 0, y: 0 }) }));
      const startComment = new Map();
      moveSet.commentIds.forEach(id => {
        const c = (this.bp.comments || []).find(x => x.id === id);
        if (c) startComment.set(id, { x: c.x, y: c.y });
      });
      const startGroupRect = new Map();
      moveSet.groupIds.forEach(gid => startGroupRect.set(gid, { ...this.groupRect(gid) }));
      return { startNode, startComment, startGroupRect };
    }

    // ---- persistence helpers ----------------------------------
    // Layout metadata lives in editor_data.blueprint while editing; on save it
    // is emitted as a SEPARATE top-level `blueprint` block (see editor's
    // buildScenarioContent), so the gameplay structure (steps/components) is
    // never touched.
    get bp() {
      const ed = this.editor.scenarioData.editor_data || (this.editor.scenarioData.editor_data = {});
      if (!ed.blueprint || typeof ed.blueprint !== 'object') ed.blueprint = {};
      if (!ed.blueprint.positions || typeof ed.blueprint.positions !== 'object') ed.blueprint.positions = {};
      // Manual group frames: groupId -> { x, y, w, h }. Auto-fit always wins
      // if members exceed the manual box (union), so groups grow with content.
      if (!ed.blueprint.groupRects || typeof ed.blueprint.groupRects !== 'object') ed.blueprint.groupRects = {};
      if (!Array.isArray(ed.blueprint.comments)) ed.blueprint.comments = [];
      // Reroute knots of a wire: wireKey -> [{ x, y }, …] (see wireKey()).
      if (!ed.blueprint.reroutes || typeof ed.blueprint.reroutes !== 'object' || Array.isArray(ed.blueprint.reroutes)) ed.blueprint.reroutes = {};
      // Migrate the older `groupPos` (anchor-only) format into groupRects.
      if (ed.blueprint.groupPos && typeof ed.blueprint.groupPos === 'object') {
        Object.entries(ed.blueprint.groupPos).forEach(([gid, p]) => {
          if (p && Number.isFinite(p.x) && !ed.blueprint.groupRects[gid]) {
            ed.blueprint.groupRects[gid] = { x: p.x, y: p.y, w: 240, h: 150 };
          }
        });
        delete ed.blueprint.groupPos;
      }
      return ed.blueprint;
    }

    viewStorageKey() {
      const file = this.editor.scenarioSelect?.value || 'scenario';
      return `scenario-studio:bp-view:${file}`;
    }

    loadView() {
      try {
        const raw = localStorage.getItem(this.viewStorageKey());
        if (raw) {
          const v = JSON.parse(raw);
          if (v && Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.scale)) {
            this.view = { x: v.x, y: v.y, scale: Math.min(MAX_SCALE, Math.max(MIN_SCALE, v.scale)) };
            return true;
          }
        }
      } catch { /* ignore */ }
      return false;
    }

    saveView() {
      try { localStorage.setItem(this.viewStorageKey(), JSON.stringify(this.view)); } catch { /* ignore */ }
    }

    // ---- show / hide ------------------------------------------
    // Fullscreen is a property of the graph session, never of the document:
    // leaving the graph (to the step list, by any path) must always drop it,
    // otherwise its CSS keeps hiding the header with the List/Graph tabs and
    // the user is stranded in the list with no way back into the graph.
    clearFullscreen() {
      document.body.classList.remove('bp-fullscreen');
      const btn = this.canvas?.querySelector?.('#bp-fullscreen');
      const icon = btn?.querySelector?.('i');
      if (icon) icon.className = 'fa-solid fa-expand';
      if (btn) { btn.title = 'Full screen'; btn.setAttribute('aria-pressed', 'false'); }
    }

    show() {
      this.active = true;
      this.clearFullscreen();
      document.body.classList.add('bp-mode');
      const restored = this.loadView();
      this.render();
      // First visit for this scenario (or a brand-new device): frame the whole
      // graph. Without this a phone opens the graph on an empty patch of canvas.
      if (!restored) requestAnimationFrame(() => this.fitToView());
      this.updateMinimapVisibility();
      this.drawMinimap();
    }

    hide() {
      this.active = false;
      this.cancelConnect();
      this.clearSelection();
      this.closeCreateMenu();
      this.clearFullscreen();
      document.body.classList.remove('bp-mode');
    }

    // ---- view-state snapshot ----------------------------------
    snapshotViewState() {
      const vs = this.editor.getCurrentViewState
        ? this.editor.getCurrentViewState()
        : { groups: [], ungroupedSteps: [] };
      this.viewState = vs;
      this._scopeCache = new Map();     // event block per step, rebuilt on render
      this.stepGroup.clear();
      (vs.groups || []).forEach(g => (g.steps || []).forEach(id => this.stepGroup.set(id, g.id)));
      // flattened "list order" for implicit arrows
      const order = [];
      (vs.groups || []).forEach(g => (g.steps || []).forEach(id => order.push(id)));
      (vs.ungroupedSteps || []).forEach(id => order.push(id));
      this.flatOrder = order;
      return vs;
    }

    // ---- rendering --------------------------------------------
    render() {
      if (!this.active) return;
      const steps = this.editor.scenarioData.steps || [];

      this.snapshotViewState();
      // Edges depend on the data and on flatOrder (just refreshed): recompute
      // lazily once, then reuse for incomingSteps/drawWires of this render.
      this.invalidateEdgeCache();

      // reset layers (keep the wire svg element)
      Array.from(this.world.querySelectorAll('.bp-node, .bp-group, .bp-comment, .bp-frame')).forEach(n => n.remove());
      this.frameEls = new Map();
      this.triggerPins = new Map();
      this.nodeEls.clear();
      this.groupEls.clear();
      this.pinOut.clear();
      this.canvas.querySelector('.bp-empty')?.remove();

      const hasComments = (this.bp.comments || []).length > 0;
      if (steps.length === 0 && (this.viewState.groups || []).length === 0 && !hasComments) {
        this.renderEmpty();
        this.applyTransform();
        this.clearWires();
        this.renderEventLegend();
        return;
      }

      // Comments are the BACK layer: render them first so groups / steps /
      // components sit on top and can be placed inside a comment's area.
      this.renderComments();

      if (steps.length === 0 && (this.viewState.groups || []).length === 0) {
        // Empty graph but with comments: only comments to show.
        this.applyTransform();
        this.clearWires();
        this.renderEventLegend();
        return;
      }

      const allIds = new Set(steps.map(s => s.id));

      // group frames first (behind nodes)
      (this.viewState.groups || []).forEach(group => {
        const frame = this.buildGroupFrame(group);
        this.world.appendChild(frame);
        this.groupEls.set(group.id, frame);
      });

      const incoming = this.incomingSteps();
      steps.forEach(step => {
        const node = this.buildNode(step, allIds, incoming);
        this.world.appendChild(node);
        this.nodeEls.set(step.id, node);
      });

      // positions (auto-layout any missing)
      this.ensurePositions(steps);
      steps.forEach(step => {
        const pos = this.bp.positions[step.id];
        const node = this.nodeEls.get(step.id);
        if (node && pos) {
          node.style.left = `${Math.round(pos.x)}px`;
          node.style.top = `${Math.round(pos.y)}px`;
        }
      });

      this.positionPins();
      this.updateGroupFrames();
      // Snapshot effective rects so empty/auto-grown groups keep their box.
      this.groupEls.forEach((_, gid) => {
        if (!this.bp.groupRects[gid]) this.syncGroupRect(gid);
      });
      this.renderSideFrames();
      this.applyTransform();
      this.drawWires();
      this.renderEventLegend();
      // prune selection of ids that no longer exist, then re-apply styles
      this.selected.forEach(id => { if (!this.nodeEls.has(id)) this.selected.delete(id); });
      this.selectedGroups.forEach(id => { if (!this.groupEls.has(id)) this.selectedGroups.delete(id); });
      const liveComments = new Set((this.bp.comments || []).map(c => c.id));
      this.selectedComments.forEach(id => { if (!liveComments.has(id)) this.selectedComments.delete(id); });
      this.applySelectionStyles();
      this.updateMinimapVisibility();
      this.drawMinimap();
    }

    renderEmpty() {
      const div = document.createElement('div');
      div.className = 'bp-empty';
      div.innerHTML = `
        <i class="fa-solid fa-diagram-project"></i>
        <div class="bp-empty-title">Graph is empty</div>
        <div>Add a step with the “+” button on the graph toolbar or by double-clicking empty space.</div>`;
      this.canvas.appendChild(div);
    }

    // ---- comments (sticky notes) ------------------------------
    renderComments() {
      (this.bp.comments || []).forEach(cmt => {
        const el = this.buildCommentEl(cmt);
        this.world.appendChild(el);
      });
    }

    buildCommentEl(cmt) {
      const el = document.createElement('div');
      el.className = 'bp-comment';
      el.dataset.commentId = cmt.id;
      el.style.left = `${Math.round(cmt.x)}px`;
      el.style.top = `${Math.round(cmt.y)}px`;
      el.style.width = `${Math.round(cmt.w || 220)}px`;
      el.style.height = `${Math.round(cmt.h || 120)}px`;
      if (cmt.color) el.style.setProperty('--bp-comment-color', cmt.color);

      el.innerHTML = `
        <div class="bp-comment-head" title="Drag to move the note">
          <i class="fa-solid fa-note-sticky"></i>
          <span class="bp-comment-label">Comment</span>
          <span class="bp-comment-actions">
            <button data-cmt-action="color" title="Color"><i class="fa-solid fa-palette"></i></button>
            <button data-cmt-action="delete" title="Delete the note"><i class="fa-solid fa-trash-can"></i></button>
          </span>
        </div>
        <div class="bp-comment-body" data-role="text" contenteditable="false" spellcheck="false" title="Double-click to edit the text"></div>
        <div class="bp-comment-resize" title="Resize"></div>`;

      const body = el.querySelector('[data-role="text"]');
      body.textContent = cmt.text || '';
      body.setAttribute('data-placeholder', 'Double-click to add text…');

      // The body is read-only until double-clicked, so that pressing over it
      // pans the canvas (it's the back layer). Editing is opt-in.
      const beginEdit = () => {
        body.contentEditable = 'true';
        body.classList.add('is-editing');
        body.focus();
      };
      const endEdit = () => {
        body.contentEditable = 'false';
        body.classList.remove('is-editing');
      };
      body.addEventListener('dblclick', e => { e.stopPropagation(); beginEdit(); });
      body.addEventListener('pointerdown', e => { if (body.classList.contains('is-editing')) e.stopPropagation(); });
      body.addEventListener('blur', endEdit);
      body.addEventListener('input', () => {
        cmt.text = body.textContent;
        this.editor.dirty.markDirty?.();
      });

      // actions
      el.querySelectorAll('[data-cmt-action]').forEach(btn => {
        btn.addEventListener('pointerdown', e => e.stopPropagation());
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const a = btn.dataset.cmtAction;
          if (a === 'delete') this.deleteComment(cmt.id);
          else if (a === 'color') this.cycleCommentColor(cmt);
        });
      });

      // drag (by head)
      const head = el.querySelector('.bp-comment-head');
      head.addEventListener('pointerdown', e => {
        if (e.button !== 0 || e.target.closest('[data-cmt-action]')) return;
        e.preventDefault(); e.stopPropagation();
        this.startCommentDrag(el, cmt, e);
      });
      // resize
      const grip = el.querySelector('.bp-comment-resize');
      grip.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault(); e.stopPropagation();
        this.startCommentResize(el, cmt, e);
      });

      return el;
    }

    addComment(x, y) {
      const cmt = {
        id: `cmt_${this.editor.generateUUID ? this.editor.generateUUID() : Date.now()}`,
        x: Math.round(x), y: Math.round(y), w: 240, h: 130, text: ''
      };
      this.bp.comments.push(cmt);
      this.editor.dirty.markDirty?.();
      this.render();
      // focus the new note
      requestAnimationFrame(() => {
        const el = this.findCommentEl(cmt.id)?.querySelector('[data-role="text"]');
        el?.focus();
      });
      return cmt.id;
    }

    findCommentEl(id) {
      if (!this.world || id == null) return null;
      const target = String(id);
      for (const el of this.world.querySelectorAll('.bp-comment')) {
        if (el.dataset.commentId === target) return el;
      }
      return null;
    }

    deleteComment(id) {
      const i = this.bp.comments.findIndex(c => c.id === id);
      if (i < 0) return;
      this.bp.comments.splice(i, 1);
      this.editor.dirty.markDirty?.();
      this.render();
    }

    cycleCommentColor(cmt) {
      const palette = ['#ffcf5a', '#5ad1b4', '#6fa8ff', '#ff8fa3', '#c79bff', '#9be37d', '#ff9d5c'];
      const cur = palette.indexOf(cmt.color);
      cmt.color = palette[(cur + 1) % palette.length];
      this.editor.dirty.markDirty?.();
      this.render();
    }

    startCommentDrag(el, cmt, e) {
      // If this comment is part of a multi-selection, drag the whole selection.
      const multi = this.selectedComments.has(cmt.id) &&
        (this.selected.size + this.selectedGroups.size + this.selectedComments.size) > 1;
      if (multi) {
        const moveSet = this.collectMoveSet();
        moveSet.commentIds.add(cmt.id);
        this.startMultiDrag(moveSet, e);
        return;
      }
      el.classList.add('is-dragging');
      const drag = this.dragOrigin(e);
      const start = { x: cmt.x, y: cmt.y };
      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          cmt.x = start.x + dx; cmt.y = start.y + dy;
          el.style.left = `${Math.round(cmt.x)}px`;
          el.style.top = `${Math.round(cmt.y)}px`;
        },
        end: () => {
          el.classList.remove('is-dragging');
          if (drag.isMoved()) this.editor.dirty.markDirty?.();
        }
      });
    }

    startCommentResize(el, cmt, e) {
      const drag = this.dragOrigin(e);
      const start = { w: cmt.w || 240, h: cmt.h || 130 };
      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          cmt.w = Math.max(140, start.w + dx);
          cmt.h = Math.max(80, start.h + dy);
          el.style.width = `${Math.round(cmt.w)}px`;
          el.style.height = `${Math.round(cmt.h)}px`;
        },
        end: () => {
          if (drag.isMoved()) this.editor.dirty.markDirty?.();
        }
      });
    }

    // ---- group frames -----------------------------------------
    buildGroupFrame(group) {
      const frame = document.createElement('div');
      frame.className = 'bp-group';
      frame.dataset.groupId = group.id;
      frame.dataset.cutscene = String(Boolean(group.cutscene));

      const header = document.createElement('div');
      header.className = 'bp-group-header';

      // The event of a group is the block the server runs it in — the frame is
      // tinted with that event's colour (and the legend in the corner lists
      // them), so two events never look like one continuous flow.
      const eventStyle = this.eventStyle(group.event_key);
      frame.style.setProperty('--bp-event-color', eventStyle.color);
      frame.classList.add(eventStyle.isEvent ? 'is-event' : 'is-base');
      frame.dataset.eventKey = eventStyle.key;
      frame.title = `${group.name || 'Group'} — ${eventStyle.label}`;

      const flag = document.createElement('i');
      flag.className = `bp-group-flag ${eventStyle.icon}`;
      flag.title = eventStyle.isEvent
        ? `Event: ${eventStyle.label} (${group.event_key}) — its steps never link outside this event`
        : 'Group without an event';
      header.appendChild(flag);

      const title = document.createElement('span');
      title.className = 'bp-group-title';
      title.textContent = group.name || 'Group';
      title.contentEditable = 'true';
      title.spellcheck = false;
      title.addEventListener('pointerdown', e => e.stopPropagation());
      title.addEventListener('click', e => e.stopPropagation());
      title.addEventListener('keydown', e => {
        if (e.key === 'Enter') { e.preventDefault(); title.blur(); }
      });
      title.addEventListener('blur', () => {
        const name = title.textContent.trim() || 'Group';
        this.editor.renameGroupSilent?.(group.id, name) ?? this.editor.renameGroup?.(group.id, name);
      });
      header.appendChild(title);

      // event flag selector
      const sel = document.createElement('select');
      sel.className = 'bp-group-event';
      sel.title = 'Group event';
      sel.addEventListener('pointerdown', e => e.stopPropagation());
      sel.innerHTML = ['<option value="">No event</option>']
        .concat(Object.entries(this.editor.scenarioEvents || {})
          .filter(([k]) => k !== 'general')
          .map(([k, label]) => `<option value="${k}">${this.esc(label)}</option>`)).join('');
      sel.value = eventStyle.isEvent ? group.event_key : '';
      sel.addEventListener('change', e => {
        e.stopPropagation();
        this.editor.setGroupEventKey?.(group.id, sel.value || null);
      });
      header.appendChild(sel);

      const settings = this.editor.cutscenes?.groupSettingsButton?.(group, true);
      if (settings) header.appendChild(settings);

      const del = document.createElement('button');
      del.className = 'bp-group-del';
      del.title = 'Delete the group';
      del.innerHTML = '<i class="fa-solid fa-xmark"></i>';
      del.addEventListener('pointerdown', e => e.stopPropagation());
      del.addEventListener('click', e => {
        e.stopPropagation();
        this.editor.openDeleteGroupModal?.(group.id);
      });
      header.appendChild(del);

      frame.appendChild(header);

      // resize handle (bottom-right) — lets the user enlarge the group band
      const grip = document.createElement('div');
      grip.className = 'bp-group-resize';
      grip.title = 'Drag to resize the group';
      grip.innerHTML = '<i class="fa-solid fa-up-right-and-down-left-from-center"></i>';
      grip.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.startGroupResize(group.id, e);
      });
      frame.appendChild(grip);

      // drag whole group by header
      header.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        if (e.target.closest('.bp-group-title, .bp-group-event, button')) return;
        e.preventDefault();
        e.stopPropagation();
        this.startGroupDrag(group.id, e);
      });

      return frame;
    }

    groupMembers(groupId) {
      const g = (this.viewState.groups || []).find(x => x.id === groupId);
      if (!g) return [];
      return (g.steps || []).filter(id => this.nodeEls.has(id));
    }

    // Tight bounding box (incl. padding + header) around the member nodes.
    memberBounds(groupId, excludeStepId = null) {
      let members = this.groupMembers(groupId);
      if (excludeStepId) members = members.filter(id => id !== excludeStepId);
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      members.forEach(id => {
        const p = this.bp.positions[id];
        const node = this.nodeEls.get(id);
        if (!p || !node) return;
        minX = Math.min(minX, p.x);
        minY = Math.min(minY, p.y);
        maxX = Math.max(maxX, p.x + node.offsetWidth);
        maxY = Math.max(maxY, p.y + node.offsetHeight);
      });
      if (!Number.isFinite(minX)) return null;
      return {
        x: minX - GROUP_PAD,
        y: minY - GROUP_PAD - GROUP_HEADER,
        w: (maxX - minX) + GROUP_PAD * 2,
        h: (maxY - minY) + GROUP_PAD * 2 + GROUP_HEADER
      };
    }

    // Effective rectangle = union of the user-resized rect and member bounds,
    // so the frame always *contains* its steps (it can be grown manually but
    // never shrinks below its content — this is what stops steps "escaping").
    groupRect(groupId, excludeStepId = null) {
      const stored = this.bp.groupRects[groupId];
      const bounds = this.memberBounds(groupId, excludeStepId);

      if (!stored && !bounds) {
        const anchor = this.defaultGroupAnchor(groupId);
        return { x: anchor.x, y: anchor.y, w: 260, h: 160, empty: true };
      }
      if (stored && !bounds) {
        return { ...stored, empty: true };
      }
      if (!stored && bounds) {
        return { ...bounds, empty: false };
      }
      // union(stored, bounds)
      const x = Math.min(stored.x, bounds.x);
      const y = Math.min(stored.y, bounds.y);
      const r = Math.max(stored.x + stored.w, bounds.x + bounds.w);
      const b = Math.max(stored.y + stored.h, bounds.y + bounds.h);
      return { x, y, w: r - x, h: b - y, empty: false };
    }

    defaultGroupAnchor(groupId) {
      const idx = (this.viewState.groups || []).findIndex(g => g.id === groupId);
      const anchor = { x: 60 + idx * 40, y: 60 + idx * 200 };
      this.bp.groupRects[groupId] = { x: anchor.x, y: anchor.y, w: 280, h: 180 };
      return anchor;
    }

    // Persist the current effective rect so groups remember manual sizing and
    // auto-grown content between renders / saves.
    syncGroupRect(groupId) {
      const r = this.groupRect(groupId);
      this.bp.groupRects[groupId] = { x: r.x, y: r.y, w: r.w, h: r.h };
      return r;
    }

    updateGroupFrames() {
      this.groupEls.forEach((frame, groupId) => {
        const r = this.groupRect(groupId);
        frame.style.left = `${r.x}px`;
        frame.style.top = `${r.y}px`;
        frame.style.width = `${r.w}px`;
        frame.style.height = `${r.h}px`;
        frame.classList.toggle('is-empty', !!r.empty);
      });
    }

    startGroupDrag(groupId, e) {
      // If this group is part of a multi-selection, drag the whole selection.
      const multi = this.selectedGroups.has(groupId) &&
        (this.selected.size + this.selectedGroups.size + this.selectedComments.size) > 1;
      if (multi) {
        const moveSet = this.collectMoveSet();
        moveSet.groupIds.add(groupId);
        this.groupMembers(groupId).forEach(id => moveSet.stepIds.add(id));
        this.startMultiDrag(moveSet, e);
        return;
      }

      const frame = this.groupEls.get(groupId);
      frame?.classList.add('is-dragging');
      const drag = this.dragOrigin(e);
      const members = this.groupMembers(groupId);
      const startPos = new Map(members.map(id => [id, { ...this.bp.positions[id] }]));
      const startRect = { ...this.groupRect(groupId) };

      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          // Move the frame and all its members together.
          members.forEach(id => {
            const sp = startPos.get(id);
            const np = { x: sp.x + dx, y: sp.y + dy };
            this.bp.positions[id] = np;
            const node = this.nodeEls.get(id);
            if (node) { node.style.left = `${np.x}px`; node.style.top = `${np.y}px`; }
          });
          this.bp.groupRects[groupId] = {
            x: startRect.x + dx, y: startRect.y + dy, w: startRect.w, h: startRect.h
          };
          this.updateGroupFrames();
          this.scheduleWireRedraw();
        },
        end: () => {
          frame?.classList.remove('is-dragging');
          if (drag.isMoved()) { this.syncGroupRect(groupId); this.editor.dirty.markDirty?.(); }
        }
      });
    }

    // Generic multi-selection drag (used when grabbing a selected group/comment).
    startMultiDrag(moveSet, e) {
      const drag = this.dragOrigin(e);
      const { startNode, startComment, startGroupRect } = this.selectionStart(moveSet);
      moveSet.stepIds.forEach(id => this.nodeEls.get(id)?.classList.add('is-dragging'));

      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          this.translateSelection(moveSet, startNode, startComment, startGroupRect, dx, dy);
          this.scheduleWireRedraw();
        },
        end: () => {
          moveSet.stepIds.forEach(id => this.nodeEls.get(id)?.classList.remove('is-dragging'));
          if (drag.isMoved()) {
            this.groupEls.forEach((_, gid) => this.syncGroupRect(gid));
            this.editor.dirty.markDirty?.();
          }
        }
      });
    }

    startGroupResize(groupId, e) {
      const frame = this.groupEls.get(groupId);
      frame?.classList.add('is-resizing');
      const drag = this.dragOrigin(e);
      const startRect = { ...this.groupRect(groupId) };

      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          // Grow/shrink from bottom-right; auto-fit (union with member bounds)
          // guarantees we never clip the contained steps.
          const w = Math.max(180, startRect.w + dx);
          const h = Math.max(120, startRect.h + dy);
          this.bp.groupRects[groupId] = { x: startRect.x, y: startRect.y, w, h };
          this.updateGroupFrames();
        },
        end: () => {
          frame?.classList.remove('is-resizing');
          if (drag.isMoved()) { this.syncGroupRect(groupId); this.editor.dirty.markDirty?.(); }
        }
      });
    }

    // ---- nodes ------------------------------------------------
    buildNode(step, allIds, incoming = this.incomingSteps()) {
      const node = document.createElement('div');
      node.className = 'bp-node';
      node.dataset.stepId = step.id;

      const components = (step.components || []).filter(Boolean);
      const isRoot = !incoming.has(step.id);
      // Which event block the step runs in — drives the accent colour and the
      // "start of an event" marker on the node.
      const eventStyle = this.eventStyle(this.eventKeyOfStep(step.id));
      node.dataset.eventKey = eventStyle.key;
      node.style.setProperty('--bp-event-color', eventStyle.color);
      node.classList.toggle('has-event', eventStyle.isEvent);
      const headColor = isRoot
        ? 'linear-gradient(180deg, rgba(255,255,255,.16), rgba(255,255,255,0)), #7c2430'
        : 'linear-gradient(180deg, rgba(255,255,255,.16), rgba(255,255,255,0)), #243049';
      node.style.setProperty('--bp-head', headColor);
      // The first step of an event is where that event starts running — label
      // it, otherwise "this node has no incoming wire" looks like a mistake.
      const eventRootChip = (isRoot && eventStyle.isEvent)
        ? `<span class="bp-node-event" title="Start of the event: ${this.esc(eventStyle.label)}"><i class="${eventStyle.icon}"></i><span>${this.esc(eventStyle.label)}</span></span>`
        : '';

      // completion-logic presentation (shared with the list view)
      const logic = this.editor.getCompletionLogic
        ? this.editor.getCompletionLogic(step)
        : ((step.completion_logic === 'any_of' || step.completion_logic === 'sequential') ? step.completion_logic : 'all_of');
      const lmeta = this.editor.completionLogicMeta
        ? this.editor.completionLogicMeta(logic)
        : ({ all_of: { short: 'AND', sep: 'AND' }, any_of: { short: 'OR', sep: 'OR' }, sequential: { short: '1·2·3', sep: '→' } }[logic]);
      // Completion logic only matters with 2+ components — hide all logic UI otherwise.
      const showLogic = components.length > 1;

      // header
      const header = document.createElement('div');
      header.className = 'bp-node-header';
      header.innerHTML = `
        <span class="bp-drag-zone" title="Drag to move the step"><i class="fa-solid fa-grip-vertical"></i></span>
        <span class="bp-node-title" data-role="title" title="Click to rename; double-click for quick settings">${this.esc(step.id)}</span>
        ${eventRootChip}
        ${showLogic ? `<span class="bp-logic-badge" data-logic="${logic}" title="Completion logic: ${this.esc(lmeta.short)} — click to switch">${this.esc(lmeta.short)}</span>` : ''}
        <span class="bp-node-actions">
          <button data-bp-action="settings" title="Quick settings"><i class="fa-solid fa-sliders"></i></button>
          <button data-bp-action="edit-step" title="Show in the list"><i class="fa-solid fa-up-right-from-square"></i></button>
          <button data-bp-action="add-comp" title="Add a component"><i class="fa-solid fa-plus"></i></button>
          <button data-bp-action="del-step" title="Delete the step"><i class="fa-solid fa-trash-can"></i></button>
        </span>`;
      // input exec pin on the header
      const inPin = document.createElement('span');
      inPin.className = 'bp-pin bp-pin-in';
      inPin.style.setProperty('--bp-pin-color', 'var(--bp-wire-exec)');
      header.appendChild(inPin);
      if (step.msg_info) header.title = String(step.msg_info);
      node.appendChild(header);

      // body
      const body = document.createElement('div');
      body.className = 'bp-node-body';

      if ((step.timeout !== undefined && step.timeout !== 0) || step.timeout_step_id) {
        const row = document.createElement('div');
        row.className = 'bp-step-timer';
        const target = step.timeout_step_id;
        const invalid = target && target !== '::end' &&
          (!allIds.has(target) || this.eventKeyOfStep(target) !== this.eventKeyOfStep(step.id));
        const label = window.EditorCore.I18n?.t?.('Step timeout') || 'Step timeout';
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.bpAction = 'settings';
        button.innerHTML = '<i class="fa-solid fa-stopwatch" aria-hidden="true"></i> <span></span>';
        // A target without a running timer is kept in the data but never
        // fires on the server: show it muted and without an output pin, so
        // the row never offers a wire that getEdges() would not draw.
        const armed = !!step.timeout;
        const duration = !armed ? '' : typeof step.timeout === 'number' ? `${step.timeout} s` : step.timeout;
        const off = window.EditorCore.I18n?.t?.('timer off') || 'timer off';
        const text = `${label}${duration ? ` · ${duration}` : armed ? '' : ` · ${off}`}${target ? ` → ${target}` : ''}`;
        button.querySelector('span').textContent = text;
        const view = window.EditorCore.ScenarioExprInput;
        if (view && armed && typeof step.timeout === 'string') {
          // the formula keeps its colours in the timer row
          button.querySelector('span').innerHTML = `${this.esc(label)} · ${view.formulaHtml(step.timeout)}${target ? ` → ${this.esc(target)}` : ''}`;
        }
        button.title = text;
        if (invalid) button.dataset.invalid = 'true';
        if (!armed) row.dataset.inactive = 'true';
        row.appendChild(button);
        if (armed) {
          // The timer is an outcome like any other: drag its dot to a step.
          // Without a target the server takes the normal transition when the
          // time is up — the dashed line from this dot shows where that is.
          const pin = document.createElement('span');
          const connected = !!target && target !== '::end' && !invalid;
          pin.className = `bp-pin bp-pin-out bp-pin-dot${connected || target === '::end' ? ' is-connected' : ''}`;
          pin.style.setProperty('--bp-pin-color', WIRE_COLORS.timeout_step_id);
          pin.dataset.field = 'timeout_step_id';
          const lbl = document.createElement('span');
          lbl.className = 'bp-pin-label';
          lbl.textContent = target === '::end' ? '⏱■' : '⏱';
          pin.appendChild(lbl);
          const t = text => window.EditorCore.I18n?.t?.(text) || text;
          pin.title = target
            ? `${label} → ${target} (${t('drag to redirect; double-click to delete')})`
            : t('Drag to a step: where the scenario goes when the time is up');
          pin.addEventListener('pointerdown', ev => {
            if (ev.button !== 0) return;
            ev.preventDefault();
            ev.stopPropagation();
            this.startConnect(step.id, '', 'timeout_step_id', pin, ev);
          });
          pin.addEventListener('click', ev => ev.stopPropagation());
          pin.addEventListener('dblclick', ev => {
            ev.stopPropagation();
            if (target) this.clearLink(step.id, '', 'timeout_step_id');
          });
          row.appendChild(pin);
          this.pinOut.set(`${step.id}::timeout_step_id`, { pin, row });
        }
        body.appendChild(row);
      }

      if (step.call_step_id) {
        const row = document.createElement('div');
        row.className = 'bp-step-timer';
        const button = document.createElement('button');
        button.type = 'button';
        button.dataset.bpAction = 'settings';
        const label = window.EditorCore.I18n?.t?.('Call step ID (phase subroutine)') || 'Call step ID (phase subroutine)';
        button.textContent = `${label} → ${step.call_step_id}`;
        row.appendChild(button);
        const pin = document.createElement('span');
        pin.className = 'bp-pin bp-pin-out bp-pin-dot is-connected';
        pin.dataset.field = 'call_step_id';
        pin.title = button.textContent;
        pin.addEventListener('pointerdown', ev => {
          if (ev.button !== 0) return;
          ev.preventDefault();
          ev.stopPropagation();
          this.startConnect(step.id, '', 'call_step_id', pin, ev);
        });
        pin.addEventListener('click', ev => ev.stopPropagation());
        pin.addEventListener('dblclick', ev => { ev.stopPropagation(); this.clearLink(step.id, '', 'call_step_id'); });
        row.appendChild(pin);
        this.pinOut.set(`${step.id}::call_step_id`, { pin, row });
        body.appendChild(row);
      }

      if (components.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'bp-empty-comp';
        empty.textContent = 'No components';
        body.appendChild(empty);
      }

      components.forEach((comp, index) => {
        // AND / OR separator between component rows (mirrors the list view).
        if (showLogic && index > 0 && (logic === 'all_of' || logic === 'any_of')) {
          const sep = document.createElement('div');
          sep.className = 'bp-comp-sep';
          sep.dataset.logic = logic;
          sep.innerHTML = `<span>${this.esc(lmeta.sep)}</span>`;
          body.appendChild(sep);
        }

        const info = this.editor.componentTypes[comp.type]
          || this.editor.allComponentTypes[comp.type]
          || { name: comp.type, icon: 'fa-solid fa-question-circle', class: 'default' };
        // the list and the graph share one palette: the component category
        const color = info.category
          ? `var(--sc-cat-${info.category}, ${CLASS_COLORS[info.class] || CLASS_COLORS.default})`
          : CLASS_COLORS[info.class] || CLASS_COLORS.default;
        const fields = this.editor.getGraphComponentFields?.(comp) || this.editor.getComponentLinkFields(comp) || ['next_step_id'];
        const links = this.editor.getGraphComponentLinks?.(comp) || this.editor.getComponentLinks(comp, fields) || [];
        const linkByField = new Map(links.map(l => [l.field, l.targetId]));

        const row = document.createElement('div');
        row.className = 'bp-comp';
        row.dataset.componentId = comp.component_id;
        if (info.category) row.dataset.category = info.category;
        if (typeof this.editor.componentKind === 'function') row.dataset.kind = this.editor.componentKind(info);
        if (fields.length > 1) {
          row.classList.add('bp-multi-output');
          row.style.setProperty('--bp-outputs', fields.length + 1);
        }
        row.style.setProperty('--bp-comp-color', color);

        const broken = links.some(l => l.targetId !== '::end' && !allIds.has(l.targetId));
        if (broken) row.classList.add('is-broken');
        // Links pointing into another event block: they are in the data, but
        // never drawn and never executed. Flag the row so the dead link can be
        // removed from the source instead of silently disappearing.
        const crossEvent = links.find(l => allIds.has(l.targetId)
          && this.eventKeyOfStep(l.targetId) !== this.eventKeyOfStep(step.id));
        if (crossEvent) row.classList.add('is-cross-event');
        const crossEventTag = crossEvent
          ? `<span class="bp-cross-event-tag" title="Link to «${this.esc(this.eventStyle(this.eventKeyOfStep(crossEvent.targetId)).label)}» — a different event, so this link is ignored. Double-click the link dot to remove it.">⚠</span>`
          : '';

        const orderChip = (showLogic && logic === 'sequential')
          ? `<span class="bp-comp-order" title="Sequence step #${index + 1}">${index + 1}</span>`
          : '';
        row.innerHTML = `
          ${orderChip}
          <i class="bp-comp-icon ${this.esc(info.icon)}" title="Drag by the icon to move the component to another step"></i>
          <div class="bp-comp-text">
            <div class="bp-comp-name">${this.esc(info.name)}${broken ? '<span class="bp-broken-tag">⚠</span>' : ''}${crossEventTag}</div>
            <div class="bp-comp-sum">${this.editor.getComponentSummary(comp) || ''}</div>
          </div>
          <span class="bp-comp-actions">
            <button data-bp-comp-action="edit" title="Edit the component"><i class="fa-solid fa-pencil"></i></button>
            <button data-bp-comp-action="duplicate" title="Duplicate the component"><i class="fa-regular fa-copy"></i></button>
            <button data-bp-comp-action="delete" title="Delete the component"><i class="fa-regular fa-trash-can"></i></button>
          </span>`;

        if (info.outcomes) {
          const paths = document.createElement('div');
          paths.className = 'bp-outcomes';
          info.linkTargets.forEach((key, index) => {
            const line = document.createElement('span');
            const wait = index === 1 && key === 'fail_step_id' && !comp.check_once && (!comp.timeout || info.timedObjective);
            const label = info.outcomes[index];
            const target = comp[key] || (wait ? '…' : comp.next_step_id || '↓');
            line.textContent = (index ? '✗ ' : '✓ ') + (window.EditorCore.I18n?.t?.(label) || label) + ' → ' + target;
            line.title = line.textContent;
            paths.appendChild(line);
          });
          row.querySelector('.bp-comp-text').appendChild(paths);
        }
        if ((comp.route_variable && comp.type !== 'branch_variable') || comp.execution_time_variable) {
          const badge = document.createElement('div');
          badge.className = 'bp-variable';
          const parts = [];
          if (comp.route_variable && comp.type !== 'branch_variable') parts.push(`${comp.route_variable} ⇄ ${comp.route_source || (comp.route_value ?? 0)}`);
          if (comp.execution_time_variable) parts.push(`◷ ${comp.execution_time_variable}`);
          badge.textContent = parts.join(' · ');
          badge.title = badge.textContent;
          row.querySelector('.bp-comp-text').appendChild(badge);
        }

        // Component action buttons (edit / duplicate / delete) — don't start a drag.
        row.querySelectorAll('[data-bp-comp-action]').forEach(btn => {
          btn.addEventListener('pointerdown', ev => ev.stopPropagation());
          btn.addEventListener('click', ev => {
            ev.stopPropagation();
            const action = btn.dataset.bpCompAction;
            if (action === 'edit') {
              this.editor.openEditModal(step.id, comp.component_id);
            } else if (action === 'duplicate') {
              this.editor.handleDuplicate(step.id, comp.component_id);
            } else if (action === 'delete') {
              this.editor.handleDelete(step.id, comp.component_id);
            }
          });
        });

        // Drag a component (by its icon) between steps.
        const iconEl = row.querySelector('.bp-comp-icon');
        iconEl.addEventListener('pointerdown', ev => {
          if (ev.button !== 0) return;
          ev.preventDefault();
          ev.stopPropagation();
          this.startCompDrag(step.id, comp.component_id, row, ev);
        });

        // connection dots — one per link field (filled or empty)
        fields.forEach(field => {
          const pin = document.createElement('span');
          const connected = !!linkByField.get(field);
          const targetId = linkByField.get(field);
          const targetEvent = connected ? this.eventStyle(this.eventKeyOfStep(targetId)) : null;
          const pinCrossEvent = !!connected && targetId !== '::end' && this.eventKeyOfStep(targetId) !== this.eventKeyOfStep(step.id);
          pin.className = `bp-pin bp-pin-out bp-pin-dot${connected ? ' is-connected' : ''}${pinCrossEvent ? ' is-cross-event' : ''}`;
          const color2 = pinCrossEvent ? 'var(--bp-wire-false)' : (WIRE_COLORS[field] || WIRE_COLORS._data);
          pin.style.setProperty('--bp-pin-color', color2);
          pin.dataset.field = field;
          const outcome = info.linkTargets?.indexOf(field);
          const label = info.outcomes?.[outcome];
          const short = (label ? (outcome === 0 ? '✓' : '✗') : FIELD_SHORT[field] || (fields.length > 1 ? '→' : '')) + (targetId === '::end' ? '■' : '');
          if (short) {
            const lbl = document.createElement('span');
            lbl.className = 'bp-pin-label';
            lbl.textContent = short;
            pin.appendChild(lbl);
          }
          pin.title = pinCrossEvent
            ? `Link: ${field} → ${targetId} — «${targetEvent.label}» is a different event, so this link is ignored (double-click to delete)`
            : connected
              ? `Link: ${field} → ${targetId} (drag to redirect; double-click to delete)`
              : `Drag to create a link (${field})`;
          if (label) {
            const caption = window.EditorCore.I18n?.t?.(label) || label;
            pin.title = caption + ' · ' + pin.title;
          }
          const nested = this.editor.getNestedStepLinks?.(comp).find(ref => ref.path === field);
          if (nested?.owner?.label) pin.title = `${nested.owner.label} · ${pin.title}`;
          pin.addEventListener('pointerdown', ev => {
            if (ev.button !== 0) return;
            ev.preventDefault();
            ev.stopPropagation();
            this.startConnect(step.id, comp.component_id, field, pin, ev);
          });
          pin.addEventListener('click', ev => ev.stopPropagation());
          pin.addEventListener('dblclick', ev => {
            ev.stopPropagation();
            if (connected) this.clearLink(step.id, comp.component_id, field);
          });
          row.appendChild(pin);
          this.pinOut.set(`${step.id}:${comp.component_id}:${field}`, { pin, row, count: fields.length });
        });

        body.appendChild(row);
      });

      node.appendChild(body);
      this.bindNodeEvents(node, step);
      return node;
    }

    // ---- side columns: triggers and variables -------------------
    // Two slim frames left of the steps: «Triggers» (game events that update a
    // variable or jump to a step — a jump has its own output pin) and
    // «Variables» (the described counters of the scenario plus the ones only
    // found in the data). Items stack in one vertical line; the frame moves
    // by its header and remembers where it was put (blueprint.frames).
    collectTriggerItems() {
      const data = this.editor.scenarioData || {};
      const items = [];
      const push = (scope, list) => (Array.isArray(list) ? list : []).forEach((trigger, index) => {
        if (trigger && typeof trigger === 'object') items.push({ scope, index, trigger });
      });
      push('', data.triggers);
      Object.entries(data.eventTriggers || {}).forEach(([scope, list]) => push(scope, list));
      return items;
    }

    hasSideFrames() {
      return typeof this.editor.getRunTriggers === 'function' && typeof this.editor.collectScenarioVariables === 'function';
    }

    frameDefaultPos(key) {
      const { minX, minY } = this.graphBounds(null, { frames: false });
      const x = Number.isFinite(minX) ? minX - FRAME_W - 140 : -FRAME_W - 140;
      const y = Number.isFinite(minY) ? minY : 60;
      if (key === 'triggers') return { x: Math.round(x), y: Math.round(y) };
      const other = this.frameEls?.get('triggers');
      const pos = this.framePos('triggers');
      return other ? { x: pos.x, y: pos.y + (other.offsetHeight || 40) + 36 } : pos;
    }

    framePos(key) {
      const saved = this.bp.frames?.[key];
      if (saved && Number.isFinite(saved.x) && Number.isFinite(saved.y)) return saved;
      return this.frameDefaultPos(key);
    }

    renderSideFrames() {
      this.frameEls = new Map();
      this.triggerPins = new Map();
      // a re-render drops the hovered block before its mouseleave fires
      this.world.classList.remove('is-var-focus');
      if (!this.hasSideFrames()) return;
      const T = text => window.EditorCore?.I18n?.t?.(text) || text;
      const triggers = this.collectTriggerItems();
      const variables = [...(this.editor.collectScenarioVariables() || new Map())];

      const frame = (key, icon, title, count, addTitle) => {
        const el = document.createElement('div');
        el.className = 'bp-frame';
        el.dataset.frame = key;
        el.innerHTML = `
          <div class="bp-frame-head" title="${this.esc(T('Drag to move the column'))}">
            ${icon}<span class="bp-frame-title">${this.esc(T(title))}</span>
            ${count ? `<span class="bp-frame-count">${count}</span>` : ''}
            <button type="button" data-frame-add title="${this.esc(T(addTitle))}"><i class="fa-solid fa-plus"></i></button>
          </div>
          <div class="bp-frame-body"></div>`;
        el.classList.toggle('is-empty', !count);
        this.world.appendChild(el);
        this.frameEls.set(key, el);
        const head = el.querySelector('.bp-frame-head');
        head.querySelector('[data-frame-add]').addEventListener('pointerdown', ev => ev.stopPropagation());
        head.addEventListener('pointerdown', ev => {
          if (ev.button !== 0 || ev.target.closest('button')) return;
          ev.preventDefault();
          ev.stopPropagation();
          this.startFrameDrag(key, el, ev);
        });
        return el;
      };

      // An empty column is not drawn: «Trigger step» / «Variable» in the
      // create menu (double-click the canvas) adds the first item.
      // Triggers
      if (triggers.length) {
        const tFrame = frame('triggers', '<i class="fa-solid fa-bolt bp-frame-icon"></i>', 'Triggers', triggers.length, 'Add a trigger that jumps to a step');
        tFrame.querySelector('[data-frame-add]').addEventListener('click', ev => {
          ev.stopPropagation();
          this.addTriggerStep('');
        });
        const tBody = tFrame.querySelector('.bp-frame-body');
        triggers.forEach(item => tBody.appendChild(this.buildTriggerBlock(item)));
      }

      // Variables
      if (variables.length) {
        const vFrame = frame('variables', '<span class="sx-kind sx-kind-var bp-frame-icon">$</span>', 'Variables', variables.length, 'Add a variable');
        vFrame.querySelector('[data-frame-add]').addEventListener('click', ev => {
          ev.stopPropagation();
          const name = this.editor.addVariableDef?.();
          if (name) this.editor.openVariablePanel?.(name);
        });
        const vBody = vFrame.querySelector('.bp-frame-body');
        variables.forEach(([name, info]) => vBody.appendChild(this.buildVariableBlock(name, info)));
      }

      // The stack stays where it first appeared: without a stored place it
      // would jump each time a step is moved past the left edge. Variables
      // follow right below the triggers until they are moved on their own.
      if (this.nodeEls.size && (triggers.length || variables.length) && !this.bp.frames?.triggers) {
        (this.bp.frames || (this.bp.frames = {})).triggers = this.frameDefaultPos('triggers');
      }
      this.positionFrames();
    }

    positionFrames() {
      ['triggers', 'variables'].forEach(key => {
        const el = this.frameEls?.get(key);
        if (!el) return;
        const p = this.framePos(key);
        el.style.left = `${Math.round(p.x)}px`;
        el.style.top = `${Math.round(p.y)}px`;
      });
    }

    startFrameDrag(key, el, e) {
      const start = { ...this.framePos(key) };
      const drag = this.dragOrigin(e);
      el.classList.add('is-dragging');
      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          const frames = this.bp.frames || (this.bp.frames = {});
          frames[key] = { x: Math.round(start.x + dx), y: Math.round(start.y + dy) };
          this.positionFrames();
          this.scheduleWireRedraw();
        },
        end: () => {
          el.classList.remove('is-dragging');
          if (drag.isMoved()) this.editor.dirty?.markDirty?.();
        }
      });
    }

    triggerLabel(trigger) {
      const view = window.EditorCore?.ScenarioExprInput;
      const value = trigger.do?.value ?? 0;
      const ops = { set: '=', add: '+=', sub: '−=', min: 'min', max: 'max' };
      const op = ops[trigger.do?.operation || 'set'] || '=';
      const formula = view ? view.formulaHtml(value, { event: true }) : this.esc(value);
      const name = trigger.do?.variable ? `<span class="sx-var">${this.esc(trigger.do.variable)}</span>` : '<span class="bp-muted">?</span>';
      return ['min', 'max'].includes(op) ? `${name} = ${op}(${name}, ${formula})` : `${name} ${op} ${formula}`;
    }

    buildTriggerBlock({ scope, index, trigger }) {
      const T = text => window.EditorCore?.I18n?.t?.(text) || text;
      const events = window.EditorCore?.schemas?.triggerEvents || [trigger.event];
      const block = document.createElement('div');
      block.className = 'bp-trigger';
      block.dataset.scope = scope;
      block.dataset.index = String(index);
      const style = this.eventStyle(scope);
      if (style.isEvent) {
        block.classList.add('has-event');
        block.style.setProperty('--bp-event-color', style.color);
      }
      const isGoto = trigger.goto !== undefined;
      block.classList.add(isGoto ? 'is-goto' : 'is-do');
      const view = window.EditorCore?.ScenarioExprInput;
      const when = trigger.when ? (view ? view.formulaHtml(trigger.when, { event: true }) : this.esc(trigger.when)) : '';
      const options = [...new Set([...events, trigger.event].filter(Boolean))]
        .map(name => `<option value="${this.esc(name)}" ${name === trigger.event ? 'selected' : ''}>${this.esc(name)}</option>`).join('');
      const target = trigger.goto;
      const targetOk = target && this.nodeEls.has(target) && this.eventKeyOfStep(target) === style.key;
      block.innerHTML = `
        <div class="bp-trigger-head">
          <i class="fa-solid fa-bolt" aria-hidden="true"></i>
          <select class="bp-trigger-event" aria-label="${this.esc(T('Game event'))}">${options}</select>
          <span class="bp-trigger-actions">
            <button type="button" data-trigger-action="edit" title="${this.esc(T('Edit the trigger'))}"><i class="fa-solid fa-pencil"></i></button>
            <button type="button" data-trigger-action="delete" title="${this.esc(T('Delete the trigger'))}"><i class="fa-regular fa-trash-can"></i></button>
          </span>
        </div>
        ${style.isEvent ? `<div class="bp-trigger-scope"><i class="${style.icon}"></i> ${this.esc(style.label)}</div>` : ''}
        ${when ? `<div class="bp-trigger-when"><span>${this.esc(T('Condition'))}</span> ${when}</div>` : ''}
        <div class="bp-trigger-out">${isGoto
          ? (target ? `→ <b>${this.esc(target)}</b>${targetOk ? '' : ' <span class="bp-broken-tag">⚠</span>'}` : `<span class="bp-muted">${this.esc(T('Drag the dot to a step'))}</span>`)
          : this.triggerLabel(trigger)}${trigger.once ? ` <span class="bp-trigger-once" title="${this.esc(T('Once per run'))}">1×</span>` : ''}</div>`;

      const select = block.querySelector('select');
      select.addEventListener('pointerdown', ev => ev.stopPropagation());
      select.addEventListener('change', () => this.setTriggerEvent(scope, index, select.value));
      block.querySelectorAll('[data-trigger-action]').forEach(button => {
        button.addEventListener('pointerdown', ev => ev.stopPropagation());
        button.addEventListener('click', ev => {
          ev.stopPropagation();
          if (button.dataset.triggerAction === 'edit') this.editor.openTriggerPanel?.(scope, index);
          else this.deleteTrigger(scope, index);
        });
      });
      block.addEventListener('dblclick', ev => {
        if (ev.target.closest('select, button, .bp-pin')) return;
        ev.stopPropagation();
        this.editor.openTriggerPanel?.(scope, index);
      });
      // hovering an action shows the variable it changes
      if (!isGoto && trigger.do?.variable) {
        block.addEventListener('mouseenter', () => this.highlightVariable(trigger.do.variable));
        block.addEventListener('mouseleave', () => this.highlightVariable(null));
      }

      if (isGoto) {
        const pin = document.createElement('span');
        const connected = !!targetOk;
        pin.className = `bp-pin bp-pin-out bp-pin-dot${connected ? ' is-connected' : ''}`;
        pin.style.setProperty('--bp-pin-color', TRIGGER_COLOR);
        pin.title = connected
          ? `${T('Trigger')} → ${target} (${T('drag to redirect; double-click to delete')})`
          : T('Drag to a step: the trigger jumps there when the event happens');
        pin.addEventListener('pointerdown', ev => {
          if (ev.button !== 0) return;
          ev.preventDefault();
          ev.stopPropagation();
          this.startConnect(null, null, 'goto', pin, ev, {
            eventKey: style.key,
            color: TRIGGER_COLOR,
            a: () => this.triggerPinPos(scope, index),
            apply: targetId => this.applyTriggerLink(scope, index, targetId)
          });
        });
        pin.addEventListener('click', ev => ev.stopPropagation());
        pin.addEventListener('dblclick', ev => {
          ev.stopPropagation();
          if (target) this.applyTriggerLink(scope, index, '');
        });
        block.querySelector('.bp-trigger-out').appendChild(pin);
        this.triggerPins.set(`${scope}#${index}`, { pin, block, scope, index, target: targetOk ? target : null });
      }
      return block;
    }

    buildVariableBlock(name, info = {}) {
      const T = text => window.EditorCore?.I18n?.t?.(text) || text;
      const block = document.createElement('div');
      block.className = 'bp-var';
      block.dataset.var = name;
      if (!info.declared) block.classList.add('is-undeclared');
      if (!info.writes) block.classList.add(info.reads ? 'is-unset' : 'is-unused');
      const usage = `<span class="bp-var-use" title="${this.esc(window.EditorCore?.I18n?.t?.('Set in {0} place(s), read in {1}', [info.writes || 0, info.reads || 0]) || `Set in ${info.writes || 0} place(s), read in ${info.reads || 0}`)}"><i class="fa-solid fa-pen"></i>${info.writes || 0}<i class="fa-regular fa-eye"></i>${info.reads || 0}</span>`;
      block.innerHTML = `
        <div class="bp-var-head">
          <span class="sx-var">\${${this.esc(name)}}</span>
          ${usage}
          <span class="bp-var-actions">
            <button type="button" data-var-action="edit" title="${this.esc(T(info.declared ? 'Edit the description' : 'Add a description'))}"><i class="fa-solid fa-${info.declared ? 'pencil' : 'plus'}"></i></button>
            ${info.declared ? `<button type="button" data-var-action="delete" title="${this.esc(T('Delete the description (the uses stay)'))}"><i class="fa-regular fa-trash-can"></i></button>` : ''}
          </span>
        </div>
        <div class="bp-var-desc">${info.description ? this.esc(info.description) : `<span class="bp-muted">${this.esc(T(info.declared ? 'No description' : 'Used but not described'))}</span>`}</div>`;
      block.addEventListener('mouseenter', () => this.highlightVariable(name));
      block.addEventListener('mouseleave', () => this.highlightVariable(null));
      block.querySelectorAll('[data-var-action]').forEach(button => {
        button.addEventListener('pointerdown', ev => ev.stopPropagation());
        button.addEventListener('click', ev => {
          ev.stopPropagation();
          if (button.dataset.varAction === 'delete') this.editor.deleteVariableDef?.(name);
          else this.editVariable(name, info);
        });
      });
      block.addEventListener('dblclick', ev => {
        if (ev.target.closest('button')) return;
        ev.stopPropagation();
        this.editVariable(name, info);
      });
      return block;
    }

    editVariable(name, info) {
      if (!info?.declared) this.editor.addVariableDef?.(name);
      this.editor.openVariablePanel?.(name);
    }

    // Lights up the steps, components and triggers that use a variable.
    highlightVariable(name, { flash = false } = {}) {
      const attr = value => String(value).replace(/["\\]/g, '\\$&');
      this.world.querySelectorAll('.is-var-related').forEach(el => el.classList.remove('is-var-related'));
      this.world.classList.toggle('is-var-focus', !!name);
      if (!name || typeof this.editor.variableUsages !== 'function') return;
      this.world.querySelector(`.bp-var[data-var="${attr(name)}"]`)?.classList.add('is-var-related');
      for (const use of this.editor.variableUsages(name)) {
        if (use.stepId) {
          const node = this.nodeEls.get(use.stepId);
          node?.classList.add('is-var-related');
          if (use.componentId) node?.querySelector(`.bp-comp[data-component-id="${attr(use.componentId)}"]`)?.classList.add('is-var-related');
        } else {
          this.world.querySelector(`.bp-trigger[data-scope="${attr(use.scope)}"][data-index="${use.trigger}"]`)?.classList.add('is-var-related');
        }
      }
      if (flash) setTimeout(() => this.highlightVariable(null), 1800);
    }

    triggerPinPos(scope, index) {
      const entry = this.triggerPins?.get(`${scope}#${index}`);
      const frame = this.frameEls?.get('triggers');
      if (!entry || !frame) return null;
      const p = this.framePos('triggers');
      let x = (entry.pin.offsetWidth || 12) / 2;
      let y = (entry.pin.offsetHeight || 12) / 2;
      for (let el = entry.pin; el && el !== frame; el = el.offsetParent) {
        x += el.offsetLeft || 0;
        y += el.offsetTop || 0;
      }
      return { x: p.x + x, y: p.y + y };
    }

    // The block where a new trigger or a step created for a link belongs.
    homeGroupFor(eventKey, stepId = null) {
      if (!eventKey) return null;
      const own = stepId ? this.stepGroup.get(stepId) : null;
      if (own) return own;
      return (this.viewState?.groups || []).find(group => this.eventStyle(group.event_key).key === eventKey)?.id || null;
    }

    addTriggerStep(scope = '') {
      if (typeof this.editor.addTrigger !== 'function') return;
      this.editor.addTrigger(scope, { goto: '' });
      this.editor.renderAll?.();
      requestAnimationFrame(() => this.frameEls?.get('triggers')?.querySelector('.bp-trigger:last-child')?.classList.add('is-new'));
    }

    setTriggerEvent(scope, index, value) {
      const trigger = this.editor.getRunTriggers?.(scope)?.[index];
      if (!trigger || trigger.event === value) return;
      trigger.event = value;
      if (trigger.filter) {
        const { triggerEventIdFields, triggerIdFilterFields } = window.EditorCore.schemas;
        for (const key of triggerIdFilterFields) {
          if (triggerEventIdFields[value] !== key) delete trigger.filter[key];
        }
        if (!Object.keys(trigger.filter).length) delete trigger.filter;
      }
      this.editor.dirty?.markDirty?.();
      this.editor.renderAll?.();
    }

    async deleteTrigger(scope, index) {
      const page = window.EditorCore?.Page;
      if (page?.confirm && !await page.confirm(window.EditorCore?.I18n?.t?.('Delete this trigger?') || 'Delete this trigger?')) return;
      if (this.editor.removeTrigger?.(scope, index)) this.editor.renderAll?.();
    }

    applyTriggerLink(scope, index, targetId) {
      const trigger = this.editor.getRunTriggers?.(scope)?.[index];
      if (!trigger) { this.render(); return false; }
      if (targetId && this.eventKeyOfStep(targetId) !== this.eventStyle(scope).key) {
        this.explainCrossEvent(this.eventStyle(scope).key, this.eventKeyOfStep(targetId));
        this.flashBlocked(targetId);
        this.drawWires();
        return false;
      }
      trigger.goto = targetId;
      delete trigger.do;
      if (!targetId) delete this.bp.reroutes[this.wireKey({ trigger: { scope, index } })];
      this.invalidateEdgeCache();
      this.editor.dirty?.markDirty?.();
      this.editor.renderAll?.();
      if (targetId) this.flashNode(targetId);
      return true;
    }

    getTriggerEdges() {
      if (!this.hasSideFrames()) return [];
      const ids = new Set((this.editor.scenarioData.steps || []).map(step => step.id));
      return this.collectTriggerItems()
        .filter(({ trigger, scope }) => trigger.goto && ids.has(trigger.goto) && this.eventKeyOfStep(trigger.goto) === this.eventStyle(scope).key)
        .map(({ trigger, scope, index }) => ({ to: trigger.goto, scope, index }));
    }

    positionPins() {
      // place out-pins vertically along the right edge of each row
      const byRow = new Map();
      this.pinOut.forEach(({ pin, row }) => {
        if (!byRow.has(row)) byRow.set(row, []);
        byRow.get(row).push(pin);
      });
      byRow.forEach((pins, row) => {
        const h = row.offsetHeight || 36;
        const n = pins.length;
        pins.forEach((pin, i) => {
          const cy = (h * (i + 1)) / (n + 1);
          const ph = pin.offsetHeight || 12;
          pin.style.top = `${cy - ph / 2}px`;
        });
      });
    }

    // ---- event scopes -----------------------------------------
    // Each scenario event (on_end, on_recieve_objectives, …) is started by the
    // server as its OWN scenario. A step of one event can therefore never jump
    // into a step of another one — such a wire describes a transition that
    // cannot happen, so wires are never drawn across an event boundary.
    // `''` = the base block (ungrouped steps + groups without an event).
    eventKeyOfStep(stepId) {
      if (!this._scopeCache) this._scopeCache = new Map();
      if (this._scopeCache.has(stepId)) return this._scopeCache.get(stepId);
      let key = '';
      if (this.editor.getStepEventKey) {
        key = this.editor.getStepEventKey(stepId) || '';
      } else {
        const gid = this.stepGroup.get(stepId);
        const group = (this.viewState?.groups || []).find(g => g.id === gid);
        key = this.editor.isKnownScenarioEvent?.(group?.event_key) ? group.event_key : '';
      }
      this._scopeCache.set(stepId, key);
      return key;
    }

    eventStyle(eventKey) {
      const style = this.editor.getEventStyle?.(eventKey);
      if (style) return style;
      const isEvent = this.editor.isKnownScenarioEvent?.(eventKey);
      return {
        key: isEvent ? eventKey : '',
        isEvent: !!isEvent,
        color: '#64748b',
        icon: 'fa-solid fa-layer-group',
        label: isEvent ? (this.editor.getGroupEventLabel?.(eventKey) || eventKey) : 'No event'
      };
    }

    stepsShareEvent(a, b) {
      return this.eventKeyOfStep(a) === this.eventKeyOfStep(b);
    }

    // Event block of a group ('' = base block).
    groupEventKey(groupId) {
      const group = (this.viewState?.groups || []).find(g => g.id === groupId);
      return group ? this.eventStyle(group.event_key).key : '';
    }

    // ---- link/topology helpers --------------------------------
    incomingSteps() {
      const incoming = new Set();
      for (const edge of this.getEdges()) {
        if (!edge.crossEvent) incoming.add(edge.to);
      }
      for (const edge of this.getImplicitEdges()) incoming.add(edge.to);
      // a step a trigger jumps to is entered, not a forgotten root
      for (const edge of this.getTriggerEdges?.() || []) incoming.add(edge.to);
      return incoming;
    }

    hasIncoming(stepId) {
      return this.incomingSteps().has(stepId);
    }

    stepHasExplicitOut(step) {
      const key = this.eventKeyOfStep(step.id);
      const exits = (step.components || []).filter(Boolean).map(c => {
        if (c.type === 'scenario_complete' || c.type === 'dungeon_complete') return true;
        const fields = new Set(this.editor.getComponentLinks(c)
          .filter(l => l.targetId === '::end' || this.eventKeyOfStep(l.targetId) === key)
          .map(l => l.field));
        if (fields.has('next_step_id')) return true;
        if (c.route_variable && ['less_step_id', 'equal_step_id', 'greater_step_id'].every(f => fields.has(f))) return true;
        if (c.type === 'branch_random') return fields.has('true_step_id') && fields.has('false_step_id');
        if (!fields.has('pass_step_id')) return false;
        if (c.type === 'check') return fields.has('fail_step_id');
        const info = this.editor.componentTypes[c.type] || this.editor.allComponentTypes[c.type];
        return fields.has('fail_step_id') || info?.timedObjective || (!c.check_once && !c.timeout);
      });
      return step.completion_logic === 'any_of' ? exits.length > 0 && exits.every(Boolean) : exits.some(Boolean);
    }

    // Edge topology is recomputed on every render, but drawWires also runs on
    // each connect-drag mousemove — caching per data version keeps those
    // redraws O(wires) instead of O(steps x components) per frame.
    invalidateEdgeCache() {
      this._edgesCache = null;
      this._implicitEdgesCache = null;
    }

    // `crossEvent` edges exist in the data but are never drawn: the two steps
    // belong to different scenario blocks, which the server runs separately.
    getEdges() {
      if (this._edgesCache) return this._edgesCache;
      const edges = [];
      (this.editor.scenarioData.steps || []).forEach(step => {
        const fromKey = this.eventKeyOfStep(step.id);
        const timeoutTarget = step.timeout_step_id;
        if (step.timeout && timeoutTarget && timeoutTarget !== '::end') {
          edges.push({
            from: step.id, to: timeoutTarget, field: 'timeout_step_id',
            crossEvent: this.eventKeyOfStep(timeoutTarget) !== fromKey
          });
        }
        if (step.call_step_id && step.call_step_id !== '::end') {
          edges.push({ from: step.id, to: step.call_step_id, field: 'call_step_id',
            crossEvent: this.eventKeyOfStep(step.call_step_id) !== fromKey });
        }
        (step.components || []).filter(Boolean).forEach(comp => {
          (this.editor.getGraphComponentLinks?.(comp) || this.editor.getComponentLinks(comp) || []).forEach(link => {
            if (link.targetId === '::end') return;
            edges.push({
              from: step.id, to: link.targetId, comp, field: link.field,
              crossEvent: this.eventKeyOfStep(link.targetId) !== fromKey
            });
          });
        });
      });
      this._edgesCache = edges;
      return edges;
    }

    // Dashed lines = what the server does by default (ScenarioBase::AdvanceStep):
    // when no finished component names a step, the next step of the same
    // block's order runs. Drawn from the exact outcome that falls through
    // (an empty ✗ of a check, a missing branch), from the timer dot when the
    // timer has no target, otherwise once from the step.
    getImplicitEdges() {
      if (this._implicitEdgesCache) return this._implicitEdgesCache;
      const order = this.flatOrder || [];
      const edges = [];
      // The server walks each event's exported order, even when another wire also targets the next step.
      const previous = new Map();
      for (const to of order) {
        const eventKey = this.eventKeyOfStep(to);
        const from = previous.get(eventKey);
        previous.set(eventKey, to);
        if (!from) continue;
        const step = this.editor.findStep?.(from);
        if (!step) continue;
        for (const source of this.fallthroughSources(step)) edges.push({ from, to, eventKey, ...source });
        if (step.timeout && !step.timeout_step_id) edges.push({ from, to, eventKey, compId: '', field: 'timeout_step_id', kind: 'timeout' });
      }
      this._implicitEdgesCache = edges;
      return edges;
    }

    // Where the default transition starts: [] when every way out is linked,
    // [{}] for the step as a whole, or up to three empty outcome pins.
    fallthroughSources(step) {
      if (this.stepHasExplicitOut(step)) return [];
      const comps = (step.components || []).filter(Boolean);
      const key = this.eventKeyOfStep(step.id);
      const pins = [];
      let whole = !comps.length;
      for (const c of comps) {
        if (c.type === 'scenario_complete' || c.type === 'dungeon_complete') continue;
        const fields = this.editor.getComponentLinkFields?.(c)
          || ['next_step_id', ...Object.keys(c).filter(k => k !== 'next_step_id' && k.endsWith('_step_id'))];
        const linked = new Set((this.editor.getComponentLinks(c, fields) || [])
          .filter(l => l.targetId === '::end' || this.eventKeyOfStep(l.targetId) === key)
          .map(l => l.field));
        const branches = fields.filter(f => f !== 'next_step_id');
        // no branch chosen: the component simply finishes, the step moves on
        if (!branches.some(f => linked.has(f))) { whole = true; continue; }
        const info = this.editor.componentTypes?.[c.type] || this.editor.allComponentTypes?.[c.type];
        for (const field of branches) {
          if (linked.has(field)) continue;
          // an objective without its own fail path keeps waiting instead
          if (field === 'fail_step_id' && c.type !== 'check' && !c.check_once && (!c.timeout || info?.timedObjective)) continue;
          pins.push({ compId: c.component_id, field });
        }
      }
      if (whole || !pins.length || pins.length > 3) return [{}];
      return pins;
    }

    // ---- auto layout (clustered by group) ---------------------
    computeDepths(steps) {
      const depth = new Map();
      // Cross-event links are dead data — they must not stretch the layout.
      // Incoming adjacency once: the depth walk then costs O(steps + edges)
      // instead of scanning every edge for every node.
      const incoming = new Map();
      this.getEdges().forEach(({ from, to, crossEvent }) => {
        if (crossEvent || from === to) return;
        const list = incoming.get(to);
        if (list) list.push(from);
        else incoming.set(to, [from]);
      });
      const calc = (id, guard) => {
        if (depth.has(id)) return depth.get(id);
        if (guard.has(id)) return 0;
        guard.add(id);
        let d = 0;
        (incoming.get(id) || []).forEach((from) => {
          d = Math.max(d, calc(from, guard) + 1);
        });
        guard.delete(id);
        depth.set(id, d);
        return d;
      };
      steps.forEach(s => calc(s.id, new Set()));
      return depth;
    }

    layoutCluster(ids, depth, originX, originY, positions) {
      // place ids into columns by (local) depth, top-to-bottom
      if (ids.length === 0) return { w: 0, h: 0 };
      const minDepth = Math.min(...ids.map(id => depth.get(id) || 0));
      const cols = new Map();
      ids.forEach(id => {
        const c = (depth.get(id) || 0) - minDepth;
        if (!cols.has(c)) cols.set(c, []);
        cols.get(c).push(id);
      });
      let maxH = 0;
      let maxX = originX;
      Array.from(cols.keys()).sort((a, b) => a - b).forEach(c => {
        let y = originY;
        const x = originX + c * (NODE_W + COL_GAP);
        cols.get(c).forEach(id => {
          const node = this.nodeEls.get(id);
          const h = node ? node.offsetHeight : 120;
          positions[id] = { x, y };
          y += h + ROW_GAP;
        });
        maxH = Math.max(maxH, y - originY);
        maxX = Math.max(maxX, x + NODE_W);
      });
      return { w: maxX - originX, h: maxH };
    }

    computeLayout(steps) {
      const positions = {};
      const depth = this.computeDepths(steps);
      const groups = this.viewState.groups || [];
      const ungrouped = this.viewState.ungroupedSteps || [];

      let y = 60 + GROUP_HEADER + GROUP_PAD;
      const baseX = 60 + GROUP_PAD;

      groups.forEach(group => {
        const ids = (group.steps || []).filter(id => this.nodeEls.has(id));
        if (ids.length === 0) {
          // reserve a small band + rect for an empty group
          this.bp.groupRects[group.id] = { x: 40, y: y - GROUP_HEADER - GROUP_PAD, w: 280, h: 160 };
          y += 160 + GROUP_GAP;
          return;
        }
        const { h } = this.layoutCluster(ids, depth, baseX, y, positions);
        y += h + GROUP_PAD + GROUP_HEADER + GROUP_GAP;
      });

      if (ungrouped.length) {
        const { h } = this.layoutCluster(ungrouped, depth, 60, y, positions);
        y += h + GROUP_GAP;
      }

      return positions;
    }

    ensurePositions(steps) {
      const positions = this.bp.positions;
      const missing = steps.filter(s => !positions[s.id]
        || !Number.isFinite(positions[s.id].x)
        || !Number.isFinite(positions[s.id].y));
      if (missing.length === 0) return;

      // Fresh graph (most nodes missing): full clustered layout.
      if (missing.length > steps.length / 2) {
        const computed = this.computeLayout(steps);
        Object.entries(computed).forEach(([id, p]) => { positions[id] = p; });
      }

      // Place any node still missing near its group (or stacked).
      let fallbackY = 60;
      steps.forEach(s => {
        if (positions[s.id] && Number.isFinite(positions[s.id].x)) return;
        const gid = this.stepGroup.get(s.id);
        if (gid) {
          const r = this.groupRect(gid);
          // drop it just inside the group, below existing members
          positions[s.id] = { x: r.x + GROUP_PAD, y: r.y + r.h };
        } else {
          positions[s.id] = { x: 60, y: fallbackY };
          const node = this.nodeEls.get(s.id);
          fallbackY += (node ? node.offsetHeight : 120) + ROW_GAP;
        }
      });
    }

    autoLayoutAll() {
      this.bp.positions = {};
      this.bp.groupRects = {};
      this.editor.dirty.markDirty?.();
      this.render();
      // After auto-layout, snapshot each frame so its size persists.
      this.groupEls.forEach((_, gid) => this.syncGroupRect(gid));
      this.fitToView();
    }

    // ---- wires ------------------------------------------------
    clearWires() {
      while (this.wires.firstChild) this.wires.removeChild(this.wires.firstChild);
    }

    pinOutPos(stepId, componentId, field) {
      const entry = this.pinOut.get(`${stepId}:${componentId}:${field}`);
      const node = this.nodeEls.get(stepId);
      const pos = this.bp.positions[stepId];
      if (!entry || !node || !pos) return null;
      const row = entry.row;
      const pin = entry.pin;
      const x = pos.x + node.offsetWidth + 2;
      const y = pos.y + row.offsetTop + pin.offsetTop + (pin.offsetHeight || 12) / 2;
      return { x, y };
    }

    drawWires() {
      if (!this.wires) return;
      const allIds = new Set((this.editor.scenarioData.steps || []).map(s => s.id));

      // Pass 1: read layout geometry once per node (eliminates interleaved read/write thrashing).
      const metricsCache = new Map();
      const getMetrics = (stepId) => {
        if (metricsCache.has(stepId)) return metricsCache.get(stepId);
        const node = this.nodeEls.get(stepId);
        const pos = this.bp.positions[stepId];
        if (!node || !pos) {
          metricsCache.set(stepId, null);
          return null;
        }
        const header = node.querySelector('.bp-node-header');
        const m = {
          x: pos.x,
          y: pos.y,
          w: node.offsetWidth,
          h: node.offsetHeight,
          hy: header ? header.offsetHeight / 2 : 16,
        };
        metricsCache.set(stepId, m);
        return m;
      };
      const readInPin = (stepId) => {
        const m = getMetrics(stepId);
        return m ? { x: m.x - 2, y: m.y + m.hy } : null;
      };
      const readOutCenter = (stepId) => {
        const m = getMetrics(stepId);
        return m ? { x: m.x + m.w + 2, y: m.y + m.h / 2 } : null;
      };
      const readPinOut = (stepId, componentId, field) => {
        const entry = this.pinOut.get(`${stepId}:${componentId}:${field}`);
        const m = getMetrics(stepId);
        if (!entry || !m) return null;
        const { row, pin } = entry;
        return {
          x: m.x + m.w + 2,
          y: m.y + row.offsetTop + pin.offsetTop + (pin.offsetHeight || 12) / 2,
        };
      };

      const implicitSpecs = [];
      this.getImplicitEdges().forEach(({ from, to, eventKey, compId, field, kind }) => {
        if (!allIds.has(to)) return;
        const a = field ? readPinOut(from, compId ?? '', field) : readOutCenter(from);
        const b = readInPin(to);
        if (!a || !b) return;
        implicitSpecs.push({ d: this.bezier(a, b), style: this.eventStyle(eventKey), kind, field });
      });

      const triggerSpecs = [];
      this.triggerPins?.forEach(({ scope, index, target }) => {
        if (!target || !allIds.has(target)) return;
        const a = this.triggerPinPos(scope, index);
        const b = readInPin(target);
        if (!a || !b) return;
        const key = this.wireKey({ trigger: { scope, index } });
        const knots = this.knotsOf(key);
        triggerSpecs.push({ d: this.routedPath(a, knots, b), scope, index, to: target, key, knots, a, b });
      });

      const explicitSpecs = [];
      this.getEdges().forEach(({ from, to, comp, field, crossEvent }) => {
        if (crossEvent) return;
        if (!allIds.has(to)) return;
        const a = readPinOut(from, comp?.component_id ?? '', field);
        const b = readInPin(to);
        if (!a || !b) return;
        const compId = comp ? comp.component_id : '';
        const key = this.wireKey({ from, compId, field });
        const knots = this.knotsOf(key);
        explicitSpecs.push({
          from,
          to,
          compId,
          field,
          color: WIRE_COLORS[field] || WIRE_COLORS._data,
          d: this.routedPath(a, knots, b),
          key, knots, a, b,
        });
      });

      // Pass 2: build all SVG paths inside a single DocumentFragment and swap atomically.
      const frag = document.createDocumentFragment();
      for (const spec of implicitSpecs) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', spec.d);
        path.setAttribute('class', `bp-wire bp-wire-implicit${spec.kind === 'timeout' ? ' is-timeout' : spec.field ? ' is-outcome' : ''}`);
        if (spec.kind === 'timeout') path.style.stroke = WIRE_COLORS.timeout_step_id;
        else if (spec.field) path.style.stroke = WIRE_COLORS[spec.field] || WIRE_COLORS._data;
        else if (spec.style.isEvent) {
          path.style.stroke = spec.style.color;
          path.style.opacity = '.55';
        }
        frag.appendChild(path);
      }

      for (const spec of triggerSpecs) {
        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', spec.d);
        path.setAttribute('class', 'bp-wire bp-wire-trigger');
        path.style.stroke = TRIGGER_COLOR;
        path.style.color = TRIGGER_COLOR;
        const hit = document.createElementNS(SVG_NS, 'path');
        hit.setAttribute('d', spec.d);
        hit.setAttribute('class', 'bp-wire-hit');
        const meta = { path, to: spec.to, trigger: { scope: spec.scope, index: spec.index }, key: spec.key, a: spec.a, b: spec.b };
        this._wireMeta.set(hit, meta);
        frag.appendChild(path);
        frag.appendChild(hit);
        this.appendKnots(frag, meta, spec.knots, TRIGGER_COLOR);
      }

      for (const spec of explicitSpecs) {
        const hit = document.createElementNS(SVG_NS, 'path');
        hit.setAttribute('d', spec.d);
        hit.setAttribute('class', 'bp-wire-hit');

        const path = document.createElementNS(SVG_NS, 'path');
        path.setAttribute('d', spec.d);
        path.setAttribute('class', 'bp-wire');
        path.style.stroke = spec.color;
        path.style.color = spec.color;

        frag.appendChild(path);
        if (!spec.compId) path.classList.add('bp-wire-timeout');
        const meta = { path, from: spec.from, to: spec.to, compId: spec.compId, field: spec.field, key: spec.key, a: spec.a, b: spec.b };
        this._wireMeta.set(hit, meta);
        frag.appendChild(hit);
        this.appendKnots(frag, meta, spec.knots, spec.color);
      }
      this.pruneKnots();

      if (typeof this.wires.replaceChildren === 'function') {
        this.wires.replaceChildren(frag);
      } else {
        this.clearWires();
        this.wires.appendChild(frag);
      }
    }

    appendKnots(frag, meta, knots, color) {
      if (!knots?.length) return;
      const T = text => window.EditorCore?.I18n?.t?.(text) || text;
      // the pin says what the branch means (route value, outcome, timer) — the knot repeats it
      const pinTitle = (meta.trigger ? this.triggerPins?.get?.(`${meta.trigger.scope}#${meta.trigger.index}`)?.pin?.title
        : this.pinOut.get(meta.key)?.pin?.title) || '';
      const label = pinTitle.replace(/\s*\(.*$/, '') || `${meta.trigger ? 'Trigger' : meta.field} → ${meta.to}`;
      knots.forEach((knot, index) => {
        const dot = document.createElementNS(SVG_NS, 'circle');
        dot.setAttribute('cx', knot.x);
        dot.setAttribute('cy', knot.y);
        dot.setAttribute('r', 6);
        dot.setAttribute('class', 'bp-knot');
        dot.style.stroke = color;
        dot.style.color = color;
        const title = document.createElementNS(SVG_NS, 'title');
        title.textContent = `${label} · ${T('drag to move (Shift: no snapping); double-click or Alt+click to remove')}`;
        dot.appendChild(title);
        this._wireMeta.set(dot, { ...meta, knot: { index } });
        frag.appendChild(dot);
      });
    }

    bezier(a, b) {
      const dx = Math.max(60, Math.abs(b.x - a.x) * 0.5);
      return `M ${a.x} ${a.y} C ${a.x + dx} ${a.y}, ${b.x - dx} ${b.y}, ${b.x} ${b.y}`;
    }

    scheduleWireRedraw() {
      if (this._raf) return;
      this._raf = requestAnimationFrame(() => {
        this._raf = null;
        this.drawWires();
      });
    }

    // ---- connection drag (create / redirect links) ------------
    // `source` (optional) wires something that is not a component pin — a
    // trigger: { eventKey, color, a(): {x, y}, apply(targetId) }.
    startConnect(stepId, componentId, field, pin, e, source = null) {
      this.cancelConnect();
      const a = source ? source.a() : this.pinOutPos(stepId, componentId, field);
      if (!a) return;
      pin.classList.add('is-connecting');

      const tmp = document.createElementNS(SVG_NS, 'path');
      tmp.setAttribute('class', 'bp-wire bp-wire-temp');
      const color = source?.color || WIRE_COLORS[field] || WIRE_COLORS._data;
      tmp.style.stroke = color;
      this.wires.appendChild(tmp);

      this._connect = { stepId, componentId, field, pin, a, tmp };
      const link = targetId => source ? source.apply(targetId) : this.applyLink(stepId, componentId, field, targetId);

      // Only steps of the SAME event can receive this wire. Dim the rest while
      // the wire is being dragged: it is the clearest possible explanation of
      // why a connection cannot be made.
      const fromKey = source ? source.eventKey : this.eventKeyOfStep(stepId);
      this.world.classList.add('is-linking');
      this.nodeEls.forEach((n, id) => {
        n.classList.toggle('is-event-mismatch', this.eventKeyOfStep(id) !== fromKey);
      });

      const canvasRect = this.canvas.getBoundingClientRect();
      const toWorld = ev => ({
        x: (ev.clientX - canvasRect.left - this.view.x) / this.view.scale,
        y: (ev.clientY - canvasRect.top - this.view.y) / this.view.scale
      });
      let lastTargetNode = null;
      let lastTargetClass = '';
      let lastBlockedGroupFrame = null;

      this.startPointerDrag(e, {
        move: ev => {
          const b = toWorld(ev);
          tmp.setAttribute('d', this.bezier(a, b));
          // hover highlight target node (only a step of the same event can take it)
          const node = this.nodeAtClient(ev.clientX, ev.clientY);
          const targetId = node?.dataset.stepId;
          const nextNode = (node && targetId && targetId !== stepId) ? node : null;
          const nextClass = nextNode ? (this.eventKeyOfStep(targetId) === fromKey ? 'is-drop-target' : 'is-drop-blocked') : '';
          if (lastTargetNode && (lastTargetNode !== nextNode || lastTargetClass !== nextClass)) {
            lastTargetNode.classList.remove('is-drop-target', 'is-drop-blocked');
          }
          if (nextNode && (lastTargetNode !== nextNode || lastTargetClass !== nextClass)) {
            nextNode.classList.add(nextClass);
          }
          lastTargetNode = nextNode;
          lastTargetClass = nextClass;

          // An empty spot inside a group of ANOTHER event cannot take the wire
          // either (dropping there would create a step in the wrong block).
          const hoverGroup = this.groupAtPoint(b.x, b.y);
          const groupBlocked = !!hoverGroup && this.groupEventKey(hoverGroup) !== fromKey;
          const nextBlockedFrame = groupBlocked ? (this.groupEls.get(hoverGroup) || null) : null;
          if (lastBlockedGroupFrame && lastBlockedGroupFrame !== nextBlockedFrame) {
            lastBlockedGroupFrame.classList.remove('is-drop-blocked');
          }
          if (nextBlockedFrame && nextBlockedFrame !== lastBlockedGroupFrame) {
            nextBlockedFrame.classList.add('is-drop-blocked');
          }
          lastBlockedGroupFrame = nextBlockedFrame;

          // Let the temp wire show the answer before the user releases.
          const blocked = groupBlocked || (nextClass === 'is-drop-blocked');
          tmp.style.stroke = blocked ? 'var(--bp-wire-false)' : color;
        },
        end: (ev, cancelled) => {
          pin.classList.remove('is-connecting');
          this.world.classList.remove('is-linking');
          this.world.querySelectorAll('.bp-node.is-drop-target, .bp-node.is-drop-blocked, .bp-node.is-event-mismatch')
            .forEach(n => n.classList.remove('is-drop-target', 'is-drop-blocked', 'is-event-mismatch'));
          this.groupEls.forEach(frame => frame.classList.remove('is-drop-blocked'));
          tmp.remove();
          this._connect = null;
          if (cancelled || !ev) { this.drawWires(); return; }

          const node = this.nodeAtClient(ev.clientX, ev.clientY);
          if (node) {
            const targetId = node.dataset.stepId;
            if (targetId && targetId !== stepId) {
              link(targetId);
            } else {
              this.drawWires();
            }
          } else {
            // dropped on empty canvas -> create a linked step there.
            // If the drop landed inside a group band, add it to that group;
            // otherwise keep it ungrouped (don't fall into the default group).
            const b = toWorld(ev);
            const dropGroup = this.groupAtPoint(b.x, b.y);
            // Never create a step in another event just to link it: the link would
            // be dead. Explain instead.
            if (dropGroup && this.groupEventKey(dropGroup) !== fromKey) {
              this.explainCrossEvent(fromKey, this.groupEventKey(dropGroup));
              this.drawWires();
              return;
            }
            // A release on empty space asks what to do instead of creating a
            // step at once: a slipped drag no longer leaves a stray step behind,
            // and a far-away step can be linked without scrolling to it.
            const create = () => {
              // a step of an event block is created inside that block
              const group = dropGroup || this.homeGroupFor(fromKey, stepId);
              const newId = this.editor.addNewStepAt?.(b.x - NODE_W / 2, b.y, {
                group
              });
              if (newId) link(newId);
              else this.drawWires();
            };
            this.drawWires();
            this.openLinkMenu(ev.clientX, ev.clientY, { fromKey, stepId, create, link, color });
          }
        }
      });
      // On touch the temp wire follows the finger; the canvas must not pan.
      this.canvas.classList.remove('is-panning');
    }

    cancelConnect() {
      if (!this._connect) return;
      this._connect.pin?.classList.remove('is-connecting');
      this._connect.tmp?.remove();
      this._connect = null;
      this.world.classList.remove('is-linking');
      this.world.querySelectorAll('.bp-node.is-event-mismatch, .bp-node.is-drop-blocked')
        .forEach(n => n.classList.remove('is-event-mismatch', 'is-drop-blocked'));
      this.groupEls.forEach(frame => frame.classList.remove('is-drop-blocked'));
    }

    // ---- component drag (reorder within a step / move between steps) -------
    startCompDrag(fromStepId, componentId, row, e) {
      // Floating ghost that follows the cursor.
      const ghost = document.createElement('div');
      ghost.className = 'bp-comp-ghost';
      ghost.textContent = row.querySelector('.bp-comp-name')?.textContent || 'Component';
      document.body.appendChild(ghost);
      const moveGhost = (cx, cy) => { ghost.style.left = `${cx + 12}px`; ghost.style.top = `${cy + 12}px`; };
      moveGhost(e.clientX, e.clientY);
      row.classList.add('is-dragging-out');
      let moved = false;

      const clearMarks = () => {
        this.world.querySelectorAll('.bp-node.is-drop-target')
          .forEach(n => n.classList.remove('is-drop-target'));
        this.world.querySelectorAll('.bp-comp.is-drop-before, .bp-comp.is-drop-after')
          .forEach(r => r.classList.remove('is-drop-before', 'is-drop-after'));
      };

      // Find the component row under the cursor + whether to drop before/after it.
      const rowAtClient = (cx, cy) => {
        const el = document.elementFromPoint(cx, cy);
        const r = el ? el.closest('.bp-comp') : null;
        if (!r) return null;
        const rect = r.getBoundingClientRect();
        const after = (cy - rect.top) > rect.height / 2;
        return { row: r, after };
      };

      this.startPointerDrag(e, {
        move: ev => {
          if (Math.abs(ev.clientX - e.clientX) > 2 || Math.abs(ev.clientY - e.clientY) > 2) moved = true;
          moveGhost(ev.clientX, ev.clientY);
          clearMarks();
          const node = this.nodeAtClient(ev.clientX, ev.clientY);
          if (node) node.classList.add('is-drop-target');
          const hit = rowAtClient(ev.clientX, ev.clientY);
          if (hit && hit.row !== row) {
            hit.row.classList.add(hit.after ? 'is-drop-after' : 'is-drop-before');
          }
        },
        end: (ev, cancelled) => {
          ghost.remove();
          row.classList.remove('is-dragging-out');
          clearMarks();
          if (cancelled || !ev) return;

          if (!moved) { this.editor.openEditModal?.(fromStepId, componentId); return; }

          const node = this.nodeAtClient(ev.clientX, ev.clientY);
          if (!node) return;
          const toStepId = node.dataset.stepId;
          if (!toStepId) return;

          const hit = rowAtClient(ev.clientX, ev.clientY);
          let beforeId = null;
          if (hit && hit.row !== row) {
            const targetId = hit.row.dataset.componentId;
            beforeId = hit.after ? this.nextComponentId(toStepId, targetId) : targetId;
          }

          const ok = this.editor.moveComponent?.(fromStepId, componentId, toStepId, beforeId);
          if (ok) {
            this.editor.renderAll();
            this.flashNode(toStepId);
          }
        }
      });
    }

    // id of the component that follows targetId in its step (or null = append).
    nextComponentId(stepId, targetId) {
      const step = this.editor.findStep?.(stepId);
      if (!step) return null;
      const comps = (step.components || []).filter(Boolean);
      const i = comps.findIndex(c => c.component_id === targetId);
      if (i < 0 || i + 1 >= comps.length) return null;
      return comps[i + 1].component_id;
    }

    nodeAtClient(clientX, clientY) {
      const el = document.elementFromPoint(clientX, clientY);
      return el ? el.closest('.bp-node') : null;
    }

    applyLink(stepId, componentId, field, targetId) {
      // Different events are different scenarios on the server: such a link
      // would never fire. Refuse it and say why instead of writing dead data.
      if (!this.stepsShareEvent(stepId, targetId)) {
        this.explainCrossEventLink(stepId, targetId);
        this.drawWires();
        return false;
      }
      // the step timer has no component: the target lives on the step
      const comp = ['timeout_step_id', 'call_step_id'].includes(field) && !componentId
        ? this.editor.findStep?.(stepId)
        : this.editor.findComponent?.(stepId, componentId);
      if (!comp) { this.render(); return false; }
      if (componentId && this.editor.setGraphComponentLink) {
        if (!this.editor.setGraphComponentLink(comp, field, targetId)) return false;
      } else comp[field] = targetId;
      this.invalidateEdgeCache();
      this.editor.dirty.markDirty?.();
      this.editor.renderAll();   // keeps list + graph in sync
      this.flashNode(targetId);
      return true;
    }

    // One shared explanation for every place that can attempt a cross-event
    // link (wire drag, link on drop, dropping into a foreign group).
    explainCrossEvent(fromKey, toKey) {
      const a = this.eventStyle(fromKey);
      const b = this.eventStyle(toKey);
      const message = `«${a.label}» and «${b.label}» are different events: each one runs as its own scenario, so steps cannot link between them.`;
      this.editor.showToast?.(message, 'warning');
    }

    explainCrossEventLink(fromStepId, toStepId) {
      this.explainCrossEvent(this.eventKeyOfStep(fromStepId), this.eventKeyOfStep(toStepId));
      this.flashBlocked?.(toStepId);
    }

    // Shake the refused target a little — the wire is already gone by then.
    flashBlocked(stepId) {
      const node = this.nodeEls.get(stepId);
      if (!node) return;
      node.classList.remove('is-blocked-flash');
      void node.offsetWidth;
      node.classList.add('is-blocked-flash');
      setTimeout(() => node.classList.remove('is-blocked-flash'), 700);
    }

    clearLink(stepId, componentId, field) {
      const comp = ['timeout_step_id', 'call_step_id'].includes(field) && !componentId
        ? this.editor.findStep?.(stepId)
        : this.editor.findComponent?.(stepId, componentId);
      if (!comp) return;
      if (componentId && this.editor.setGraphComponentLink) {
        const links = this.editor.getGraphComponentLinks(comp);
        if (!links.some(link => link.field === field)) return;
        if (!this.editor.setGraphComponentLink(comp, field, '')) return;
      } else {
        if (!comp[field]) return;
        delete comp[field];
      }
      delete this.bp.reroutes[this.wireKey({ from: stepId, compId: componentId, field })];
      this.invalidateEdgeCache();
      this.editor.dirty.markDirty?.();
      this.editor.renderAll();
    }

    // ---- transform / camera -----------------------------------
    applyTransform() {
      const { x, y, scale } = this.view;
      // Round the translation to whole pixels: fractional offsets on a
      // GPU-composited layer are what cause the intermittent text blur.
      this.world.style.transform = `translate(${Math.round(x)}px, ${Math.round(y)}px) scale(${scale})`;
      if (this.zoomLabel) this.zoomLabel.textContent = `${Math.round(scale * 100)}%`;
      // Keep wires and knots easy to hit when zoomed out: the hit stroke stays
      // at least ~14 screen pixels wide, whatever the zoom.
      this.world.style.setProperty?.('--bp-zoom-inv', String(Math.max(1, 1 / (scale || 1))));
      this.markAnimating();
      this.drawMinimap();
    }

    // Promote the layer only briefly around interactions, then drop the hint so
    // the browser re-rasterizes crisply at the current zoom.
    markAnimating() {
      this.world.classList.add('is-animating');
      clearTimeout(this._animTimer);
      this._animTimer = setTimeout(() => {
        this.world.classList.remove('is-animating');
      }, 220);
    }

    setScale(scale, centerX, centerY) {
      const old = this.view.scale;
      const next = Math.min(MAX_SCALE, Math.max(MIN_SCALE, scale));
      if (next === old) return;
      const rect = this.canvas.getBoundingClientRect();
      const cx = centerX != null ? centerX - rect.left : rect.width / 2;
      const cy = centerY != null ? centerY - rect.top : rect.height / 2;
      const wx = (cx - this.view.x) / old;
      const wy = (cy - this.view.y) / old;
      this.view.scale = next;
      this.view.x = cx - wx * next;
      this.view.y = cy - wy * next;
      this.applyTransform();
      this.saveView();
    }

    zoomIn() { this.setScale(this.view.scale * 1.2); }
    zoomOut() { this.setScale(this.view.scale / 1.2); }
    resetZoom() { this.view.scale = 1; this.applyTransform(); this.saveView(); }

    // World-space bounds of everything currently drawn (private helper so
    // "fit the graph" and "focus one event" share one implementation).
    graphBounds(filterStepId = null, { frames = true } = {}) {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const extend = (x, y, w, h) => {
        minX = Math.min(minX, x); minY = Math.min(minY, y);
        maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h);
      };
      this.nodeEls.forEach((node, id) => {
        if (filterStepId && !filterStepId(id)) return;
        const p = this.bp.positions[id];
        if (p) extend(p.x, p.y, node.offsetWidth, node.offsetHeight);
      });
      if (!filterStepId) {
        this.groupEls.forEach((frame, id) => {
          const r = this.groupRect(id);
          extend(r.x, r.y, r.w, r.h);
        });
        if (frames) {
          this.frameEls?.forEach((el, key) => {
            if (el.classList.contains('is-empty')) return;
            const p = this.framePos(key);
            extend(p.x, p.y, el.offsetWidth || FRAME_W, el.offsetHeight || 40);
          });
        }
      }
      return { minX, minY, maxX, maxY };
    }

    fitToView() {
      const { minX, minY, maxX, maxY } = this.graphBounds();
      if (!Number.isFinite(minX)) { this.resetZoom(); return; }
      this.fitBounds(minX, minY, maxX, maxY, this.topOverlayInset());
    }

    // Height of the floating event legend (it covers the top of the canvas).
    topOverlayInset() {
      const legend = document.getElementById('bp-event-legend');
      if (!legend || !legend.offsetHeight) return 0;
      return legend.offsetHeight + 14;
    }

    // Centre + zoom the camera on one rectangle of the world.
    fitBounds(minX, minY, maxX, maxY, topInset = 0) {
      const rect = this.canvas.getBoundingClientRect();
      // Keep the margin proportional: 80px is right on a desktop canvas but
      // eats most of a 390px phone screen.
      const pad = Math.max(16, Math.min(80, Math.min(rect.width, rect.height) * 0.08));
      // Overlays: the event legend at the top, the toolbar at the bottom.
      const inset = this.toolbarInset();
      const usableH = Math.max(120, rect.height - inset - topInset);
      const sx = (rect.width - pad * 2) / Math.max(1, maxX - minX);
      const sy = (usableH - pad * 2) / Math.max(1, maxY - minY);
      let scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, Math.min(sx, sy, 1)));
      // On a phone, "fit the whole graph" shrinks a 20-step scenario into an
      // unreadable speck. Prefer legibility: show the start of the graph at a
      // readable zoom and let the user pan from there.
      // "Compact" = phone portrait OR phone landscape: in both cases fitting
      // the whole graph would shrink it to unreadable specks.
      const compact = rect.width < 600 || rect.height < 520;
      if (compact) scale = Math.max(scale, 0.44);
      this.view.scale = scale;
      const fitsWidth = (maxX - minX) * scale <= rect.width - pad * 2;
      const fitsHeight = (maxY - minY) * scale <= usableH - pad * 2;
      this.view.x = fitsWidth
        ? pad - minX * scale + (rect.width - pad * 2 - (maxX - minX) * scale) / 2
        : pad - minX * scale;
      this.view.y = fitsHeight
        ? topInset + pad - minY * scale + (usableH - pad * 2 - (maxY - minY) * scale) / 2
        : topInset + pad - minY * scale;
      this.applyTransform();
      this.saveView();
    }

    // ---- event legend (colours + focus) ------------------------
    // One chip per event that is actually present in the graph. Clicking a chip
    // frames that event's steps, which is the fastest way to jump between the
    // blocks of a scenario on a small screen.
    eventSummary() {
      const counts = new Map();
      this.nodeEls.forEach((_, id) => {
        const key = this.eventKeyOfStep(id);
        counts.set(key, (counts.get(key) || 0) + 1);
      });
      const order = Object.keys(this.editor.scenarioEvents || {});
      const items = Array.from(counts.entries()).map(([key, count]) => {
        const style = this.eventStyle(key);
        return { ...style, count };
      });
      items.sort((a, b) => {
        if (a.isEvent !== b.isEvent) return a.isEvent ? 1 : -1;   // "No event" first
        const ia = order.indexOf(a.key);
        const ib = order.indexOf(b.key);
        return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
      });
      return items;
    }

    renderEventLegend() {
      const box = document.getElementById('bp-event-legend');
      if (!box) return;
      const items = this.eventSummary();
      if (items.length === 0) { box.innerHTML = ''; box.classList.add('is-empty'); return; }
      box.classList.remove('is-empty');
      box.innerHTML = items.map(item => `
        <button type="button" class="bp-event-chip${item.isEvent ? ' is-event' : ''}${this._focusEventKey === item.key ? ' is-active' : ''}"
                data-event-key="${this.esc(item.key)}" style="--event-color:${this.esc(item.color)}"
                title="«${this.esc(item.label)}»: ${item.count} step(s) — click to focus. Steps of one event never link to another event.">
          <i class="${this.esc(item.icon)}"></i><span>${this.esc(item.label)}</span><b>${item.count}</b>
        </button>`).join('');
      box.querySelectorAll('.bp-event-chip').forEach(btn => {
        btn.addEventListener('pointerdown', e => e.stopPropagation());
        btn.addEventListener('click', e => {
          e.stopPropagation();
          this.focusEvent(btn.dataset.eventKey || '');
        });
      });
    }

    focusEvent(eventKey) {
      const ids = [];
      this.nodeEls.forEach((_, id) => { if (this.eventKeyOfStep(id) === eventKey) ids.push(id); });
      if (ids.length === 0) return;
      const inScope = new Set(ids);
      const { minX, minY, maxX, maxY } = this.graphBounds(id => inScope.has(id));
      if (!Number.isFinite(minX)) return;
      this._focusEventKey = eventKey;
      this.fitBounds(minX, minY, maxX, maxY, this.topOverlayInset());
      this.renderEventLegend();
      ids.forEach(id => this.flashNode(id));
    }

    // Height covered by the floating toolbar (phone layout only).
    toolbarInset() {
      if (window.innerWidth > 767) return 0;
      const bar = this.canvas.querySelector('.bp-toolbar');
      return bar ? bar.offsetHeight + 16 : 0;
    }

    flashNode(stepId) {
      const node = this.nodeEls.get(stepId);
      if (!node) return;
      node.classList.remove('is-flash');
      void node.offsetWidth;
      node.classList.add('is-flash');
    }

    focusStep(stepId) {
      const node = this.nodeEls.get(stepId);
      const p = this.bp.positions[stepId];
      if (!node || !p) return;
      const rect = this.canvas.getBoundingClientRect();
      this.view.x = rect.width / 2 - (p.x + node.offsetWidth / 2) * this.view.scale;
      this.view.y = rect.height / 2 - (p.y + node.offsetHeight / 2) * this.view.scale;
      this.applyTransform();
      this.saveView();
      this.flashNode(stepId);
    }

    // ---- interaction ------------------------------------------
    bindNodeEvents(node, step) {
      const header = node.querySelector('.bp-node-header');
      const dragZone = header.querySelector('.bp-drag-zone');
      const titleEl = header.querySelector('[data-role="title"]');
      const badge = header.querySelector('.bp-logic-badge');

      node.querySelectorAll('[data-bp-action]').forEach(btn => {
        btn.addEventListener('pointerdown', e => e.stopPropagation());
        btn.addEventListener('click', e => {
          e.stopPropagation();
          const action = btn.dataset.bpAction;
          if (action === 'edit-step') {
            this.editor.switchViewMode?.('list');
            requestAnimationFrame(() => {
              const card = document.getElementById(`step-card-${step.id}`);
              card?.scrollIntoView({ behavior: 'smooth', block: 'center' });
              card?.classList.add('ring-2', 'ring-blue-500');
              setTimeout(() => card?.classList.remove('ring-2', 'ring-blue-500'), 1500);
            });
          } else if (action === 'add-comp') {
            // Stay in the graph; open the shared add-component menu here.
            this.editor.showAddComponentMenu(btn, step.id);
          } else if (action === 'del-step') {
            this.editor.handleDelete(step.id, null);
          } else if (action === 'settings') {
            this.editor.openStepQuickPopover?.(step.id, btn.getBoundingClientRect());
          }
        });
      });

      // Logic badge: click cycles the completion logic (AND → OR → 1·2·3).
      badge?.addEventListener('pointerdown', e => e.stopPropagation());
      badge?.addEventListener('click', e => {
        e.stopPropagation();
        this.editor.cycleCompletionLogic?.(step.id);
      });

      // Title: single click = inline rename (mouse), double click = quick
      // popover. On touch the title doubles as a drag handle — it is the
      // biggest free area of the header, and a tap no longer renames.
      titleEl?.addEventListener('pointerdown', e => {
        e.stopPropagation();
        if (e.pointerType === 'touch' && e.button === 0) {
          e.preventDefault();
          this.startNodeDrag(node, step, e);
        }
      });
      titleEl?.addEventListener('dblclick', e => {
        e.stopPropagation();
        this.editor.openStepQuickPopover?.(step.id, header.getBoundingClientRect());
      });
      titleEl?.addEventListener('click', e => {
        e.stopPropagation();
        // A finger tap should not pop up the keyboard: on touch the rename is
        // available from the quick-settings popover (double tap).
        if (this.lastPointerType === 'touch') return;
        this.startNodeRename(titleEl, step.id);
      });

      node.querySelectorAll('.bp-comp').forEach(row => {
        row.addEventListener('pointerdown', e => {
          if (e.target.closest('.bp-pin') || e.target.closest('.bp-comp-icon') || e.target.closest('[data-bp-comp-action]')) return;
          e.stopPropagation();
        });
        row.addEventListener('click', e => {
          // pins handle their own clicks; the icon is a drag handle that also
          // opens the editor on a plain click (handled in startCompDrag).
          // action buttons handle their own clicks too.
          if (e.target.closest('.bp-pin') || e.target.closest('.bp-comp-icon') || e.target.closest('[data-bp-comp-action]')) return;
          e.stopPropagation();
          const componentId = row.dataset.componentId;
          if (componentId) this.editor.openEditModal(step.id, componentId);
        });
      });

      // Node moves via the drag-zone grip (so header clicks/edits are safe).
      dragZone?.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        e.preventDefault();
        e.stopPropagation();
        this.startNodeDrag(node, step, e);
      });

      // …and by the rest of the header on touch screens, where a 20px grip is
      // a cruel target. Buttons / title / badge / pins keep their own handlers.
      header.addEventListener('pointerdown', e => {
        if (e.button !== 0) return;
        if (e.pointerType !== 'touch') return;
        if (e.target.closest('.bp-node-actions, [data-bp-action], .bp-node-title, .bp-logic-badge, .bp-pin')) return;
        e.preventDefault();
        e.stopPropagation();
        this.startNodeDrag(node, step, e);
      });

      // Tap to select on touch (reveals the row of node actions); tapping
      // elsewhere on the canvas clears the selection.
      node.addEventListener('pointerup', e => {
        if (e.pointerType !== 'touch') return;
        if (e.target.closest('.bp-node-actions, [data-bp-action], .bp-comp, .bp-pin, .bp-logic-badge')) return;
        this.selected = new Set([step.id]);
        this.selectedGroups.clear();
        this.selectedComments.clear();
        this.applySelectionStyles();
      });
    }

    startNodeRename(titleEl, stepId) {
      if (titleEl.isContentEditable) return;
      const original = stepId;
      titleEl.contentEditable = 'true';
      titleEl.classList.add('is-editing');
      titleEl.focus();
      const range = document.createRange();
      range.selectNodeContents(titleEl);
      const sel = window.getSelection();
      sel.removeAllRanges(); sel.addRange(range);

      let done = false;
      const finish = (commit) => {
        if (done) return; done = true;
        titleEl.contentEditable = 'false';
        titleEl.classList.remove('is-editing');
        const val = titleEl.textContent.trim();
        titleEl.removeEventListener('blur', onBlur);
        titleEl.removeEventListener('keydown', onKey);
        if (commit && val && val !== original && this.editor.renameStep) {
          if (!this.editor.renameStep(original, val)) { titleEl.textContent = original; }
          // renameStep triggers renderAll which rebuilds nodes
        } else {
          titleEl.textContent = original;
        }
      };
      const onBlur = () => finish(true);
      const onKey = (ev) => {
        ev.stopPropagation();
        if (ev.key === 'Enter') { ev.preventDefault(); finish(true); }
        else if (ev.key === 'Escape') { ev.preventDefault(); finish(false); }
      };
      titleEl.addEventListener('blur', onBlur);
      titleEl.addEventListener('keydown', onKey);
    }

    startNodeDrag(node, step, e) {
      // Multi-move when the grabbed node is part of any active selection
      // (nodes / groups / comments move together).
      const multi = this.selected.has(step.id) && this.hasSelection() &&
        (this.selected.size + this.selectedGroups.size + this.selectedComments.size) > 1;
      const moveSet = multi ? this.collectMoveSet() : { stepIds: new Set([step.id]), commentIds: new Set(), groupIds: new Set() };

      moveSet.stepIds.forEach(id => this.nodeEls.get(id)?.classList.add('is-dragging'));
      const drag = this.dragOrigin(e);
      const { startNode, startComment, startGroupRect } = this.selectionStart(moveSet);

      this.startPointerDrag(e, {
        move: ev => {
          const { dx, dy } = drag.delta(ev);
          this.translateSelection(moveSet, startNode, startComment, startGroupRect, dx, dy);
          if (!multi) this.highlightDropGroup(node);
          this.scheduleWireRedraw();
        },
        end: () => {
          moveSet.stepIds.forEach(id => this.nodeEls.get(id)?.classList.remove('is-dragging'));
          if (this._dropGroupId) {
            this.groupEls.get(this._dropGroupId)?.classList.remove('is-drop-target');
            this._dropGroupId = null;
          }
          if (drag.isMoved()) {
            let changed = false;
            // Membership re-evaluation only for single-node drags (keeps multi-move simple & predictable).
            if (!multi) changed = this.commitMembershipFromPosition(step.id, node);
            // Persist any auto-grown frames so the box keeps the new size.
            this.groupEls.forEach((_, gid) => this.syncGroupRect(gid));
            this.editor.dirty.markDirty?.();
            if (changed) this.editor.renderAll();
          }
        }
      });
    }

    nodeCenter(node) {
      const id = node.dataset.stepId;
      const p = this.bp.positions[id];
      if (!p) return null;
      return { x: p.x + node.offsetWidth / 2, y: p.y + node.offsetHeight / 2 };
    }

    groupAtPoint(cx, cy, excludeStepId = null) {
      // last (topmost) frame whose rect (excluding the dragged node) contains the point
      let found = null;
      this.groupEls.forEach((frame, gid) => {
        const r = this.groupRect(gid, excludeStepId);
        if (cx >= r.x && cx <= r.x + r.w && cy >= r.y && cy <= r.y + r.h) found = gid;
      });
      return found;
    }

    highlightDropGroup(node) {
      const c = this.nodeCenter(node);
      const stepId = node.dataset.stepId;
      const gid = c ? this.groupAtPoint(c.x, c.y, stepId) : null;
      const cur = this.stepGroup.get(stepId) || null;
      const nextId = (gid && gid !== cur) ? gid : null;
      if (this._dropGroupId && this._dropGroupId !== nextId) {
        this.groupEls.get(this._dropGroupId)?.classList.remove('is-drop-target');
      }
      if (nextId && this._dropGroupId !== nextId) {
        this.groupEls.get(nextId)?.classList.add('is-drop-target');
      }
      this._dropGroupId = nextId;
    }

    commitMembershipFromPosition(stepId, node) {
      const c = this.nodeCenter(node);
      if (!c) return false;
      const targetGroup = this.groupAtPoint(c.x, c.y, stepId);
      const current = this.stepGroup.get(stepId) || null;
      if ((targetGroup || null) === current) return false;
      this.editor.moveStepToGroup?.(stepId, targetGroup || null);
      return true;
    }

    bindCanvasEvents() {
      // Background drag: Shift (or active "select" mode) = marquee selection;
      // otherwise pan the canvas.
      this.canvas.addEventListener('pointerdown', e => {
        if (e.button !== 0 && e.button !== 1) return;
        // A comment's BODY area must NOT block panning/marquee (it's the back
        // layer). Only its interactive controls (move-head, resize, buttons or
        // a body that is currently being edited) capture the press.
        const commentBlocks = e.target.closest('.bp-comment-head')
          || e.target.closest('.bp-comment-resize')
          || e.target.closest('.bp-comment-actions')
          || e.target.closest('.bp-comment-body.is-editing');
        if (e.target.closest('.bp-node') || e.target.closest('.bp-group') || e.target.closest('.bp-frame') || commentBlocks ||
            e.target.closest('.bp-toolbar') || e.target.closest('.bp-legend') ||
            e.target.closest('.bp-event-legend')) return;

        const wantSelect = e.button === 0 && (e.shiftKey || this.selectMode);
        if (wantSelect) { e.preventDefault(); this.startMarquee(e); return; }

        // Plain background click clears selection.
        if (e.button === 0 && this.selected.size) this.clearSelection();

        e.preventDefault();
        this.canvas.classList.add('is-panning');
        const start = { x: e.clientX, y: e.clientY };
        const startView = { x: this.view.x, y: this.view.y };
        let moved = 0;
        this.startPointerDrag(e, {
          move: ev => {
            moved = Math.max(moved, Math.abs(ev.clientX - start.x) + Math.abs(ev.clientY - start.y));
            this.view.x = startView.x + (ev.clientX - start.x);
            this.view.y = startView.y + (ev.clientY - start.y);
            this.applyTransform();
          },
          end: (ev, cancelled) => {
            this.canvas.classList.remove('is-panning');
            this.saveView();
            // A tap (no movement) on empty canvas = double-tap-to-create on touch.
            if (!cancelled && ev && ev.pointerType === 'touch' && moved < 8) {
              this.registerCanvasTap(ev.clientX, ev.clientY);
            }
          }
        });
      });

      // ---- two-finger pinch zoom (phones / tablets) -------------
      // One finger pans or drags (handled above), two fingers zoom the camera
      // around their midpoint — the gesture people expect from a node graph.
      const touches = new Map();
      const pinchPoints = () => Array.from(touches.values());
      const onPinchMove = ev => {
        if (!touches.has(ev.pointerId)) return;
        touches.set(ev.pointerId, { x: ev.clientX, y: ev.clientY });
        if (this._pinch && touches.size >= 2) {
          if (ev.cancelable) ev.preventDefault();
          this._pinch.update(pinchPoints());
        }
      };
      // Capture phase on purpose: nodes/components stop pointerdown from
      // bubbling, and the pinch must still see the second finger.
      this.canvas.addEventListener('pointerdown', e => {
        if (e.pointerType !== 'touch') return;
        touches.set(e.pointerId, { x: e.clientX, y: e.clientY });
        if (touches.size === 2) {
          // A second finger means the user wants to zoom: abort whatever
          // one-finger drag started a moment ago.
          this._dragCancel?.();
          this.canvas.classList.remove('is-panning');
          this.beginPinch(pinchPoints());
        }
      }, { capture: true, passive: true });
      this.canvas.addEventListener('pointermove', onPinchMove, { capture: true, passive: false });
      const dropTouch = e => {
        touches.delete(e.pointerId);
        if (touches.size < 2) this.endPinch();
      };
      this.canvas.addEventListener('pointerup', dropTouch, true);
      this.canvas.addEventListener('pointercancel', dropTouch, true);
      window.addEventListener('blur', () => { touches.clear(); this.endPinch(); });

      this.canvas.addEventListener('wheel', e => {
        if (!this.active) return;
        e.preventDefault();
        const factor = e.deltaY < 0 ? 1.12 : 1 / 1.12;
        this.setScale(this.view.scale * factor, e.clientX, e.clientY);
      }, { passive: false });

      this.canvas.addEventListener('dblclick', e => {
        if (e.target.closest('.bp-node') || e.target.closest('.bp-toolbar') || e.target.closest('.bp-legend')
            || e.target.closest('.bp-event-legend') || e.target.closest('.bp-frame')) return;
        if (e.target.closest('.bp-comment')) return;
        if (e.target.closest('.bp-group-header') || e.target.closest('.bp-group-resize')) return;
        // Ignore double-clicks that land on a connection wire or a knot (those add
        // or remove a reroute knot via their own handlers) — never create anything
        // on top of them.
        if (e.target.closest && e.target.closest('.bp-wire-hit, .bp-knot')) return;
        if (e.target.tagName === 'path') return;
        e.preventDefault();
        // Open a small picker near the cursor instead of creating a step directly.
        this.openCreateMenu(e.clientX, e.clientY);
      });
    }

    // Double-tap on empty canvas opens the "what to add" picker (touch only —
    // a touch double-tap does not always produce a dblclick event).
    registerCanvasTap(clientX, clientY) {
      const now = Date.now();
      const last = this._lastTap;
      if (last && now - last.t < 350 && Math.abs(last.x - clientX) < 28 && Math.abs(last.y - clientY) < 28) {
        this._lastTap = null;
        this.openCreateMenu(clientX, clientY);
        return;
      }
      this._lastTap = { t: now, x: clientX, y: clientY };
    }

    // ---- pinch zoom -------------------------------------------
    beginPinch(points) {
      if (!points || points.length < 2) return;
      const [a, b] = points;
      const rect = this.canvas.getBoundingClientRect();
      const startDist = Math.max(1, Math.hypot(a.x - b.x, a.y - b.y));
      const startScale = this.view.scale;
      // Keep the world point under the pinch midpoint pinned to the midpoint.
      const midX = (a.x + b.x) / 2;
      const midY = (a.y + b.y) / 2;
      const wx = (midX - rect.left - this.view.x) / startScale;
      const wy = (midY - rect.top - this.view.y) / startScale;
      this._pinch = {
        update: pts => {
          if (!pts || pts.length < 2) return;
          const [p, q] = pts;
          const dist = Math.max(1, Math.hypot(p.x - q.x, p.y - q.y));
          const scale = Math.min(MAX_SCALE, Math.max(MIN_SCALE, startScale * (dist / startDist)));
          const cx = (p.x + q.x) / 2;
          const cy = (p.y + q.y) / 2;
          this.view.scale = scale;
          this.view.x = cx - rect.left - wx * scale;
          this.view.y = cy - rect.top - wy * scale;
          this.applyTransform();
        }
      };
    }

    endPinch() {
      if (!this._pinch) return;
      this._pinch = null;
      this.saveView();
    }

    // ---- "what to add" picker (double-click on empty canvas) ----
    openCreateMenu(clientX, clientY) {
      this.closeCreateMenu();

      const world = this.clientToWorld(clientX, clientY);
      const groupId = this.groupAtPoint(world.x, world.y);

      const menu = document.createElement('div');
      menu.className = 'bp-create-menu';
      menu.innerHTML = `
        <button data-create="step"><i class="fa-solid fa-square-plus"></i> Step</button>
        <button data-create="group"><i class="fa-solid fa-layer-group"></i> Group</button>
        ${this.selected.size ? '<button data-create="group-selection">Collapse the selected steps into a group</button>' : ''}
        ${this.hasSideFrames() ? `<button data-create="trigger" class="is-trigger"><i class="fa-solid fa-bolt"></i> Trigger step</button>
        <button data-create="variable" class="is-variable"><span class="sx-kind sx-kind-var">$</span> Variable</button>` : ''}
        <button data-create="comment"><i class="fa-solid fa-note-sticky"></i> Comment</button>`;
      document.body.appendChild(menu);
      this._createMenu = menu;

      // position near the cursor, clamped to the viewport
      const margin = 8;
      const mw = menu.offsetWidth || 160;
      const mh = menu.offsetHeight || 120;
      let left = clientX + 2;
      let top = clientY + 2;
      if(left + mw + margin > window.innerWidth) left = window.innerWidth - mw - margin;
      if(top + mh + margin > window.innerHeight) top = window.innerHeight - mh - margin;
      menu.style.left = `${Math.max(margin, left)}px`;
      menu.style.top = `${Math.max(margin, top)}px`;

      const act = (kind) => {
        this.closeCreateMenu();
        if(kind === 'step') {
          this.editor.addNewStepAt?.(world.x - NODE_W / 2, world.y, { group: groupId });
        } else if(kind === 'group' || kind === 'group-selection') {
          // place an empty group frame centred on the cursor
          this.editor.addNewGroup?.({ x: world.x - 150, y: world.y - 40, w: 300, h: 200, selected: kind === 'group-selection' });
        } else if(kind === 'comment') {
          this.addComment?.(world.x - 120, world.y - 20);
        } else if(kind === 'trigger') {
          // inside an event group the trigger belongs to that event's run
          this.addTriggerStep(groupId ? this.eventStyle(this.groupEventKey(groupId)).key : '');
        } else if(kind === 'variable') {
          const name = this.editor.addVariableDef?.();
          if (name) this.editor.openVariablePanel?.(name);
        }
      };

      menu.querySelectorAll('[data-create]').forEach(btn => {
        btn.addEventListener('pointerdown', ev => ev.stopPropagation());
        btn.addEventListener('click', ev => { ev.stopPropagation(); act(btn.dataset.create); });
      });

      // dismiss on outside click / escape / scroll-zoom
      this._createMenuDismiss = (ev) => {
        if(ev.type === 'keydown' && ev.key !== 'Escape') return;
        if((ev.type === 'pointerdown' || ev.type === 'mousedown') && menu.contains(ev.target)) return;
        this.closeCreateMenu();
      };
      setTimeout(() => {
        document.addEventListener('pointerdown', this._createMenuDismiss, true);
        document.addEventListener('keydown', this._createMenuDismiss, true);
        this.canvas.addEventListener('wheel', this._createMenuDismiss, { passive: true });
      }, 0);
    }

    // ---- release a wire on empty space: new step or any step of the run ----
    openLinkMenu(clientX, clientY, { fromKey, stepId, create, link, color }) {
      this.closeCreateMenu();
      const T = text => window.EditorCore?.I18n?.t?.(text) || text;
      const steps = (this.editor.scenarioData.steps || [])
        .filter(step => step.id !== stepId && this.eventKeyOfStep(step.id) === fromKey)
        .map(step => step.id);
      const menu = document.createElement('div');
      menu.className = 'bp-create-menu bp-link-menu';
      menu.style.setProperty('--bp-link-color', color || 'currentColor');
      menu.innerHTML = `
        <button type="button" data-link-new><i class="fa-solid fa-square-plus"></i> ${this.esc(T('New step here'))}</button>
        ${steps.length ? `<input type="search" class="bp-link-filter" placeholder="${this.esc(T('Link to a step…'))}" aria-label="${this.esc(T('Link to a step…'))}" autocomplete="off" spellcheck="false">
        <div class="bp-link-list" role="listbox"></div>` : ''}`;
      document.body.appendChild(menu);
      this._createMenu = menu;
      const list = menu.querySelector('.bp-link-list');
      const filter = menu.querySelector('.bp-link-filter');
      const draw = () => {
        if (!list) return;
        const q = (filter?.value || '').trim().toLowerCase();
        const found = steps.filter(id => id.toLowerCase().includes(q)).slice(0, 8);
        list.innerHTML = found.map((id, i) => `<button type="button" role="option" data-link-step="${this.esc(id)}"${i === 0 && q ? ' class="is-active"' : ''}><i class="fa-solid fa-arrow-right-to-bracket"></i> ${this.esc(id)}</button>`).join('')
          || `<div class="bp-link-empty">${this.esc(T('No step of this run matches'))}</div>`;
      };
      draw();
      const margin = 8;
      const mw = menu.offsetWidth || 220;
      const mh = menu.offsetHeight || 200;
      menu.style.left = `${Math.max(margin, Math.min(clientX + 2, window.innerWidth - mw - margin))}px`;
      menu.style.top = `${Math.max(margin, Math.min(clientY + 2, window.innerHeight - mh - margin))}px`;
      const done = fn => { this.closeCreateMenu(); fn(); };
      menu.addEventListener('pointerdown', ev => ev.stopPropagation());
      menu.addEventListener('click', ev => {
        const button = ev.target.closest('button');
        if (!button) return;
        ev.stopPropagation();
        if (button.hasAttribute('data-link-new')) done(create);
        else if (button.dataset.linkStep) done(() => link(button.dataset.linkStep));
      });
      filter?.addEventListener('input', draw);
      filter?.addEventListener('keydown', ev => {
        if (ev.key === 'Enter') {
          ev.preventDefault();
          const first = list?.querySelector('[data-link-step]');
          if (first && filter.value.trim()) done(() => link(first.dataset.linkStep));
          else done(create);
        }
      });
      (filter || menu.querySelector('[data-link-new]'))?.focus({ preventScroll: true });
      this._createMenuDismiss = (ev) => {
        if (ev.type === 'keydown' && ev.key !== 'Escape') return;
        if ((ev.type === 'pointerdown' || ev.type === 'mousedown') && menu.contains(ev.target)) return;
        this.closeCreateMenu();
      };
      setTimeout(() => {
        document.addEventListener('pointerdown', this._createMenuDismiss, true);
        document.addEventListener('keydown', this._createMenuDismiss, true);
        this.canvas.addEventListener('wheel', this._createMenuDismiss, { passive: true });
      }, 0);
    }

    closeCreateMenu() {
      if(this._createMenu) { this._createMenu.remove(); this._createMenu = null; }
      if(this._createMenuDismiss) {
        document.removeEventListener('pointerdown', this._createMenuDismiss, true);
        document.removeEventListener('keydown', this._createMenuDismiss, true);
        this.canvas.removeEventListener('wheel', this._createMenuDismiss);
        this._createMenuDismiss = null;
      }
    }

    // ---- marquee selection ------------------------------------
    clientToWorld(cx, cy) {
      const r = this.canvas.getBoundingClientRect();
      return { x: (cx - r.left - this.view.x) / this.view.scale, y: (cy - r.top - this.view.y) / this.view.scale };
    }

    startMarquee(e) {
      const startW = this.clientToWorld(e.clientX, e.clientY);
      const additive = e.ctrlKey || e.metaKey;
      if (!additive) this.clearSelection();

      // Selection mode depends on WHERE the marquee starts:
      //  - started inside a group  -> select ONLY steps (work within the group);
      //  - started outside groups  -> select groups as wholes (+ ungrouped steps
      //    & comments), never the individual member-steps of a group.
      const startGroupId = this.groupAtPoint(startW.x, startW.y);
      const stepsOnly = !!startGroupId;

      const box = document.createElement('div');
      box.className = 'bp-marquee';
      this.world.appendChild(box);
      let moved = false;

      // Iterate candidates for a given rect, marking/collecting via callbacks.
      const forEachHit = (rect, onNode, onGroup, onComment) => {
        this.nodeEls.forEach((node, id) => {
          const p = this.bp.positions[id];
          const inRect = p && this.rectsIntersect(rect, { x: p.x, y: p.y, w: node.offsetWidth, h: node.offsetHeight });
          // In "groups" mode skip steps that belong to a group (the group represents them).
          const eligible = inRect && (stepsOnly || !this.stepGroup.get(id));
          onNode(node, id, !!eligible);
        });
        this.groupEls.forEach((frame, gid) => {
          const inRect = !stepsOnly && this.rectsIntersect(rect, this.groupRect(gid));
          onGroup(frame, gid, inRect);
        });
        (this.bp.comments || []).forEach(c => {
          const el = this.findCommentEl(c.id);
          const inRect = !stepsOnly && this.rectsIntersect(rect, { x: c.x, y: c.y, w: c.w || 220, h: c.h || 120 });
          if (el) onComment(el, c, inRect);
        });
      };

      const hitTest = (rect) => {
        forEachHit(rect,
          (node, id, hit) => node.classList.toggle('is-marquee-hit', hit),
          (frame, gid, hit) => frame.classList.toggle('is-marquee-hit', hit),
          (el, c, hit) => el.classList.toggle('is-marquee-hit', hit)
        );
      };

      this.startPointerDrag(e, {
        move: ev => {
          const cur = this.clientToWorld(ev.clientX, ev.clientY);
          const x = Math.min(startW.x, cur.x), y = Math.min(startW.y, cur.y);
          const w = Math.abs(cur.x - startW.x), h = Math.abs(cur.y - startW.y);
          if (w > 2 || h > 2) moved = true;
          box.style.left = `${x}px`; box.style.top = `${y}px`;
          box.style.width = `${w}px`; box.style.height = `${h}px`;
          hitTest({ x, y, w, h });
        },
        end: (ev, cancelled) => {
          box.remove();
          this.world.querySelectorAll('.is-marquee-hit').forEach(n => n.classList.remove('is-marquee-hit'));
          if (cancelled || !ev || !moved) return;
          const cur = this.clientToWorld(ev.clientX, ev.clientY);
          const x = Math.min(startW.x, cur.x), y = Math.min(startW.y, cur.y);
          const w = Math.abs(cur.x - startW.x), h = Math.abs(cur.y - startW.y);
          forEachHit({ x, y, w, h },
            (node, id, hit) => { if (hit) this.selected.add(id); },
            (frame, gid, hit) => { if (hit) this.selectedGroups.add(gid); },
            (el, c, hit) => { if (hit) this.selectedComments.add(c.id); }
          );
          this.applySelectionStyles();
        }
      });
      // A single tap without dragging already cleared the selection in pointerdown.
    }

    rectsIntersect(a, b) {
      return a.x < b.x + b.w && a.x + a.w > b.x && a.y < b.y + b.h && a.y + a.h > b.y;
    }

    hasSelection() {
      return this.selected.size + this.selectedGroups.size + this.selectedComments.size > 0;
    }

    clearSelection() {
      this.selected.clear();
      this.selectedGroups.clear();
      this.selectedComments.clear();
      this.applySelectionStyles();
    }

    toggleSelectMode() {
      this.selectMode = !this.selectMode;
      this.canvas.classList.toggle('is-select-mode', this.selectMode);
      const btn = document.getElementById('bp-select-mode');
      btn?.classList.toggle('is-primary', this.selectMode);
    }

    selectAll() {
      this.selected = new Set(this.nodeEls.keys());
      this.selectedGroups = new Set(this.groupEls.keys());
      this.selectedComments = new Set((this.bp.comments || []).map(c => c.id));
      this.applySelectionStyles();
    }

    applySelectionStyles() {
      this.nodeEls.forEach((node, id) => node.classList.toggle('is-selected', this.selected.has(id)));
      this.groupEls.forEach((frame, gid) => frame.classList.toggle('is-selected', this.selectedGroups.has(gid)));
      (this.bp.comments || []).forEach(c => {
        const el = this.findCommentEl(c.id);
        if (el) el.classList.toggle('is-selected', this.selectedComments.has(c.id));
      });
    }

    // Build the full move-set for a drag: explicitly selected nodes/comments +
    // every step that belongs to a selected group (so groups move with members).
    collectMoveSet() {
      const stepIds = new Set(this.selected);
      const commentIds = new Set(this.selectedComments);
      this.selectedGroups.forEach(gid => {
        this.groupMembers(gid).forEach(id => stepIds.add(id));
      });
      return { stepIds, commentIds, groupIds: new Set(this.selectedGroups) };
    }

    // Apply a delta to a whole move-set (nodes, group frames, comments).
    translateSelection(moveSet, startNode, startComment, startGroupRect, dx, dy) {
      moveSet.stepIds.forEach(id => {
        const sp = startNode.get(id);
        if (!sp) return;
        const np = { x: sp.x + dx, y: sp.y + dy };
        this.bp.positions[id] = np;
        const n = this.nodeEls.get(id);
        if (n) { n.style.left = `${np.x}px`; n.style.top = `${np.y}px`; }
      });
      moveSet.commentIds.forEach(id => {
        const sc = startComment.get(id);
        const cmt = (this.bp.comments || []).find(c => c.id === id);
        if (!sc || !cmt) return;
        cmt.x = sc.x + dx; cmt.y = sc.y + dy;
        const el = this.findCommentEl(id);
        if (el) { el.style.left = `${Math.round(cmt.x)}px`; el.style.top = `${Math.round(cmt.y)}px`; }
      });
      // Move each selected group's stored rect by the same delta. For groups
      // WITH members this keeps the frame travelling with them (the effective
      // rect is union(stored, members); both shift, so the box moves cleanly
      // instead of stretching). For empty groups it is the only anchor.
      moveSet.groupIds.forEach(gid => {
        const sr = startGroupRect.get(gid);
        if (!sr) return;
        this.bp.groupRects[gid] = { x: sr.x + dx, y: sr.y + dy, w: sr.w, h: sr.h };
      });
      this.updateGroupFrames();
    }

    // ---- mini-map ---------------------------------------------
    bindMinimap() {
      if (!this.minimap) return;
      const navigateTo = (clientX, clientY) => {
        const b = this.worldBounds();
        if (!b) return;
        const rect = this.minimap.getBoundingClientRect();
        const mx = (clientX - rect.left) / rect.width;
        const my = (clientY - rect.top) / rect.height;
        const wx = b.minX + mx * (b.maxX - b.minX);
        const wy = b.minY + my * (b.maxY - b.minY);
        const cr = this.canvas.getBoundingClientRect();
        this.view.x = cr.width / 2 - wx * this.view.scale;
        this.view.y = cr.height / 2 - wy * this.view.scale;
        this.applyTransform();
        this.drawMinimap();
        this.saveView();
      };
      this.minimap.addEventListener('pointerdown', e => {
        e.preventDefault();
        navigateTo(e.clientX, e.clientY);
        this.startPointerDrag(e, { move: ev => navigateTo(ev.clientX, ev.clientY) });
      });
    }
    toggleMinimap() {
      this.minimapOn = !this.minimapOn;
      try { localStorage.setItem('scenario-studio:bp-minimap', this.minimapOn ? '1' : '0'); } catch { /* ignore */ }
      this.updateMinimapVisibility();
      if (this.minimapOn) this.drawMinimap();
    }
    updateMinimapVisibility() {
      if (!this.minimap) return;
      this.minimap.classList.toggle('is-on', this.minimapOn && this.active);
      const btn = document.getElementById('bp-minimap-toggle');
      btn?.classList.toggle('is-primary', this.minimapOn);
    }
    worldBounds() {
      let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
      const ext = (x, y, w, h) => { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x + w); maxY = Math.max(maxY, y + h); };
      this.nodeEls.forEach((node, id) => { const p = this.bp.positions[id]; if (p) ext(p.x, p.y, node.offsetWidth, node.offsetHeight); });
      this.groupEls.forEach((_, id) => { const r = this.groupRect(id); ext(r.x, r.y, r.w, r.h); });
      this.frameEls?.forEach((el, key) => { const p = this.framePos(key); ext(p.x, p.y, el.offsetWidth || FRAME_W, el.offsetHeight || 40); });
      if (!Number.isFinite(minX)) return null;
      const pad = 120;
      return { minX: minX - pad, minY: minY - pad, maxX: maxX + pad, maxY: maxY + pad };
    }
    drawMinimap() {
      if (!this.minimap || !this.minimapOn || !this.active) return;
      const b = this.worldBounds();
      // getContext('2d') может вернуть null (контекст уже занят, canvas отключён
      // в настройках браузера): без проверки исключение вылетало из отрисовки
      // и обрывало весь проход render(), а не только мини-карту.
      const ctx = this.minimap.getContext('2d');
      if (!ctx) return;
      const W = this.minimap.width, H = this.minimap.height;
      ctx.clearRect(0, 0, W, H);
      if (!b) return;
      const bw = b.maxX - b.minX, bh = b.maxY - b.minY;
      const sx = W / bw, sy = H / bh;
      const sc = Math.min(sx, sy);
      const ox = (W - bw * sc) / 2, oy = (H - bh * sc) / 2;
      const tx = wx => ox + (wx - b.minX) * sc;
      const ty = wy => oy + (wy - b.minY) * sc;

      // groups
      ctx.fillStyle = 'rgba(120,132,150,0.18)';
      this.groupEls.forEach((_, id) => { const r = this.groupRect(id); ctx.fillRect(tx(r.x), ty(r.y), r.w * sc, r.h * sc); });
      // trigger / variable columns
      ctx.fillStyle = 'rgba(139,112,224,0.35)';
      this.frameEls?.forEach((el, key) => { const p = this.framePos(key); ctx.fillRect(tx(p.x), ty(p.y), (el.offsetWidth || FRAME_W) * sc, (el.offsetHeight || 40) * sc); });
      // nodes
      ctx.fillStyle = 'rgba(142,168,255,0.9)';
      this.nodeEls.forEach((node, id) => { const p = this.bp.positions[id]; if (p) ctx.fillRect(tx(p.x), ty(p.y), Math.max(2, node.offsetWidth * sc), Math.max(2, node.offsetHeight * sc)); });
      // viewport rectangle
      const cr = this.canvas.getBoundingClientRect();
      const vx = -this.view.x / this.view.scale, vy = -this.view.y / this.view.scale;
      const vw = cr.width / this.view.scale, vh = cr.height / this.view.scale;
      ctx.strokeStyle = 'rgba(255,255,255,0.85)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(tx(vx), ty(vy), vw * sc, vh * sc);
    }

    esc(s) {
      return window.EditorCore?.utils?.escapeHtml
        ? window.EditorCore.utils.escapeHtml(s)
        : String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    }
  }

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.BlueprintView = BlueprintView;
})();

/* ============================================================
   Scenario link index — single-pass analysis of step->step links.

   Every other scenario consumer (step cards, navigator, overview,
   reset-on-delete, pruning, arrow drawing) used to re-scan all steps
   and components on its own — per rendered step, that is O(n^2) scans
   of the document. This module walks the document ONCE and returns:

     inbound        Map<targetId, Link[]>   who points at a step
     outgoing       Map<stepId, Link[]>     where a step points
     dangling       Link[]                  target step does not exist
     crossEvent     Link[]                  schema link into another event
     problemsByStep Map<stepId, number>     dead schema links per step
     knownIds       Set<stepId>
     linksOfComponent(component) -> Link[]  (cached per component object)

   Link = { stepId, componentId, componentType, field, targetId,
            component, schema, crossEvent, fromKey, toKey }

   `schema` marks fields the component schema declares; legacy `*_step_id`
   fields a stored component may carry are indexed too (schema:false) so
   resets/pruning never leave a stray reference, while display code keeps
   the old schema-only semantics by filtering on the flag.

   The module is pure data processing: the caller injects how fields and
   event blocks are resolved, which keeps it testable without a DOM.
   ============================================================ */
(() => {
  // Server pseudo-target: run ends here. Never a real step, never broken.
  const STOP_TARGET = '::end';

  const pushTo = (map, key, value) => {
    const list = map.get(key);
    if (list) list.push(value);
    else map.set(key, [value]);
  };

  /**
   * @param {Array} steps scenario steps (nulls tolerated)
   * @param {object} hooks
   * @param {(component: object) => string[]} hooks.fieldsOf
   *        every field that may hold a step reference on this component
   * @param {(component: object) => string[]} [hooks.schemaFieldsOf]
   *        the subset the schema declares (defaults to fieldsOf)
   * @param {(stepId: string) => string} [hooks.eventKeyOf]
   *        event block of a step ('' = base block)
   */
  const buildIndex = (steps, hooks = {}) => {
    const fieldsOf = typeof hooks.fieldsOf === 'function' ? hooks.fieldsOf : () => ['next_step_id'];
    const schemaFieldsOf = typeof hooks.schemaFieldsOf === 'function' ? hooks.schemaFieldsOf : fieldsOf;
    const nestedRefsOf = typeof hooks.nestedRefsOf === 'function' ? hooks.nestedRefsOf : () => [];
    const eventKeyOf = typeof hooks.eventKeyOf === 'function' ? hooks.eventKeyOf : () => '';

    const list = Array.isArray(steps) ? steps : [];
    const knownIds = new Set(list.map((step) => step?.id).filter(Boolean));

    const inbound = new Map();
    const outgoing = new Map();
    const problemsByStep = new Map();
    const dangling = [];
    const crossEvent = [];
    const byComponent = new WeakMap();

    list.forEach((step) => {
      if (!step) return;
      const fromKey = eventKeyOf(step.id);
      (Array.isArray(step.components) ? step.components : []).filter(Boolean).forEach((component) => {
        const schemaSet = new Set(schemaFieldsOf(component) || []);
        const links = [];
        (fieldsOf(component) || []).forEach((field) => {
          const targetId = String(component[field] || '').trim();
          if (!targetId) return;
          const toKey = eventKeyOf(targetId);
          const link = {
            stepId: step.id,
            componentId: component.component_id || '',
            componentType: component.type || '',
            field,
            targetId,
            component,
            schema: schemaSet.has(field),
            crossEvent: targetId !== STOP_TARGET && knownIds.has(targetId) && toKey !== fromKey,
            fromKey,
            toKey
          };
          links.push(link);
          pushTo(inbound, targetId, link);
          pushTo(outgoing, step.id, link);
          if (targetId !== STOP_TARGET && !knownIds.has(targetId)) dangling.push(link);
          if (link.schema && link.crossEvent) crossEvent.push(link);
          if (link.schema && targetId !== STOP_TARGET && (!knownIds.has(targetId) || link.crossEvent)) {
            problemsByStep.set(step.id, (problemsByStep.get(step.id) || 0) + 1);
          }
        });
        (nestedRefsOf(component) || []).forEach(({ owner, field, path }) => {
          const targetId = String(owner?.[field] || '').trim();
          if (!targetId) return;
          const toKey = eventKeyOf(targetId);
          const link = { stepId: step.id, componentId: component.component_id || '',
            componentType: component.type || '', component, owner, key: field, field: path,
            targetId, schema: false, crossEvent: targetId !== STOP_TARGET && knownIds.has(targetId) && toKey !== fromKey, fromKey, toKey };
          links.push(link);
          pushTo(inbound, targetId, link);
          pushTo(outgoing, step.id, link);
          if (targetId !== STOP_TARGET && knownIds.has(targetId) && link.crossEvent) crossEvent.push(link);
          if (targetId !== STOP_TARGET && (!knownIds.has(targetId) || link.crossEvent)) {
            problemsByStep.set(step.id, (problemsByStep.get(step.id) || 0) + 1);
          }
        });
        byComponent.set(component, links);
      });
    });

    const linksOfComponent = (component) => byComponent.get(component) || [];

    return { inbound, outgoing, dangling, crossEvent, problemsByStep, knownIds, linksOfComponent };
  };

  /**
   * Links from `index` pointing at any of `stepIds`.
   * `excludeStepIds` drops links whose SOURCE step is being removed —
   * they disappear with it and must not be reported as resets.
   */
  const linksTo = (index, stepIds, { excludeStepIds = new Set() } = {}) => {
    if (!index) return [];
    // Duck-typed Set check: `instanceof` fails across realms (vm/tests).
    const wanted = new Set();
    [].concat(stepIds || []).forEach((value) => {
      if (value && typeof value === 'object' && typeof value.forEach === 'function' && typeof value.has === 'function') {
        value.forEach((id) => wanted.add(id));
      } else if (value != null) {
        wanted.add(value);
      }
    });
    const links = [];
    wanted.forEach((targetId) => {
      (index.inbound.get(targetId) || []).forEach((link) => {
        if (!excludeStepIds.has(link.stepId)) links.push(link);
      });
    });
    return links;
  };

  /** Reset links to the initial value: delete the field (absent = default transition). */
  const resetLinks = (links) => {
    (links || []).forEach((link) => {
      if (link.owner && !link.stepTarget) link.owner[link.key] = '';
      else if (link.owner) delete link.owner[link.key];
      else delete link.component[link.field];
    });
    return links;
  };

  window.EditorCore = window.EditorCore || {};
  window.EditorCore.ScenarioLinks = { buildIndex, linksTo, resetLinks, STOP_TARGET };
})();

/**
 * Economy MVP document codec and validator.
 *
 * This is the browser counterpart of the server Economy::ValidateModel rules.
 * Keeping the rules here makes the editor useful before a round trip, while the
 * game server remains the authority when it loads the active document.
 */
(() => {
  if (window.EditorCore?.EconomyModel) return;
  const namespace = (window.EditorCore = window.EditorCore || {});

  const MAX_TIER = 1000000;
  const MAX_LEVEL = 1000000;
  const MAX_CURVE_VALUE = 1e12;
  const SHARE_TOLERANCE = 0.01;
  const SHARE_EPSILON = 1e-9;
  const hasOwn = (value, key) => Object.prototype.hasOwnProperty.call(value, key);
  const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
  const isNumber = (value) => typeof value === 'number' && Number.isFinite(value);
  const isInteger = (value) => isNumber(value) && Number.isInteger(value);
  const join = (path, key) => path ? `${path}.${key}` : String(key);

  const error = (errors, path, message) => {
    errors.push({ path: String(path || 'model'), message });
  };

  const onlyKeys = (value, allowed, path, errors) => {
    if (!isObject(value)) {
      error(errors, path, 'must be an object');
      return false;
    }
    for (const key of Object.keys(value)) {
      if (!allowed.includes(key)) {
        error(errors, join(path, key), 'is unknown; new fields require a schema version bump');
      }
    }
    return true;
  };

  const required = (value, key, path, errors) => {
    if (!isObject(value) || !hasOwn(value, key)) {
      error(errors, path, 'is required');
      return undefined;
    }
    return value[key];
  };

  const objectField = (value, key, path, errors) => {
    const child = required(value, key, path, errors);
    if (child === undefined) return null;
    if (!isObject(child)) {
      error(errors, path, 'must be an object');
      return null;
    }
    return child;
  };

  const numberValue = (value, path, min, max, errors) => {
    if (!isNumber(value)) {
      error(errors, path, 'must be a number');
      return false;
    }
    if (value < min || value > max) {
      error(errors, path, 'is outside the allowed range');
      return false;
    }
    return true;
  };

  const integerValue = (value, path, min, max, errors) => {
    if (!isInteger(value)) {
      error(errors, path, 'must be an integer');
      return false;
    }
    if (value < min || value > max) {
      error(errors, path, 'is outside the allowed range');
      return false;
    }
    return true;
  };

  const numberField = (value, key, path, min, max, errors) => {
    const child = required(value, key, path, errors);
    if (child === undefined) return false;
    return numberValue(child, path, min, max, errors);
  };

  const integerField = (value, key, path, min, max, errors) => {
    const child = required(value, key, path, errors);
    if (child === undefined) return false;
    return integerValue(child, path, min, max, errors);
  };

  const stringField = (value, key, path, errors) => {
    const child = required(value, key, path, errors);
    if (child === undefined) return false;
    if (typeof child !== 'string') {
      error(errors, path, 'must be a string');
      return false;
    }
    return true;
  };

  const tierKey = (key, path, errors) => {
    const text = String(key ?? '');
    if (!/^\d{1,16}$/.test(text)) {
      error(errors, path, 'must contain a non-negative tier');
      return false;
    }
    const value = Number(text);
    if (!Number.isSafeInteger(value) || value > MAX_TIER) {
      error(errors, path, 'is outside the allowed range');
      return false;
    }
    return true;
  };

  const numberMap = (value, path, min, max, errors, emptyMessage = 'must not be empty') => {
    if (!isObject(value)) {
      error(errors, path, 'must be an object');
      return;
    }
    const keys = Object.keys(value);
    if (!keys.length) error(errors, path, emptyMessage);
    for (const key of keys) {
      if (!key) error(errors, path, 'contains an empty name');
      numberValue(value[key], join(path, key), min, max, errors);
    }
  };

  const validateCurve = (curve, path, errors) => {
    if (!onlyKeys(curve, ['level', 'value'], path, errors)) return;
    const levels = required(curve, 'level', join(path, 'level'), errors);
    const values = required(curve, 'value', join(path, 'value'), errors);
    if (!Array.isArray(levels) || !Array.isArray(values)
      || levels.length !== values.length || levels.length < 2) {
      error(errors, path, 'needs equal level/value arrays with at least two points');
      return;
    }
    let previous = null;
    for (let index = 0; index < levels.length; index += 1) {
      const levelPath = path + '.level[' + index + ']';
      const levelValid = integerValue(levels[index], levelPath, 1, MAX_LEVEL, errors);
      if (levelValid) {
        if (previous !== null && levels[index] <= previous) {
          error(errors, join(path, 'level'), 'must strictly increase');
        }
        previous = levels[index];
      }
      numberValue(values[index], path + '.value[' + index + ']', 0, MAX_CURVE_VALUE, errors);
    }
  };

  const validateShareGroup = (group, path, errors) => {
    if (!isObject(group)) {
      error(errors, path, 'must be an object');
      return;
    }
    const keys = Object.keys(group);
    if (!keys.length) error(errors, path, 'must not be empty');
    let sum = 0;
    for (const key of keys) {
      if (!key) error(errors, path, 'contains an empty source');
      const valuePath = join(path, key);
      if (numberValue(group[key], valuePath, 0, 1, errors)) sum += group[key];
    }
    if (!Number.isFinite(sum) || Math.abs(sum - 1) > SHARE_TOLERANCE + SHARE_EPSILON) {
      error(errors, path, 'must sum to 1.0 (+-0.01)');
    }
  };

  /** Return all validation errors instead of failing on the first typo. */
  const validateModel = (model) => {
    const errors = [];
    if (!onlyKeys(model, ['meta', 'currency', 'value', 'curves', 'shares', 'tolerance_pct'], 'model', errors)) {
      return { ok: false, errors };
    }

    const meta = objectField(model, 'meta', 'meta', errors);
    if (meta) {
      onlyKeys(meta, ['version', 'name', 'note'], 'meta', errors);
      integerField(meta, 'version', 'meta.version', 1, 1000000, errors);
      stringField(meta, 'name', 'meta.name', errors);
      stringField(meta, 'note', 'meta.note', errors);
    }

    const currency = objectField(model, 'currency', 'currency', errors);
    if (currency) {
      onlyKeys(currency, ['gold_item_id'], 'currency', errors);
      integerField(currency, 'gold_item_id', 'currency.gold_item_id', 1, 1000000, errors);
    }

    const value = objectField(model, 'value', 'value', errors);
    if (value) {
      onlyKeys(value, ['tier_map', 'tier_base', 'attr_weight', 'sell_factor'], 'value', errors);
      const tierMap = objectField(value, 'tier_map', 'value.tier_map', errors);
      if (tierMap) {
        const keys = Object.keys(tierMap);
        if (!keys.length) error(errors, 'value.tier_map', 'must not be empty');
        for (const key of keys) {
          if (!key) error(errors, 'value.tier_map', 'contains an empty group');
          const path = join('value.tier_map', key);
          const tier = tierMap[key];
          if (typeof tier === 'string') tierKey(tier, path, errors);
          else integerValue(tier, path, 0, MAX_TIER, errors);
        }
      }

      const tierBase = objectField(value, 'tier_base', 'value.tier_base', errors);
      if (tierBase) {
        const keys = Object.keys(tierBase);
        if (!keys.length) error(errors, 'value.tier_base', 'must not be empty');
        for (const key of keys) {
          const path = join('value.tier_base', key);
          tierKey(key, path, errors);
          integerValue(tierBase[key], path, 0, 1000000000, errors);
        }
        if (!hasOwn(tierBase, '0')) error(errors, 'value.tier_base.0', 'is required');
      }

      const attrWeight = objectField(value, 'attr_weight', 'value.attr_weight', errors);
      if (attrWeight) numberMap(attrWeight, 'value.attr_weight', 0, 1000, errors);
      numberField(value, 'sell_factor', 'value.sell_factor', 0, 1, errors);
    }

    const curves = objectField(model, 'curves', 'curves', errors);
    if (curves) {
      onlyKeys(curves, ['income_per_hour', 'gold_hold'], 'curves', errors);
      for (const name of ['income_per_hour', 'gold_hold']) {
        const path = `curves.${name}`;
        const curve = objectField(curves, name, path, errors);
        if (curve) validateCurve(curve, path, errors);
      }
    }

    const shares = objectField(model, 'shares', 'shares', errors);
    if (shares) {
      onlyKeys(shares, ['faucets', 'sinks'], 'shares', errors);
      for (const name of ['faucets', 'sinks']) {
        const path = `shares.${name}`;
        const group = objectField(shares, name, path, errors);
        if (group) validateShareGroup(group, path, errors);
      }
    }

    integerField(model, 'tolerance_pct', 'tolerance_pct', 0, 100, errors);
    return { ok: errors.length === 0, errors };
  };

  const parseModel = (text) => {
    try {
      const value = JSON.parse(String(text ?? ''));
      return { ok: true, value, errors: [] };
    } catch {
      return { ok: false, value: null, errors: [{ path: 'model', message: 'invalid JSON' }] };
    }
  };

  /** Database JSON columns may already be decoded or may still be raw text. */
  const rowDocument = (row) => {
    if (!row || row.Doc === null || row.Doc === undefined || row.Doc === '') {
      return { value: null, raw: '', error: null };
    }
    if (typeof row.Doc !== 'string') {
      return { value: row.Doc, raw: JSON.stringify(row.Doc, null, 2), error: null };
    }
    const parsed = parseModel(row.Doc);
    if (!parsed.ok) return { value: null, raw: row.Doc, error: parsed.errors[0] };
    return {
      value: parsed.value,
      raw: row.Doc,
      error: parsed.value === null ? { path: 'model', message: 'must be an object' } : null,
    };
  };

  const nextVersion = (rows) => {
    const versions = (Array.isArray(rows) ? rows : [])
      .map((row) => Number(row?.Version))
      .filter((version) => Number.isSafeInteger(version) && version >= 0);
    return versions.length ? Math.max(...versions) + 1 : 1;
  };

  /** A valid starting point for the first version; it is never applied by itself. */
  const starterModel = (version = 1, note = 'Initial baseline') => ({
    meta: { version, name: `v${version}-baseline`, note },
    currency: { gold_item_id: 1 },
    value: {
      tier_map: { Currency: '0', Usable: '1', Equipment: '2', Module: '4' },
      tier_base: { 0: 7, 1: 60, 2: 370, 3: 1300, 4: 3300, 5: 80000 },
      attr_weight: { DMG: 1.0, HP: 0.8, MP: 0.6, Armor: 1.2 },
      sell_factor: 0.35,
    },
    curves: {
      income_per_hour: { level: [1, 10, 30, 60, 100], value: [120, 900, 4200, 15000, 40000] },
      gold_hold: { level: [1, 10, 30, 60, 100], value: [300, 2500, 20000, 90000, 300000] },
    },
    shares: {
      faucets: { quest: 0.35, sell: 0.35, auction: 0.10, other: 0.20 },
      sinks: { shop: 0.40, upgrade: 0.25, craft: 0.20, death: 0.15 },
    },
    tolerance_pct: 15,
  });

  const median = (values) => {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const middle = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
  };

  /**
   * Median InitialPrice per tier. The schema maps an unknown group to tier 0;
   * keep a separate count so the report can mark those items as unmapped.
   */
  const baselineByTier = (items, model) => {
    const buckets = new Map();
    const canonicalTier = (tier) => {
      const text = String(tier);
      const number = Number(text);
      return /^\d{1,16}$/.test(text) && Number.isSafeInteger(number) && number <= MAX_TIER
        ? String(number) : text;
    };
    const bucket = (tier) => {
      const key = canonicalTier(tier);
      if (!buckets.has(key)) buckets.set(key, { prices: [], unmapped: 0 });
      return buckets.get(key);
    };
    const tierBase = model?.value?.tier_base;
    if (isObject(tierBase)) {
      for (const tier of Object.keys(tierBase)) bucket(tier);
    }
    const tierMap = isObject(model?.value?.tier_map) ? model.value.tier_map : {};
    for (const item of Array.isArray(items) ? items : []) {
      const rawPrice = item?.InitialPrice;
      if (rawPrice === null || rawPrice === undefined || rawPrice === '') continue;
      const price = Number(rawPrice);
      if (!Number.isFinite(price)) continue;
      const group = String(item?.Group ?? '');
      const isMapped = hasOwn(tierMap, group);
      // The model schema deliberately falls back to tier 0 for unknown groups.
      const tier = isMapped ? canonicalTier(tierMap[group]) : '0';
      const entry = bucket(tier);
      entry.prices.push(price);
      if (!isMapped) entry.unmapped += 1;
    }
    return [...buckets.entries()].map(([tier, entry]) => ({
      tier,
      count: entry.prices.length,
      unmapped: entry.unmapped,
      median: median(entry.prices),
    })).sort((a, b) => {
      const left = Number(a.tier);
      const right = Number(b.tier);
      if (Number.isFinite(left) && Number.isFinite(right) && left !== right) return left - right;
      if (Number.isFinite(left) !== Number.isFinite(right)) return Number.isFinite(left) ? -1 : 1;
      return a.tier.localeCompare(b.tier);
    });
  };

  namespace.EconomyModel = {
    validateModel,
    parseModel,
    rowDocument,
    nextVersion,
    starterModel,
    median,
    baselineByTier,
  };
})();

/**
 * editor-core/maps/map-themes.js — model of map appearance themes.
 *
 * A theme is a plain object stored by `api/map-theme.php`:
 *   { id, name, description, images: [{ name, file, data? }], rules: [ ... ] }
 *
 * A rule touches visual layers only:
   *   { type?: 'tiles' | 'quads', group?: string, layer?: string,
   *     layerOrdinal?: number (exact visual layer item ordinal),
   *     image?: string, color?: [r,g,b,a],
 *     parallaxX?, parallaxY?, offsetX?, offsetY?: integer }
 *
 * The module holds the data helpers (normalization, validation, colour
 * conversion, form <-> payload mapping). Network and DOM live in the page.
 */
(() => {
  const namespace = (window.EditorCore = window.EditorCore || {});
  if (namespace.MapThemes) return;

  const API = 'api/map-theme.php';
  const ID_RE = /^[a-z0-9][a-z0-9_-]{0,40}$/;
  const NAME_RE = /^[A-Za-z0-9_.-]{1,48}$/;
  const FILE_RE = /^[a-z0-9][a-z0-9_.-]{0,63}\.png$/;
  const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
  const MAX_IMAGES = 32;
  const MAX_RULES = 64;
  const RULE_KEYS = ['name', 'type', 'group', 'layer', 'layerOrdinal', 'image', 'color', 'quadColors', 'quadColorsMode', 'parallaxX', 'parallaxY', 'offsetX', 'offsetY'];

  const str = (value) => String(value ?? '').trim();

  const hexToRgb = (hex) => {
    const raw = str(hex);
    if (!HEX_RE.test(raw)) return null;
    let digits = raw.slice(1);
    if (digits.length === 3) digits = digits.split('').map((ch) => ch + ch).join('');
    return [
      parseInt(digits.slice(0, 2), 16),
      parseInt(digits.slice(2, 4), 16),
      parseInt(digits.slice(4, 6), 16),
    ];
  };

  const rgbToHex = (rgb) => {
    const list = Array.isArray(rgb) ? rgb : [255, 255, 255];
    const byte = (value) => Math.max(0, Math.min(255, Math.round(Number(value) || 0)));
    return `#${[0, 1, 2].map((i) => byte(list[i]).toString(16).padStart(2, '0')).join('')}`;
  };

  const intOrNull = (value) => {
    if (value === '' || value === null || value === undefined) return null;
    const number = Number(value);
    return Number.isFinite(number) ? Math.round(number) : null;
  };

  const emptyTheme = () => ({ id: '', name: '', description: '', images: [], rules: [], plugins: [] });

  /** Empty rule form state: wildcards are stored as empty strings. */
  const emptyRule = () => ({
    name: '', type: '', group: '', layer: '', layerOrdinal: null, image: '',
    useColor: false, color: '#ffffff', alpha: 255,
    useQuadColors: false, quadColors: ['#ffffff', '#ffffff', '#ffffff', '#ffffff'], quadColorsMode: 'tint',
    parallaxX: '', parallaxY: '', offsetX: '', offsetY: '',
  });

  /** Theme (server model) → rule form row. */
  const ruleToForm = (rule) => {
    const out = emptyRule();
    if (!rule || typeof rule !== 'object') return out;
    if (typeof rule.name === 'string') out.name = str(rule.name).slice(0, 80);
    if (rule.type === 'tiles' || rule.type === 'quads') out.type = rule.type;
    if (typeof rule.group === 'string' && rule.group !== '*') out.group = rule.group;
    if (typeof rule.layer === 'string' && rule.layer !== '*') out.layer = rule.layer;
    const layerOrdinal = intOrNull(rule.layerOrdinal);
    if (layerOrdinal !== null && layerOrdinal >= 0) out.layerOrdinal = layerOrdinal;
    if (typeof rule.image === 'string') out.image = rule.image;
    if (Array.isArray(rule.quadColors) && rule.quadColors.length === 4) {
      out.useQuadColors = true;
      out.quadColors = rule.quadColors.map((color) => rgbToHex(color));
      out.quadColorsMode = rule.quadColorsMode === 'replace' ? 'replace' : 'tint';
    }
    if (Array.isArray(rule.color)) {
      out.useColor = true;
      out.color = rgbToHex(rule.color.slice(0, 3));
      const alpha = intOrNull(rule.color[3]);
      out.alpha = alpha === null ? 255 : Math.max(0, Math.min(255, alpha));
    }
    for (const key of ['parallaxX', 'parallaxY', 'offsetX', 'offsetY']) {
      const value = intOrNull(rule[key]);
      out[key] = value === null ? '' : String(value);
    }
    return out;
  };

  /** Rule form row → theme rule (only changed, meaningful fields). */
  const formToRule = (form) => {
    const out = {};
    if (str(form?.name)) out.name = str(form.name).slice(0, 80);
    if (form?.type === 'tiles' || form?.type === 'quads') out.type = form.type;
    const group = str(form?.group);
    if (group && group !== '*') out.group = group;
    const layer = str(form?.layer);
    if (layer && layer !== '*') out.layer = layer;
    const layerOrdinal = intOrNull(form?.layerOrdinal);
    if (layerOrdinal !== null && layerOrdinal >= 0) out.layerOrdinal = layerOrdinal;
    const image = str(form?.image);
    if (image) out.image = image;
    if (form?.useQuadColors && Array.isArray(form.quadColors) && form.quadColors.length === 4) {
      out.quadColors = form.quadColors.map((hex) => [...(hexToRgb(hex) || [255, 255, 255]), 255]);
      out.quadColorsMode = form.quadColorsMode === 'replace' ? 'replace' : 'tint';
    }
    if (form?.useColor) {
      const rgb = hexToRgb(form.color) || [255, 255, 255];
      const alpha = intOrNull(form.alpha);
      out.color = [...rgb, alpha === null ? 255 : Math.max(0, Math.min(255, alpha))];
    }
    for (const key of ['parallaxX', 'parallaxY', 'offsetX', 'offsetY']) {
      const value = intOrNull(form?.[key]);
      if (value !== null) out[key] = value;
    }
    return out;
  };

  const ruleIsEmpty = (rule) => !rule || !Object.keys(rule).some((key) => key !== 'name' && key !== 'quadColorsMode');

  /** Normalize a theme for saving: trims strings, drops unknown / empty parts. */
  const normalizeTheme = (input) => {
    const source = input && typeof input === 'object' ? input : {};
    const images = Array.isArray(source.images) ? source.images : [];
    const rules = Array.isArray(source.rules) ? source.rules : [];
    const theme = {
      id: str(source.id).toLowerCase(),
      name: str(source.name),
      description: str(source.description),
      images: images
        .map((entry) => ({
          name: str(entry?.name),
          file: str(entry?.file).toLowerCase(),
          ...(typeof entry?.data === 'string' && entry.data ? { data: entry.data } : {}),
        }))
        .filter((entry) => entry.name || entry.file),
      plugins: (Array.isArray(source.plugins) ? source.plugins : []).filter((plugin) => plugin && typeof plugin === 'object').map((plugin) => ({
        id: str(plugin.id).toLowerCase(),
        position: ['top', 'bottom', 'above', 'below'].includes(plugin.position) ? plugin.position : 'bottom',
        layerOrdinal: ['above', 'below'].includes(plugin.position) && Number.isSafeInteger(Number(plugin.layerOrdinal)) && Number(plugin.layerOrdinal) >= 0 ? Number(plugin.layerOrdinal) : null,
      })).filter((plugin) => ID_RE.test(plugin.id)),
      rules: rules
        .map((rule) => {
          if (!rule || typeof rule !== 'object') return null;
          const clean = {};
          for (const key of RULE_KEYS) {
            if (key in rule && rule[key] !== undefined && rule[key] !== null && rule[key] !== '') clean[key] = rule[key];
          }
          return ruleIsEmpty(clean) ? null : clean;
        })
        .filter(Boolean),
    };
    return theme;
  };

  /** Returns an English error message, or '' when the theme can be saved. */
  const validateTheme = (theme) => {
    const value = normalizeTheme(theme);
    if (!ID_RE.test(value.id)) return 'Theme ID: lowercase Latin letters, digits, "_" and "-", up to 41 characters.';
    if (!value.name) return 'Enter a theme name.';
    if (value.name.length > 80) return 'The theme name is too long (up to 80 characters).';
    if (value.description.length > 500) return 'The theme description is too long (up to 500 characters).';
    if (value.images.length > MAX_IMAGES) return 'A theme can hold up to 32 textures.';
    if (value.rules.length > MAX_RULES) return 'A theme can hold up to 64 rules.';
    if (value.plugins.length > 32) return 'A theme can hold up to 32 template plugins.';
    if (value.plugins.some((plugin) => !['top', 'bottom', 'above', 'below'].includes(plugin.position) || (['above', 'below'].includes(plugin.position) && (!Number.isSafeInteger(plugin.layerOrdinal) || plugin.layerOrdinal < 0)))) return 'Each template plugin needs a valid insertion position.';
    const names = new Set();
    const files = new Set();
    for (const image of value.images) {
      if (!NAME_RE.test(image.name)) return 'Texture name: Latin letters, digits, "_", "." and "-", up to 48 characters.';
      if (!FILE_RE.test(image.file)) return 'Texture file: lowercase Latin letters, digits, "_", "." and "-", ending with .png.';
      const nameKey = image.name.toLowerCase();
      const fileKey = image.file.toLowerCase();
      if (names.has(nameKey)) return 'Each texture name must be unique.';
      if (files.has(fileKey)) return 'Each texture file must be unique.';
      names.add(nameKey);
      files.add(fileKey);
    }
    for (const rule of value.rules) {
      if ((rule.name || '').length > 80) return 'Rule names must be 80 characters or fewer.';
      if (ruleIsEmpty(rule)) return 'Each rule needs at least one visual setting.';
      if (rule.type !== undefined && rule.type !== 'tiles' && rule.type !== 'quads') return 'Rule layer type must be tiles or quads.';
      if (rule.layerOrdinal !== undefined && (!Number.isSafeInteger(Number(rule.layerOrdinal)) || Number(rule.layerOrdinal) < 0)) return 'Rule layer order must be a non-negative integer.';
      if (rule.image !== undefined && !NAMES_FOR_RULES(rule.image)) return 'Rule references an invalid texture name.';
      if (rule.quadColors !== undefined && (!Array.isArray(rule.quadColors) || rule.quadColors.length !== 4
        || rule.quadColors.some((color) => !Array.isArray(color) || color.length !== 4
          || color.some((part) => !Number.isInteger(Number(part)) || Number(part) < 0 || Number(part) > 255)))) {
        return 'Quad vertex colors must contain four RGBA values.';
      }
      if (rule.quadColorsMode !== undefined && rule.quadColorsMode !== 'tint' && rule.quadColorsMode !== 'replace') {
        return 'Quad color mode must be tint or replace.';
      }
      if (rule.color !== undefined) {
        if (!Array.isArray(rule.color) || rule.color.length !== 4
          || rule.color.some((part) => !Number.isInteger(Number(part)) || Number(part) < 0 || Number(part) > 255)) {
          return 'Rule colour must be four components from 0 to 255.';
        }
      }
      for (const key of ['parallaxX', 'parallaxY']) {
        if (rule[key] !== undefined && (!Number.isInteger(Number(rule[key])) || Math.abs(Number(rule[key])) > 1000)) {
          return 'Rule parallax must be an integer from -1000 to 1000.';
        }
      }
      for (const key of ['offsetX', 'offsetY']) {
        if (rule[key] !== undefined && (!Number.isInteger(Number(rule[key])) || Math.abs(Number(rule[key])) > 100000)) {
          return 'Rule offset must be an integer from -100000 to 100000.';
        }
      }
    }
    return '';
  };

  const NAMES_FOR_RULES = (value) => NAME_RE.test(str(value));

  /** Form state of a rule (from DOM) → theme rule; kept separate for tests. */
  const formToTheme = (state) => normalizeTheme({
    id: state.id,
    name: state.name,
    description: state.description,
    images: state.images,
    rules: (state.rules || []).map(formToRule),
    plugins: state.plugins || [],
  });

  /** Suggest a PNG file name for a texture name: "bg_snow" → "bg_snow.png". */
  const fileForName = (name) => {
    const clean = str(name).toLowerCase().replace(/[^a-z0-9_.-]+/g, '_').replace(/^[^a-z0-9]+/, '').slice(0, 56);
    if (!clean) return '';
    return `${clean.replace(/\.png$/, '')}.png`;
  };

  /** Compact description of a change returned by the API (for the log list). */
  const changeText = (change, t) => {
    if (!change || typeof change !== 'object') return '';
    const where = [change.group, change.layer].filter(Boolean).join(' / ');
    const from = (value) => (value === null || value === undefined || value === '' ? '—' : String(value));
    if (change.kind === 'image.replace') {
      return t('Texture {0}: {1} → {2}', [change.image, from(change.from?.width ? `${change.from.width}×${change.from.height}` : ''), `${change.to?.width}×${change.to?.height}`]);
    }
    if (change.kind === 'image.add') return t('Texture {0} added ({1}×{2})', [change.image, change.to?.width, change.to?.height]);
    if (change.kind === 'group.parallax') return t('Parallax {0}: {1}, {2} → {3}, {4}', [where, change.from?.x, change.from?.y, change.to?.x, change.to?.y]);
    if (change.kind === 'group.offset') return t('Offset {0}: {1}, {2} → {3}, {4}', [where, change.from?.x, change.from?.y, change.to?.x, change.to?.y]);
    if (change.kind === 'layer.image') return t('Layer {0}: texture {1} → {2}', [where, from(change.from), from(change.to)]);
    if (change.kind === 'layer.color') return t('Layer {0}: colour {1} → {2}', [where, from(change.from), from(change.to)]);
    if (change.kind === 'layer.tint') return t('Layer {0}: tint {1}', [where, from(change.to)]);
    if (change.kind === 'layer.quad_colors') return t('Layer {0}: four quad vertex colors updated', [where]);
    if (change.kind === 'layer.quad_tint') return t('Layer {0}: four quad vertex colors tinted', [where]);
    if (change.kind === 'layers.excluded') return t('Removed {0} excluded visual layers.', [change.count]);
    if (change.kind === 'animations.excluded') {
      const names = Array.isArray(change.names) && change.names.length ? change.names.join(', ') : '';
      return names
        ? t('Removed {0} excluded animations: {1}.', [change.count, names])
        : t('Removed {0} excluded animations.', [change.count]);
    }
    if (change.kind === 'color_env.cleared') return t('Colour animation cleared on {0} quads.', [change.count]);
    return String(change.kind || '');
  };

  namespace.MapThemes = {
    API,
    ID_RE,
    NAME_RE,
    FILE_RE,
    MAX_IMAGES,
    MAX_RULES,
    RULE_KEYS,
    emptyTheme,
    emptyRule,
    ruleToForm,
    formToRule,
    ruleIsEmpty,
    normalizeTheme,
    validateTheme,
    formToTheme,
    fileForName,
    hexToRgb,
    rgbToHex,
    intOrNull,
    changeText,
  };
})();

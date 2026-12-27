/**
 * editor-core/maps/map-templates.js — model of server-stored map templates.
 *
 * A template is a server-stored snapshot of a world's map (see
 * api/map-template.php). It can be applied to another world's map in the theme
 * editor, choosing where its layers are inserted: on top of or under the
 * existing layer stack, or right above/below a selected layer.
 *
 * The module holds the data helpers (normalization, position labels, insertion
 * descriptions, stats formatting). Network and DOM live in the page.
 */
(() => {
  const namespace = (window.EditorCore = window.EditorCore || {});
  if (namespace.MapTemplates) return;

  const API = 'api/map-template.php';
  const POSITIONS = ['top', 'bottom', 'above', 'below'];
  const NAME_MAX = 80;
  const DESCRIPTION_MAX = 500;

  /** True when the insertion point needs a specific layer anchor. */
  const needsLayer = (position) => position === 'above' || position === 'below';

  const str = (value) => String(value ?? '').trim();

  /** Server list item → view-safe template. */
  const normalizeTemplate = (item) => {
    const source = item && typeof item === 'object' ? item : {};
    const stats = source.stats && typeof source.stats === 'object' ? source.stats : null;
    const num = (value) => {
      const n = Number(value);
      return Number.isFinite(n) && n >= 0 ? Math.round(n) : 0;
    };
    return {
      id: str(source.id).slice(0, 41),
      name: str(source.name).slice(0, NAME_MAX),
      description: str(source.description).slice(0, DESCRIPTION_MAX),
      image: str(source.image),
      sourceWorldId: Number.isInteger(Number(source.sourceWorldId)) && Number(source.sourceWorldId) >= 0
        ? Number(source.sourceWorldId) : null,
      sourceMap: str(source.sourceMap).slice(0, 256),
      createdAt: str(source.createdAt),
      updatedAt: str(source.updatedAt),
      thumbnail: Boolean(source.thumbnail),
      stats: stats ? {
        images: num(stats.images),
        embeddedImages: num(stats.embeddedImages),
        layers: num(stats.layers),
        visualLayers: num(stats.visualLayers),
        groups: num(stats.groups),
        envelopes: num(stats.envelopes),
        envpointsItems: num(stats.envpointsItems),
        points: num(stats.points),
        sounds: num(stats.sounds),
        extendedItems: num(stats.extendedItems),
        rawBlocks: num(stats.rawBlocks),
      } : null,
    };
  };

  /** Human label for an insert position. `t` = page translator. */
  const positionLabel = (position, t) => {
    const tr = typeof t === 'function' ? t : (v) => v;
    switch (position) {
      case 'top': return tr('Top of the layer stack');
      case 'bottom': return tr('Bottom of the layer stack');
      case 'above': return tr('Above a selected layer');
      case 'below': return tr('Below a selected layer');
      default: return str(position);
    }
  };

  /** Human label for one layer of the target map (insertion picker). */
  const layerLabel = (layer, index, t) => {
    const tr = typeof t === 'function' ? t : (v) => v;
    const ordinal = Number.isInteger(Number(layer?.ordinal)) ? Number(layer.ordinal) : index;
    const kind = str(layer?.kind) || 'layer';
    const name = str(layer?.name).slice(0, 60);
    const visual = layer?.isVisual !== false;
    const mark = visual ? '' : ` ${tr('(not visual)')}`;
    const label = `L${ordinal + 1} · ${kind}${name ? ` — ${name}` : ''}${mark}`;
    return label;
  };

  /** One-line description of the planned insertion. */
  const insertionDescription = (position, layer, t) => {
    const tr = typeof t === 'function' ? t : (v) => v;
    if (position === 'top') return tr('New layers on top of the stack');
    if (position === 'bottom') return tr('New layers below the stack');
    const label = layer ? layerLabel(layer, layer.ordinal ?? 0, t) : tr('no layer selected');
    if (position === 'above') return `${tr('Above')} ${label}`;
    if (position === 'below') return `${tr('Below')} ${label}`;
    return tr('Unspecified insertion point');
  };

  /** Compact stats line for the preview pane. */
  const statsText = (stats, t) => {
    const tr = typeof t === 'function' ? t : (v) => v;
    if (!stats) return '';
    const parts = [];
    if (stats.visualLayers > 0) parts.push(`${stats.visualLayers} ${tr('visual layers')}`);
    if (stats.groups > 0) parts.push(`${stats.groups} ${tr('groups')}`);
    // External (mapres) images import too, so the preview counts them all.
    const textures = Number(stats.images) || Number(stats.embeddedImages) || 0;
    if (textures > 0) parts.push(`${textures} ${tr('textures')}`);
    if (stats.envelopes > 0) parts.push(`${stats.envelopes} ${tr('animations')}`);
    if (stats.points > 0) parts.push(tr('{0} points', [stats.points]));
    if (stats.extendedItems > 0) parts.push(`${stats.extendedItems} ${tr('extended items')}`);
    if (stats.sounds > 0) parts.push(tr('{0} sound layers skipped', [stats.sounds]));
    return parts.join(' · ');
  };

  /** True when a template list item is viewable. */
  const isViewable = (item) => {
    const t = normalizeTemplate(item);
    return t.id !== '' && t.name !== '';
  };

  namespace.MapTemplates = {
    API,
    POSITIONS,
    NAME_MAX,
    DESCRIPTION_MAX,
    needsLayer,
    normalizeTemplate,
    positionLabel,
    layerLabel,
    insertionDescription,
    statsText,
    isViewable,
  };
})();

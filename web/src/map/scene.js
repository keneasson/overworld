import { buildTree } from '../model/tree.js';
import { computeLayout } from './layout.js';
import { behaviourHouses, lotsOf } from './houses.js';
import { resolveSite } from './places.js';
import { drawMap, fitScale } from './renderer.js';

/** Tree + geometry. Geometry is reused when only text changed, so the map never jumps. `report`: the latest coverage report (#21). */
/**
 * `layoutFor(sig)`, when given, hands over land worked out elsewhere (MAP-06: beside the page, in a worker) instead of
 * working it out here; while it has none yet, the scene is only `{ pending: sig }`, and the page keeps the map it has.
 */
export function buildScene(nodes, projectId, prev, projection = 'site', report = null, { layoutFor } = {}) {
  const tree = buildTree(nodes, undefined, { report });
  if (!tree) return null;
  const site = projection === 'site' ? resolveSite(tree) : null;
  // Anything that moves land: structure, size, and (in the Site projection) where things sit.
  const where = (n) => (site ? `:${site.places.get(n.id)}:${site.continents.get(n.id)?.surface ?? ''}${site.continents.get(n.id)?.own ? '!' : ''}` : '');
  // Each behaviour an issue lists is a house on its block (MARK-16): adding, removing or moving one moves land too.
  const houses = behaviourHouses(tree);
  const sig = `${projection}|${tree.list.map((n) => `${n.id}:${n.parent?.id ?? ''}:${n.stats.raw.toFixed(2)}${where(n)}:${n.behaviourRows.map((b) => b.id).join(',')}`).join('|')}`;
  const reuse = prev && prev.sig === sig && prev.projectId === projectId;
  const layout = reuse ? prev.layout : layoutFor ? layoutFor(sig) : computeLayout(tree, projectId, { projection, site, houses });
  if (!layout) return { pending: sig };
  // The smallest place on the map, houses included: zoom goes on until it fills the screen, however deep it is (PLACE-02).
  let minLeafSize = Infinity;
  for (const g of layout.geo.values()) minLeafSize = Math.min(minLeafSize, g.size);
  return {
    tree,
    houses,
    /** What stands inside a place on the map: its child issues and its behaviours' houses, in their order. */
    kidsOf: (n) => lotsOf(n, houses).lots,
    /** The item or house with this id. */
    nodeOf: (id) => tree.byId.get(id) ?? houses.byId.get(id) ?? null,
    layout,
    geo: layout.geo,
    land: layout.land,
    world: layout.world,
    notes: layout.notes,
    projection,
    site,
    sig,
    projectId,
    minLeafSize,
    coastPath: reuse ? prev.coastPath : undefined,
  };
}

/** Small preview images of the whole map under each lens (for the layer picker). */
export function renderThumbnail(scene, lens, w = 132, h = 88) {
  const canvas = document.createElement('canvas');
  const dpr = 2;
  canvas.width = w * dpr;
  canvas.height = h * dpr;
  const k = fitScale(w, h, scene.world) * 0.9 * 1.25;
  const { cx, cy } = scene.world;
  drawMap(canvas.getContext('2d'), scene, { x: w / 2 - cx * k, y: h / 2 - cy * k, k, width: w, height: h, dpr }, { lens, thumbnail: true, T: { vmin: h, yld: 400, sub: 34 } });
  return canvas.toDataURL('image/png');
}

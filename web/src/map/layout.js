// The map: every item is a place, and its places hold what it holds (#104).
//
// The land comes first: a fine mesh of irregular cells with height and rivers (world.js, PLACE-25). Each of the project's
// parts rises from the sea as a continent, and every place grows over its parent's cells from a seed beside the item
// before it, taking the cheapest ground first (PLACE-21). So places interlock like real land, every border shared by the
// places either side of it, and each place holds as many cells as it promises (size.js): what its items leave is its
// open land, the room it grows into (PLACE-02, PLACE-24). A block's lots are cut from it the same way, a house to a lot.
//
// It is deterministic (PLACE-15): the mesh and noise come from coordinates, not a random stream, and items grow in a fixed
// order (behaviours by ID, issues by number), so the same project always gets the same map.
//
// Returns geometry for every place ({ poly, rings, bbox, area, size, label, labelR, kind }), houses included, the land's
// coasts, its rivers and the world bounds.

import { polygonArea } from 'd3';
import polylabel from 'polylabel';
import { bounds, ensureOrientation } from './geometry.js';
import { behaviourHouses, isHouse, lotsOf } from './houses.js';
import { placeSizes } from './size.js';
import { World, makeMesh, outline, riverReaches } from './world.js';

export const PROJECTIONS = [{ id: 'site', name: 'Places', blurb: 'Every item is a place sized by what it holds, with open land where there is more to define.' }];

/** The geometry key of an issue's open land. Open land is now the ground between a place's items; nothing is stored under it. */
export const parkId = (n) => `${n.id}:park`;

// A cell's side in world units, and how many cells a house's lot takes.
const STEP = 10, LOT = 3;
// The share of the world that is sea.
const SEA = 0.7;

export function computeLayout(tree, projectId, { houses = behaviourHouses(tree) } = {}) {
  const sizes = placeSizes(tree, houses);
  const order = orderOf();
  const root = tree.root;
  // How many cells each place needs, from the leaves up: what it promises, and never less than its items with room between.
  const need = new Map();
  const kidsOf = (n) => order(lotsOf(n, houses).lots);
  const measure = (n) => {
    const kids = kidsOf(n), s = sizes.get(n.id);
    if (!kids.length) return need.set(n.id, isHouse(n) ? LOT : Math.max(LOT * 2, Math.round(LOT * s.expected * 1.1))).get(n.id);
    const block = lotsOf(n, houses).block;
    let sum = 0;
    for (const c of kids) sum += measure(c);
    return need.set(n.id, Math.max(Math.round(LOT * s.expected * (block ? 1.15 : 1.2)), Math.ceil(sum * (block ? 1.2 : 1.25)) + (block ? 1 : 2))).get(n.id);
  };
  measure(root);
  // The project's parts are its continents; a project with none is one land of its own.
  const continents = kidsOf(root).length ? kidsOf(root) : [root];
  const landCells = continents.reduce((t, c) => t + need.get(c.id), 0);
  // Sea enough for every island and the strip round it, whatever their sizes.
  const room = continents.reduce((t, c) => t + Math.PI * roomOf(need.get(c.id)) ** 2, 0);
  const mesh = makeMesh({ cells: Math.max(64, Math.round(landCells / (1 - SEA)), Math.round(room * 1.6)), step: STEP, seed: String(projectId ?? 'world') });
  const world = new World(mesh);
  const grow = (n, parentId) => {
    world.create(n.id, parentId, isHouse(n) ? 'lot' : 'place', need.get(n.id));
    for (const c of kidsOf(n)) grow(c, n.id);
  };
  // The biggest continent rises in the middle of the sea, and each smaller one beside the land already risen, as close to
  // the middle as leaves a strip of sea round it.
  // The rest follow in item order, so one that grows doesn't change where the others rise.
  const main = continents.reduce((a, c) => (need.get(c.id) > need.get(a.id) ? c : a), continents[0]);
  const byNeed = [main, ...continents.filter((c) => c !== main)];
  for (const c of byNeed) {
    world.create(c.id, 'world', 'continent', need.get(c.id), seedFor(world, mesh, need.get(c.id)));
    for (const kid of kidsOf(c)) grow(kid, c.id);
  }

  const geo = new Map();
  const shape = (n, cells, fallback) => {
    const loops = cells?.size ? outline(mesh, cells, isHouse(n) ? 1 : 3) : [];
    if (!loops.length) {
      // No room was left for it (rare): a small patch where its parent stands, so it can still be found.
      const [cx, cy] = fallback, r = STEP * 0.4;
      loops.push([0, 1, 2, 3, 4, 5].map((i) => [cx + r * Math.cos((i * Math.PI) / 3), cy + r * Math.sin((i * Math.PI) / 3)]));
    }
    const g = describe(ensureOrientation(loops[0]));
    // Its land in all its pieces, less any holes: an outline's holes run the other way round, so they subtract.
    g.area = Math.abs(loops.reduce((t, l) => t + polygonArea(l), 0)) || g.area;
    g.rings = loops.map((l) => (loops.length > 1 && Math.sign(polygonArea(l)) !== Math.sign(polygonArea(loops[0])) ? l : ensureOrientation(l)));
    return g;
  };
  const visit = (n, at) => {
    const p = world.by.get(n.id);
    const s = sizes.get(n.id);
    const g = n === root && continents[0] !== root ? rootShape(continents.map((c) => world.by.get(c.id)), mesh) : shape(n, p?.cells, at);
    g.kind = s.kind;
    g.open = s.open;
    geo.set(n.id, g);
    const kids = kidsOf(n);
    for (const c of kids) visit(c, g.label);
    // A house's size is how wide the narrowest lot on its block is across its middle: lots are cut from the land and
    // seldom square, and a house's name and building must fit inside its lot before they show, never reaching over the
    // lot next door. Every house on a block shares it, so a street's houses appear together (MARK-16).
    const lots = kids.filter(isHouse).map((c) => geo.get(c.id));
    if (lots.length) {
      const widths = lots.map((q) => q.labelR * 2).sort((a, b) => a - b);
      const width = Math.max(widths[0], widths[Math.floor(widths.length / 2)] * 0.7);
      for (const q of lots) q.size = Math.min(q.size, width);
    }
    // Every house is built the same size, facing the same way, so a block's houses read as a street (MARK-16).
    if (n.issue) g.footprint = [STEP * 0.42, STEP * 0.42 * 0.6];
    // Its open land: the place with its items cut out, for what lies on the ground between them (fog, PLACE-02).
    if (kids.length) g.openLand = { rings: [...g.rings, ...kids.flatMap((c) => geo.get(c.id).rings.map((r) => r.slice().reverse()))], bbox: g.bbox, size: g.size, area: g.area };
  };
  visit(root, [0, 0]);
  const rootG = geo.get(root.id);
  const land = rootG.rings;
  const { x0, y0, x1, y1 } = mesh;
  return { geo, land, rivers: riverReaches(mesh, world.own), short: world.short, notes: [], projection: 'site', world: { x0, y0, x1, y1, cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w: x1 - x0, h: y1 - y0 } };
}

/**
 * How far from its seed, in cells, a continent of `want` cells needs open sea: in steps of four cells, so a continent
 * that grows a little rises where it did and moves nothing round it (PLACE-15).
 */
const roomOf = (want) => Math.ceil((Math.sqrt(want / Math.PI) * 1.15 + 3) / 4) * 4;

/** Where a continent of `want` cells rises: clear of the land already there and the world's edge, nearest the middle. */
function seedFor(world, mesh, want) {
  const r = roomOf(want);
  // Steps from every sea cell to the nearest land.
  const far = new Float32Array(mesh.N).fill(Infinity), q = [];
  for (let c = 0; c < mesh.N; c++) if (world.own[c] !== 0) (far[c] = 0), q.push(c);
  for (let i = 0; i < q.length; i++) for (const n of mesh.nbrs[q[i]]) if (far[n] === Infinity) (far[n] = far[q[i]] + 1), q.push(n);
  const [cx, cy] = [0, 0];
  let best = -1, bs = Infinity, fallback = -1, fb = -1;
  for (let c = 0; c < mesh.N; c++) {
    const [x, y] = mesh.pts[c];
    const edge = Math.min(x - mesh.x0, y - mesh.y0, mesh.x1 - x, mesh.y1 - y) / mesh.step;
    const room = Math.min(far[c], edge);
    if (room > fb) [fb, fallback] = [room, c];
    if (room < r) continue;
    const d = Math.hypot(x - cx, (y - cy) * 1.4);
    if (d < bs) [bs, best] = [d, c];
  }
  return best >= 0 ? best : fallback;
}

/** The project as a whole: every continent's coast, named at the biggest. */
function rootShape(parts, mesh) {
  const rings = parts.flatMap((p) => outline(mesh, p.cells, 3)).map(ensureOrientation);
  rings.sort((a, b) => Math.abs(polygonArea(b)) - Math.abs(polygonArea(a)));
  const g = describe(rings[0]);
  g.rings = rings;
  g.bbox = bounds(rings.flat());
  g.area = rings.reduce((t, r) => t + Math.abs(polygonArea(r)), 0);
  g.size = Math.sqrt(g.area);
  return g;
}

// ---------- order: where each item stands among its neighbours ----------

const BEHAVIOUR_ID = /^([A-Z][A-Z0-9]*)-(\d+)\b/;
const ISSUE = /^#(\d+)\b/;
/**
 * Items in the order they are placed: behaviours by ID, then issues by number, then everything else by when it was made.
 * Each item is placed beside those before it, so new ones (higher IDs and numbers) take ground at the edge.
 */
function orderOf() {
  const keyOf = (c) => {
    // A child issue stands where the first behaviour it holds stood, so a behaviour that grows into an issue keeps its spot (PLACE-09).
    const b = (c.behaviour ?? c.behaviourRows?.[0]?.id ?? '').match(BEHAVIOUR_ID) ?? String(c.title ?? '').match(BEHAVIOUR_ID);
    if (b) return [0, b[1], Number(b[2])];
    const i = String(c.title ?? '').match(ISSUE);
    if (i) return [1, '', Number(i[1])];
    return [2, `${c.createdAt ?? ''}|${c.title ?? ''}`, c.id];
  };
  const cmp = (a, b) => a[0] - b[0] || (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0) || (a[2] < b[2] ? -1 : a[2] > b[2] ? 1 : 0);
  return (lots) => lots.map((c) => ({ c, k: keyOf(c) })).sort((a, b) => cmp(a.k, b.k)).map((x) => x.c);
}

function describe(poly) {
  const area = Math.abs(polygonArea(poly));
  const size = Math.sqrt(area);
  const p = polylabel([poly], Math.max(size / 60, 0.01));
  return { poly, area, size, bbox: bounds(poly), label: [p[0], p[1]], labelR: p.distance };
}

// The land as a fine mesh of small irregular cells, terrain first, and places grown over it (#104 PLACE-21, PLACE-25).
//
// What world-building games and map generators do (Red Blob's polygon maps and mapgen4, Azgaar's generator): the land is
// a Voronoi mesh, its height and rivers are made before anything stands on it, and places spread over the cells from a
// seed, taking the cheapest ground first, where crossing a river or climbing costs more. So borders follow the land and
// every border is shared by the places on either side: no boxes under a warp, no blobs with gaps between them.
//
// A place takes only cells that touch its own and keeps them, and holds as many as it promises (size.js): what its items
// don't take is its open land, the room it grows into (PLACE-02, PLACE-24). The lots in a block are cut from it the same
// way, two cells to a house.
//
// Deterministic: the mesh comes from the lattice cell each point stands in and the noise from world coordinates, never a
// shared random stream, so a bigger world keeps the points it had and the same project always gets the same land.

import { Delaunay } from 'd3';

const hash = (s) => {
  let h = 2166136261;
  for (const c of String(s)) h = Math.imul(h ^ c.charCodeAt(0), 16777619);
  return (h >>> 0) / 4294967296;
};

// Smooth value noise, a few octaves, in world coordinates.
function noise(seed) {
  // Each lattice corner is hashed once and kept: the same values as hashing it every time, without building a string per
  // sample, which made laying out the map take seconds on a phone.
  const memo = new Map();
  const g = (x, y) => {
    const k = x * 1048576 + y;
    let v = memo.get(k);
    if (v === undefined) memo.set(k, (v = hash(`${seed}:${x}:${y}`)));
    return v;
  };
  const sm = (t) => t * t * (3 - 2 * t);
  const one = (x, y) => {
    const xi = Math.floor(x), yi = Math.floor(y), xf = sm(x - xi), yf = sm(y - yi);
    const a = g(xi, yi), b = g(xi + 1, yi), c = g(xi, yi + 1), d = g(xi + 1, yi + 1);
    return a + (b - a) * xf + (c - a) * yf + (a - b - c + d) * xf * yf;
  };
  return (x, y) => one(x, y) * 0.55 + one(x * 2.1 + 7, y * 2.1 + 3) * 0.28 + one(x * 4.3 + 1, y * 4.3 + 9) * 0.17;
}

// How many cells' water makes a river.
const RIVER = 28;

class Heap {
  constructor() {
    this.a = [];
  }
  push(k, v) {
    const a = this.a;
    a.push([k, v]);
    let i = a.length - 1;
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (a[p][0] <= a[i][0]) break;
      [a[p], a[i]] = [a[i], a[p]];
      i = p;
    }
  }
  pop() {
    const a = this.a, top = a[0], last = a.pop();
    if (a.length) {
      a[0] = last;
      let i = 0;
      for (;;) {
        const l = 2 * i + 1, r = l + 1;
        let m = i;
        if (l < a.length && a[l][0] < a[m][0]) m = l;
        if (r < a.length && a[r][0] < a[m][0]) m = r;
        if (m === i) break;
        [a[m], a[i]] = [a[i], a[m]];
        i = m;
      }
    }
    return top;
  }
  get size() {
    return this.a.length;
  }
}

/**
 * A mesh of about `cells` cells of side `step`, `aspect` wide to high. Each point is jittered by its own lattice cell's
 * hash and relaxed half a step towards its cell's middle, so cells are even without being a grid.
 */
export function makeMesh({ cells, step, aspect = 1.6, seed = 'world' }) {
  // A hex lattice (every other row shifted half a cell), so no border runs along a grid line.
  const rowH = step * 0.866;
  const cols = Math.max(4, Math.round(Math.sqrt(cells * aspect * 0.866))), rows = Math.max(4, Math.ceil(cells / cols));
  // Centred on the origin, so a bigger world grows on every side and keeps the points it had (PLACE-15).
  const i0 = -Math.floor(cols / 2), j0 = -Math.floor(rows / 2);
  const W = cols * step, H = rows * rowH, x0 = i0 * step, y0 = j0 * rowH, x1 = x0 + W, y1 = y0 + H;
  let pts = [];
  for (let j = j0; j < j0 + rows; j++)
    for (let i = i0; i < i0 + cols; i++)
      pts.push([(i + 0.25 + (((j % 2) + 2) % 2) * 0.5 + (hash(`${seed}x${i},${j}`) - 0.5) * 0.8) * step, (j + 0.5 + (hash(`${seed}y${i},${j}`) - 0.5) * 0.8) * rowH]);
  const box = [x0, y0, x1, y1];
  let vor = Delaunay.from(pts).voronoi(box);
  pts = pts.map((p, i) => {
    const c = vor.cellPolygon(i);
    if (!c) return p;
    let x = 0, y = 0;
    for (let k = 0; k < c.length - 1; k++) [x, y] = [x + c[k][0], y + c[k][1]];
    return [(p[0] + x / (c.length - 1)) / 2, (p[1] + y / (c.length - 1)) / 2];
  });
  vor = Delaunay.from(pts).voronoi(box);
  const N = pts.length, polys = new Array(N), nbrs = new Array(N);
  const nz = noise(seed), nz2 = noise(`${seed}:rough`), wx = noise(`${seed}:wx`), wy = noise(`${seed}:wy`);
  // Every corner is nudged by noise of where it stands (Red Blob's noisy edges), so a border wanders, and both places
  // either side of it get the same wander.
  const ws = 1 / (step * 2.5), wa = step * 0.45;
  const warp = ([x, y]) => (x <= x0 || y <= y0 || x >= x1 || y >= y1 ? [x, y] : [x + (wx(x * ws, y * ws) - 0.5) * 2 * wa, y + (wy(x * ws, y * ws) - 0.5) * 2 * wa]);
  for (let i = 0; i < N; i++) {
    polys[i] = vor.cellPolygon(i).slice(0, -1).map(warp);
    nbrs[i] = [...vor.neighbors(i)];
  }
  const sc = 1 / (step * 14);
  const height = Float32Array.from(pts, ([x, y]) => nz(x * sc, y * sc));
  const rough = Float32Array.from(pts, ([x, y]) => nz2(x * sc * 3, y * sc * 3));
  // Fine-grained unevenness, so a place's edge wanders between its big bends.
  const nz3 = noise(`${seed}:grain`);
  const grain = Float32Array.from(pts, ([x, y]) => nz3(x / (step * 3), y / (step * 3)));
  // Rivers come from the terrain alone (PLACE-25): every cell drains to its lowest neighbour, water piles up downhill, and
  // where enough has gathered it is a river, ending in the sea or a lake. Nothing built on the land moves them.
  const down = new Int32Array(N).fill(-1), flow = new Float32Array(N), river = new Uint8Array(N);
  for (let c = 0; c < N; c++) {
    let best = -1, bh = height[c];
    for (const n of nbrs[c]) if (height[n] < bh) [bh, best] = [height[n], n];
    down[c] = best;
  }
  const order = [...pts.keys()].sort((a, b) => height[b] - height[a] || a - b);
  for (const c of order) {
    flow[c] += 1;
    if (down[c] >= 0) flow[down[c]] += flow[c];
  }
  for (let c = 0; c < N; c++) if (flow[c] >= RIVER) river[c] = 1;
  return { W, H, x0, y0, x1, y1, N, step, pts, polys, nbrs, height, rough, grain, river, flow, down };
}

/**
 * The world's places, grown over the mesh. `create` makes a place inside its parent and grows it to `want` cells; a
 * continent (a child of the world) rises from the seed it is given, with a ragged coast and a strip of sea round it.
 */
export class World {
  constructor(mesh) {
    this.m = mesh;
    this.own = new Int32Array(mesh.N).fill(0);
    this.list = [{ id: 'world', idx: 0, kind: 'world', cells: new Set(mesh.pts.keys()), children: [], parent: null }];
    this.by = new Map([['world', this.list[0]]]);
    this.short = 0;
  }
  free(p) {
    const out = [];
    for (const c of p.cells) if (this.own[c] === p.idx) out.push(c);
    return out;
  }
  create(id, parentId, kind, want, seed = -1) {
    const par = this.by.get(parentId);
    if (!par || this.by.has(id)) return null;
    const p = { id, idx: this.list.length, kind, parent: par, cells: new Set(), children: [], want };
    this.list.push(p);
    this.by.set(id, p);
    par.children.push(p);
    p.seed = seed >= 0 ? seed : this.pickSeed(p, want);
    if (p.seed < 0) {
      this.short += want;
      return p;
    }
    this.take(p, p.seed);
    this.grow(p, want - 1);
    return p;
  }
  take(p, c) {
    this.own[c] = p.idx;
    p.cells.add(c);
  }

  /**
   * Where a place starts: beside the sibling made just before it (things made one after another are usually related),
   * deep enough in the parent's open land to have room to grow; the first goes to the middle of the parent.
   */
  pickSeed(p, want) {
    const par = p.parent, m = this.m;
    const freeCells = this.free(par);
    if (!freeCells.length) return -1;
    const isFree = (c) => this.own[c] === par.idx;
    // How deep each open cell lies: steps to the nearest cell that isn't open.
    const depth = new Map(), q = [];
    for (const c of freeCells)
      if (m.nbrs[c].some((n) => !isFree(n))) {
        depth.set(c, 1);
        q.push(c);
      }
    for (let i = 0; i < q.length; i++)
      for (const n of m.nbrs[q[i]])
        if (isFree(n) && !depth.has(n)) {
          depth.set(n, depth.get(q[i]) + 1);
          q.push(n);
        }
    const sib = [...par.children].reverse().find((s) => s !== p && s.cells.size);
    const anchor = sib ? m.pts[sib.seed] : m.pts[par.seed];
    // Deep enough to grow into, as deep as it needs and no deeper, so a parent that grows elsewhere doesn't move it.
    for (let need = Math.max(1, Math.round(Math.sqrt(want) / 2)); need >= 1; need--) {
      let best = -1, bs = Infinity;
      for (const c of freeCells) {
        if ((depth.get(c) ?? 1) < need) continue;
        const s = Math.hypot(m.pts[c][0] - anchor[0], m.pts[c][1] - anchor[1]) + hash(`${p.id}:${Math.round(m.pts[c][0])},${Math.round(m.pts[c][1])}`) * m.step * 0.01;
        if (s < bs) [bs, best] = [s, c];
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  /** Take n more of the parent's open cells, cheapest first; boxed in, the nearest open land across a neighbour. */
  grow(p, n) {
    if (n <= 0) return;
    let got = this.flood(p, n, false);
    if (got < n && p.kind !== 'continent') got += this.flood(p, n - got, true);
    if (got < n) this.short += n - got;
  }

  flood(p, n, through) {
    const m = this.m, own = this.own, par = p.parent, cont = p.kind === 'continent';
    const ctr = m.pts[p.seed];
    // A continent keeps a strip of sea between it and every other: it never takes a cell touching another's land.
    const edge = m.step * 3;
    const open = (c) => m.pts[c][0] > m.x0 + edge && m.pts[c][1] > m.y0 + edge && m.pts[c][0] < m.x1 - edge && m.pts[c][1] < m.y1 - edge;
    const coastOk = (c) => !cont || (open(c) && m.nbrs[c].every((x) => (own[x] === 0 || own[x] === p.idx) && m.nbrs[x].every((y) => own[y] === 0 || own[y] === p.idx)));
    const ok = (c) => own[c] === par.idx && coastOk(c);
    const dist = new Map(), h = new Heap();
    for (const c of p.cells) {
      dist.set(c, 0);
      h.push(0, c);
    }
    let got = 0;
    while (h.size && got < n) {
      const [d, c] = h.pop();
      if (d > dist.get(c)) continue;
      if (!p.cells.has(c) && ok(c)) {
        this.take(p, c);
        got++;
      }
      for (const nb of m.nbrs[c]) {
        const mine = p.cells.has(nb);
        if (!mine && !ok(nb) && !(through && par.cells.has(nb))) continue;
        const far = Math.hypot(m.pts[nb][0] - ctr[0], m.pts[nb][1] - ctr[1]) / m.step;
        const rise = Math.max(0, m.height[nb] - m.height[c]) * 6, wet = m.river[nb] && !m.river[c] ? 5 : 0;
        const step = cont ? 1 + m.rough[nb] ** 2 * 30 + far * 0.03 : 0.4 + rise + wet + m.rough[nb] * 1.2 + m.grain[nb] ** 2 * 6 + far * 0.06;
        const nd = d + step + (through && !mine && !ok(nb) ? 4 : 0);
        if (nd < (dist.get(nb) ?? Infinity)) {
          dist.set(nb, nd);
          h.push(nd, nb);
        }
      }
    }
    return got;
  }
}

const r2 = (n) => Math.round(n * 100) / 100;
function chaikin(pts, times) {
  for (let k = 0; k < times; k++) {
    const o = [], n = pts.length;
    for (let i = 0; i < n; i++) {
      const a = pts[i], b = pts[(i + 1) % n];
      o.push([a[0] * 0.75 + b[0] * 0.25, a[1] * 0.75 + b[1] * 0.25], [a[0] * 0.25 + b[0] * 0.75, a[1] * 0.25 + b[1] * 0.75]);
    }
    pts = o;
  }
  return pts;
}

/** The outer edges of a set of cells as closed loops, smoothed, biggest first. */
export function outline(m, cells, smooth = 2) {
  const key = (p) => `${r2(p[0])},${r2(p[1])}`;
  const count = new Map();
  const edges = [];
  for (const c of cells) {
    const poly = m.polys[c];
    for (let i = 0; i < poly.length; i++) {
      const pa = poly[i], pb = poly[(i + 1) % poly.length];
      const a = key(pa), b = key(pb), k = a < b ? `${a}|${b}` : `${b}|${a}`;
      count.set(k, (count.get(k) ?? 0) + 1);
      edges.push([a, b, k, pa]);
    }
  }
  const next = new Map();
  for (const [a, b, k, pa] of edges) if (count.get(k) === 1) next.set(a, [b, pa]);
  const loops = [];
  while (next.size) {
    const [start] = next.keys();
    const loop = [];
    let k = start, guard = 0;
    while (next.has(k) && guard++ < 1e6) {
      const [nk, p] = next.get(k);
      next.delete(k);
      loop.push(p);
      k = nk;
    }
    if (loop.length > 2) loops.push(chaikin(loop, smooth));
  }
  const area = (l) => Math.abs(l.reduce((s, p, i) => s + p[0] * l[(i + 1) % l.length][1] - l[(i + 1) % l.length][0] * p[1], 0));
  return loops.map((l) => ({ l, a: area(l) })).sort((x, y) => y.a - x.a).map((x) => x.l);
}

/**
 * The rivers as winding courses: each runs from a source downstream until it reaches the sea or joins one already drawn,
 * smoothed so it bends instead of zigzagging from cell to cell. Each point carries how much water passes it, for its width.
 */
export function riverReaches(m, land) {
  const wet = (c) => m.river[c] && land[c] !== 0;
  const into = new Set();
  for (let c = 0; c < m.N; c++) if (wet(c) && m.down[c] >= 0 && wet(m.down[c])) into.add(m.down[c]);
  const drawn = new Set(), out = [];
  // Longest rivers first, so tributaries join them rather than the other way round.
  const sources = [];
  for (let c = 0; c < m.N; c++) if (wet(c) && !into.has(c)) sources.push(c);
  const length = (c) => {
    let n = 0;
    for (let at = c; at >= 0 && n < 1e4 && land[at] !== 0; at = m.down[at]) n++;
    return n;
  };
  sources.sort((a, b) => length(b) - length(a) || a - b);
  for (const c of sources) {
    const cells = [];
    for (let at = c, guard = 0; at >= 0 && guard < 1e4; at = m.down[at], guard++) {
      cells.push(at);
      // It runs on into the sea a cell, then stops.
      if (land[at] === 0) break;
      if (drawn.has(at)) break;
      drawn.add(at);
    }
    if (cells.length < 2) continue;
    let pts = cells.map((x) => [...m.pts[x], m.flow[x]]);
    for (let k = 0; k < 3; k++) {
      const o = [pts[0]];
      for (let i = 0; i < pts.length - 1; i++) {
        const a = pts[i], b = pts[i + 1];
        o.push(a.map((v, j) => v * 0.75 + b[j] * 0.25), a.map((v, j) => v * 0.25 + b[j] * 0.75));
      }
      o.push(pts[pts.length - 1]);
      pts = o;
    }
    out.push(pts);
  }
  return out;
}

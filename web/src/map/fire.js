// Fire burns where the bugs are (#9 FIRE-01 to FIRE-05): a bug is something happening to the land, like Fog, not a
// label. It burns over the houses of the behaviours it breaks, as hot as the breakage, and its smoke rises high enough to
// be seen from the whole world. Once fixed, the ground stays scorched for a while, then grows back.

import { houseId } from './houses.js';

const BEHAVIOUR_ID = /\b([A-Z][A-Z0-9]*-\d{2,})\b/g;
/** How long ground stays scorched after its bug is fixed, in days. */
export const SCORCH_DAYS = 7;
const DAY = 86_400_000;
// A bug left open longer burns hotter, up to half again as hot after a month (FIRE-02).
const aged = (days) => 1 + Math.min(1, Math.max(0, days) / 30) * 0.5;
const PRIORITY = { critical: 2, high: 1.5, p0: 2, p1: 1.5 };

/**
 * Every burning or scorched place, by id (a house or an item): `heat` from the open bugs on it, each counting more the
 * longer it has been open and the more urgent it is, and `scorch` (0 to 1) from bugs fixed in the last SCORCH_DAYS.
 * A bug is code that doesn't do what its behaviour says, so it burns only the houses of the behaviours it names (FIRE-01).
 * One that names none is a hunch, not yet a bug: it doesn't burn until someone says which behaviour it breaks.
 */
export function firesOf(tree, houses, now = Date.now()) {
  const where = new Map();
  for (const n of tree.list) {
    if (n.issue === n && n.behaviour) add(where, n.behaviour, n.id);
    for (const b of n.behaviourRows ?? []) if (n.issue !== n) add(where, b.id, houseId(n, b.id));
  }
  const out = new Map();
  const at = (id) => out.get(id) ?? out.set(id, { heat: 0, scorch: 0, bugs: [] }).get(id);
  for (const bug of tree.list) {
    if (bug.kind !== 'bug' || bug.status === 'rejected') continue;
    const named = [...new Set(`${bug.title ?? ''}\n${bug.body ?? ''}`.match(BEHAVIOUR_ID) ?? [])].flatMap((id) => where.get(id) ?? []);
    const targets = named;
    const since = Date.parse(bug.updatedAt ?? bug.createdAt ?? '') || now;
    if (bug.status === 'done') {
      const left = 1 - (now - since) / (SCORCH_DAYS * DAY);
      if (left > 0) for (const id of targets) at(id).scorch = Math.max(at(id).scorch, left);
      continue;
    }
    const opened = Date.parse(bug.createdAt ?? '') || now;
    const heat = aged((now - opened) / DAY) * (PRIORITY[String(bug.priority ?? '').toLowerCase()] ?? 1);
    for (const id of targets) {
      at(id).heat += heat;
      at(id).bugs.push(bug.id);
    }
  }
  return out;
}

function add(map, key, value) {
  if (!map.has(key)) map.set(key, []);
  map.get(key).push(value);
}

/** How strongly a place burns, 0 to 1, from its heat: one bug burns clearly, three or more as hot as fire gets (FIRE-02). */
export const burnOf = (heat) => (heat <= 0 ? 0 : Math.min(1, 0.45 + 0.25 * Math.log2(1 + heat)));

/**
 * Draws fire and scorch on the land, under the names: a glow over each burning place, flames licking up from it, and
 * dark scorched ground where a fixed bug burned. `items` are { g, burn, scorch }. Flames flicker with `t` (seconds),
 * still for reduced motion.
 */
export function drawFire(ctx, items, { k, t, pathFor }) {
  for (const { g, scorch } of items) {
    if (!scorch) continue;
    ctx.globalAlpha = 0.45 * scorch;
    ctx.fillStyle = '#4a3a2e';
    ctx.fill(pathFor(g));
  }
  for (const { g, burn } of items) {
    if (!burn) continue;
    const [cx, cy] = g.label;
    // A glow at least a few pixels across, so a small place on fire still shows from far out.
    const r = Math.max(g.labelR * 1.3, 7 / k);
    const flicker = 0.85 + 0.15 * Math.sin(t * 7 + cx);
    const glow = ctx.createRadialGradient(cx, cy, 0, cx, cy, r * (1 + burn * 0.5));
    glow.addColorStop(0, `rgba(255,190,60,${0.75 * burn * flicker})`);
    glow.addColorStop(0.5, `rgba(232,87,42,${0.5 * burn * flicker})`);
    glow.addColorStop(1, 'rgba(232,87,42,0)');
    ctx.globalAlpha = 1;
    ctx.fillStyle = glow;
    ctx.beginPath();
    ctx.arc(cx, cy, r * (1 + burn * 0.5), 0, Math.PI * 2);
    ctx.fill();
    // Flames: a few tongues along the place's width, taller the hotter it burns.
    const n = 3 + Math.round(burn * 3);
    for (let i = 0; i < n; i++) {
      const fx = cx + (i / (n - 1) - 0.5) * r * 1.2;
      const h = r * (0.6 + burn * 0.7) * (0.75 + 0.25 * Math.sin(t * 9 + i * 1.7));
      const w = r * 0.22;
      ctx.beginPath();
      ctx.moveTo(fx - w, cy + r * 0.25);
      ctx.quadraticCurveTo(fx - w * 0.6, cy - h * 0.4, fx, cy - h);
      ctx.quadraticCurveTo(fx + w * 0.6, cy - h * 0.4, fx + w, cy + r * 0.25);
      ctx.closePath();
      ctx.globalAlpha = 0.85 * burn;
      ctx.fillStyle = i % 2 ? '#f6b33c' : '#e8572a';
      ctx.fill();
    }
  }
  ctx.globalAlpha = 1;
}

/**
 * Smoke over each burning place (FIRE-03): a column of puffs whose size is fixed on screen, so it can be seen from zooms
 * where the houses can't, drifting up over `t`, above the fog (FIRE-05). Drawn in screen space; `toScreen` maps world to
 * screen points. Nearby fires share one column, so a burning street doesn't become a wall of smoke.
 */
export function drawSmoke(ctx, items, { t, toScreen, dark }) {
  const columns = [];
  for (const { g, burn } of items) {
    if (!burn) continue;
    const [sx, sy] = toScreen(g.label);
    const near = columns.find((c) => Math.hypot(c.x - sx, c.y - sy) < 28);
    if (near) near.burn = Math.min(1, near.burn + burn * 0.3);
    else columns.push({ x: sx, y: sy, burn });
  }
  for (const c of columns) {
    const puffs = 5 + Math.round(c.burn * 3);
    for (let i = 0; i < puffs; i++) {
      // Each puff rises and fades, then starts again at the bottom of the column.
      const phase = (i / puffs + t * 0.12) % 1;
      const y = c.y - 8 - phase * (40 + c.burn * 30);
      const x = c.x + Math.sin(phase * 5 + i) * 5 + phase * 10;
      const r = 4 + phase * (8 + c.burn * 6);
      ctx.globalAlpha = (1 - phase) * (0.35 + 0.35 * c.burn);
      ctx.fillStyle = dark ? '#9aa0a6' : '#6f6a64';
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fill();
    }
    // An ember at the foot of the column, so the smoke is anchored to where it burns.
    ctx.globalAlpha = 0.9;
    ctx.fillStyle = '#e8572a';
    ctx.beginPath();
    ctx.arc(c.x, c.y, 3 + c.burn * 2, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.globalAlpha = 1;
  return columns;
}

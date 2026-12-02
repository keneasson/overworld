// Search the project: items by title, tag, summary or assignee, and behaviours by their ID or their words (#53 FIND-04).
// An ID match comes first, since an ID is someone looking for exactly that behaviour; matches in a behaviour's words come
// after the items whose own title or summary matched. An item's number ("#574" or "574") finds that item (#53 FIND-05), and
// behaviours close in meaning join after everything else once the browser's model has embedded the words (FIND-06).

import { issueOf, itemKeyOf } from '@shared/issue-shape.js';

const BEHAVIOUR_ID = /^[a-z][a-z0-9]*-[0-9]*$/i;
const NUMBER = /^#?(\d+)$/;
/** How close in meaning a behaviour must be to count as similar, and how many are listed at most. */
export const SIMILAR = { min: 0.55, limit: 8 };

function score(n, q) {
  const t = n.title.toLowerCase();
  if (t.startsWith(q)) return 0;
  if (t.includes(` ${q}`)) return 1;
  if (t.includes(q)) return 2;
  if (n.tags?.some((tag) => tag.includes(q))) return 3;
  if ((n.summary ?? '').toLowerCase().includes(q) || n.assignee?.toLowerCase() === q.replace(/^@/, '')) return 4;
  return -1;
}

/** The matches for a query, best first: { node, behaviour? }, where behaviour is { id, words } when a behaviour matched. */
export function search(tree, query, limit = 8) {
  const q = query.trim().toLowerCase();
  if (!q || !tree) return [];
  const number = q.match(NUMBER)?.[1];
  if (number) {
    const numbered = tree.list.map((node) => [node, issueOf(node)?.number]).filter(([, n]) => n && String(n).startsWith(number));
    const items = numbered.sort((a, b) => (String(a[1]) === number ? -1 : String(b[1]) === number ? 1 : a[1] - b[1])).map(([node]) => ({ node }));
    if (items.length) return items.slice(0, limit);
  }
  const byId = BEHAVIOUR_ID.test(q);
  const rows = tree.list.flatMap((node) => (node.behaviourRows ?? []).map((behaviour) => ({ node, behaviour })));
  const ids = byId ? rows.filter((r) => r.behaviour.id.toLowerCase().startsWith(q)).sort((a, b) => a.behaviour.id.localeCompare(b.behaviour.id, undefined, { numeric: true })) : [];
  const words = byId ? [] : rows.filter((r) => (r.behaviour.said ?? r.behaviour.words).toLowerCase().includes(q));
  // An item that is one behaviour (tree.js) is listed once: as that behaviour, when its row already matched.
  const listed = new Set([...ids, ...words].filter((r) => r.node.issue === r.node).map((r) => r.node));
  const items = tree.list
    .map((node) => [node, score(node, q)])
    .filter(([node, s]) => s >= 0 && !listed.has(node))
    .sort((a, b) => a[1] - b[1] || a[0].depth - b[0].depth)
    .map(([node]) => ({ node }));
  return [...ids, ...items, ...words].slice(0, limit);
}

const dot = (a, b) => a.reduce((s, x, i) => s + x * b[i], 0);

/**
 * The behaviours closest in meaning to the searched words (FIND-06): { node, behaviour, similar } best first, leaving out any
 * already in `skip` (the word matches), as search lists them. `vector` is the words embedded; `vectors` the project's, by `${item}:${id}`.
 */
export function similarTo(tree, vector, vectors, { skip = [], min = SIMILAR.min, limit = SIMILAR.limit } = {}) {
  if (!tree || !vector || !vectors?.size) return [];
  const listed = new Set(skip.filter((m) => m.behaviour).map((m) => m.behaviour.id));
  // A behaviour can sit on its parent and on its own item: it is listed once, on the deepest.
  const close = new Map();
  for (const node of tree.list) {
    if (node.refinement || node.deleteAt) continue; // marked for deletion: never found by meaning again (#641 LIFE-11)
    const key = itemKeyOf(node);
    for (const behaviour of node.behaviourRows ?? []) {
      const v = vectors.get(`${key}:${behaviour.id}`);
      if (!v || listed.has(behaviour.id)) continue;
      const score = dot(vector, v);
      const was = close.get(behaviour.id);
      if (score >= min && (!was || score > was.similar + 1e-6 || (Math.abs(score - was.similar) <= 1e-6 && node.depth > was.node.depth))) close.set(behaviour.id, { node, behaviour, similar: score });
    }
  }
  return [...close.values()].sort((a, b) => b.similar - a.similar).slice(0, limit);
}

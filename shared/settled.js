// Build it: a person settles an item, and it and everything under it is built as adopted. Agents may not propose changes there.

/** The settled item that holds this one (itself or the nearest ancestor that is settled), or null. */
export function settledAbove(nodes, node) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (let n = node, hops = 0; n && hops < 100; n = byId.get(n.parentId), hops++) if (n.settled) return n;
  return null;
}

/** What an agent is told when it proposes inside a settled item. */
export const settledMessage = (holder) => `${holder.title} is settled: a person said enough, build it as it is adopted. If its words truly can't be built, ask() a question on it instead of proposing a change.`;

/** The ids of every settled item and everything under it. */
export function settledIds(nodes) {
  const kids = new Map();
  for (const n of nodes) if (n.parentId) kids.set(n.parentId, [...(kids.get(n.parentId) ?? []), n.id]);
  const out = new Set();
  const stack = nodes.filter((n) => n.settled).map((n) => n.id);
  while (stack.length) {
    const id = stack.pop();
    if (out.has(id)) continue;
    out.add(id);
    stack.push(...(kids.get(id) ?? []));
  }
  return out;
}

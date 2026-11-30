// An archived item marked for deletion (#641): nothing reads it from that moment (LIFE-11), it says when it goes while it waits
// (LIFE-13), and after the wait Overworld forgets it while its store keeps it closed (LIFE-14), until it is reopened there (LIFE-15).
// The API, sync, the agents' tools and the page all read it here, so they never disagree.

export const WAIT_DAYS = 7;

/** When an item marked now is forgotten. */
export const deleteAtFrom = (now) => new Date(now + WAIT_DAYS * 86_400_000).toISOString();

export const isMarked = (n) => Boolean(n?.deleteAt);

/** "To be deleted on 2026-12-06", for a person or an agent that names a marked item (LIFE-13). */
export const toBeDeleted = (n) => `To be deleted on ${String(n.deleteAt).slice(0, 10)}`;

/**
 * The map without some items: their children move up to the nearest one kept, and links to them go. `drop` says which.
 * @param {object[]} nodes
 * @param {(n: object) => boolean} drop
 */
export function without(nodes, drop) {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const gone = new Set(nodes.filter(drop).map((n) => n.id));
  if (!gone.size) return nodes;
  const up = (id) => {
    let at = id;
    for (let i = 0; at != null && gone.has(at) && i < nodes.length; i++) at = byId.get(at)?.parentId ?? null;
    return at;
  };
  return nodes
    .filter((n) => !gone.has(n.id))
    .map((n) => {
      const parentId = n.parentId != null && gone.has(n.parentId) ? up(n.parentId) : n.parentId;
      const links = n.links?.some((l) => gone.has(l.to)) ? n.links.filter((l) => !gone.has(l.to)) : n.links;
      return parentId === n.parentId && links === n.links ? n : { ...n, parentId, links };
    });
}

/** What an agent may read: the map without items marked for deletion (LIFE-11). */
export const readable = (nodes) => without(nodes, isMarked);

const closed = (n) => n.status === 'done' || n.status === 'rejected';

/**
 * A store's fresh map, with what Overworld knows that the store doesn't: which items are marked (kept while they stay archived),
 * which are due and forgotten now (LIFE-14), and which forgotten ones were reopened in the store and come back (LIFE-15).
 * @param {{ fresh: object[], old: object[], forgotten?: string[], now: number }} o
 * @returns {{ nodes: object[], forgotten: string[] }}
 */
export function forgetDue({ fresh, old, forgotten = [], now }) {
  const marks = new Map(old.filter(isMarked).map((n) => [n.id, n.deleteAt]));
  const gone = new Set(forgotten);
  const due = new Set();
  const kept = fresh.map((n) => {
    if (gone.has(n.id)) {
      if (closed(n)) due.add(n.id);
      else gone.delete(n.id); // reopened in the store: back on the map as any newly opened issue
      return n;
    }
    const mark = marks.get(n.id) ?? n.deleteAt;
    if (mark && n.status === 'rejected') {
      if (Date.parse(mark) <= now) {
        due.add(n.id);
        gone.add(n.id);
      }
      return { ...n, deleteAt: mark };
    }
    if (!n.deleteAt) return n;
    const { deleteAt, ...rest } = n; // reopened while it waited: just an item again
    return rest;
  });
  return { nodes: without(kept, (n) => due.has(n.id)), forgotten: [...gone].sort() };
}

/**
 * Another item's text with its mentions of `number` taken out (LIFE-12): a list line that is about it (it starts with the
 * mention, as a child list or a task list does) goes, and elsewhere the mention becomes its title in quotes, so the sentence
 * still reads. Null when it doesn't mention it.
 */
export function withoutMention(markdown, number, title) {
  const mention = new RegExp(`(?<![\\w/])#${number}(?!\\d)`, 'g');
  if (!mention.test(markdown)) return null;
  const about = new RegExp(`^\\s*[-*+]\\s+(?:\\[[ xX]\\]\\s+)?#${number}(?!\\d)`);
  const lines = markdown.split('\n').filter((line) => !about.test(line));
  return lines.join('\n').replace(mention, `“${title.replace(/^#\d+\s+/, '')}”`);
}

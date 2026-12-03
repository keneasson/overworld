// Comments: anchored to one section or behaviour of an item, so they travel with it.
// Sorted within the partition by item, then by id, which starts with the time: one query reads a thread in order.

import { keys, strip } from '../keys.mjs';

export function comments(table) {
  return {
    /** A project's comments, or one item's, oldest first. Query begins_with(SK, COMMENT#[<itemKey>#]). */
    async list(projectId, itemKey = '') {
      return (await table.query(keys.commentsOf(projectId, itemKey))).map(strip);
    },

    /** GetItem by the comment's own fields, or null. */
    async get(projectId, ref) {
      const it = await table.get(keys.comment(projectId, ref));
      return it ? strip(it) : null;
    },

    /** PutItem. */
    async put(projectId, comment) {
      await table.put({ ...keys.comment(projectId, comment), entity: 'comment', ...comment });
    },

    /** DeleteItem. */
    async delete(projectId, ref) {
      await table.delete(keys.comment(projectId, ref));
    },
  };
}

// The agents' queue (#768 QUEUE-01): one small row per action a person left for agents (a comment, a Done revision, an
// answer, an adoption), keyed by when it happened, so the whole queue, oldest first, is one short query. Rows from before
// it (INBOX#<id>) are read too, and move to the queue's keys the first time they are written.
export function queue(table) {
  const legacy = (r) => r.SK?.startsWith('INBOX#');
  const all = async (projectId) => {
    const [rows, old] = await Promise.all([table.query(keys.queueOf(projectId)), table.query(keys.inboxOf(projectId))]);
    return [...rows, ...old].sort((a, b) => String(a.at).localeCompare(String(b.at)) || String(a.id).localeCompare(String(b.id)));
  };
  const drop = (projectId, r) => table.delete(legacy(r) ? keys.inbox(projectId, r.id) : keys.queue(projectId, r.at, r.id));
  return {
    /** Everything waiting for or taken by an agent, oldest first. Query begins_with(SK, INQUEUE#), which sorts before NODE# so a map read never reaches it. */
    async list(projectId) {
      return (await all(projectId)).map(strip);
    },
    /** PutItem: a new action joins the queue at its time; one already there with the same id moves to that time. */
    async add(projectId, row) {
      for (const r of (await all(projectId)).filter((x) => x.id === row.id)) await drop(projectId, r);
      await table.put({ ...keys.queue(projectId, row.at, row.id), entity: 'queue', ...row });
    },
    /** PutItem: a row as listed, changed in place (taken by an agent), keeping its place in the queue. */
    async put(projectId, row) {
      for (const r of (await all(projectId)).filter((x) => x.id === row.id && legacy(x))) await drop(projectId, r);
      await table.put({ ...keys.queue(projectId, row.at, row.id), entity: 'queue', ...row });
    },
    /** DeleteItem: handled, it leaves the queue (its record stays where it was handled: the thread, the refinement). */
    async remove(projectId, id) {
      for (const r of (await all(projectId)).filter((x) => x.id === id)) await drop(projectId, r);
    },
  };
}

// Open questions (#68) live in their item's text; this keeps what the text doesn't say: who asked and answered each, when,
// the prompt a person changed, and whether its answer was applied. One row per question, by item.
export function questions(table) {
  return {
    /** A project's questions, or one item's. Query begins_with(SK, ASK#[<itemKey>#]). */
    async list(projectId, itemKey = '') {
      return (await table.query(keys.questionsOf(projectId, itemKey))).map(strip);
    },
    /** GetItem by the question's item and id, or null. */
    async get(projectId, ref) {
      const it = await table.get(keys.question(projectId, ref));
      return it ? strip(it) : null;
    },
    /** PutItem. */
    async put(projectId, q) {
      await table.put({ ...keys.question(projectId, q), entity: 'question', ...q });
    },
  };
}

// Live connections (#572 LIVE-16, LIVE-17): a one-time ticket to open one, and each open connection with who it is and the
// item they have open. A connection is kept twice: in its project's partition, so one query finds everyone to tell of a
// change, and by its id, since a closing connection names only itself. Both carry the table's TTL, so a connection that
// vanished without closing cleans itself up; API Gateway closes every connection within two hours anyway.

import { createHash, randomBytes } from 'node:crypto';
import { keys, strip } from '../keys.mjs';

const hashOf = (ticket) => createHash('sha256').update(ticket).digest('hex');
const TICKET_SECONDS = 60;
const CONNECTION_SECONDS = 2 * 60 * 60 + 300;
const ttl = (now, seconds) => Math.floor(now / 1000) + seconds;

export function live(table) {
  return {
    /** A ticket for `who` ({ name, kind }) to open one live connection on a project, within a minute. */
    async ticket(projectId, who, now = Date.now()) {
      const ticket = randomBytes(24).toString('base64url');
      await table.put({ ...keys.ticket(hashOf(ticket)), entity: 'ticket', projectId, who, expiresAt: ttl(now, TICKET_SECONDS) });
      return ticket;
    },

    /** The ticket's project and who it is for, once: it is gone after this. Null if unknown or expired. */
    async redeem(ticket, now = Date.now()) {
      if (typeof ticket !== 'string' || !ticket) return null;
      const key = keys.ticket(hashOf(ticket));
      const it = await table.get(key);
      if (!it) return null;
      await table.delete(key);
      return it.expiresAt > now / 1000 ? { projectId: it.projectId, who: it.who } : null;
    },

    /** A connection opened. */
    async open(projectId, connId, who, now = Date.now()) {
      const expiresAt = ttl(now, CONNECTION_SECONDS);
      await table.write({ puts: [
        { ...keys.connection(projectId, connId), entity: 'connection', connId, who, item: null, at: new Date(now).toISOString(), expiresAt },
        { ...keys.socket(connId), entity: 'socket', projectId, expiresAt },
      ] });
    },

    /** The project a connection is on, or null. */
    async projectOf(connId) {
      return (await table.get(keys.socket(connId)))?.projectId ?? null;
    },

    /** Which item a connection has open now (null for none). */
    async look(projectId, connId, item) {
      const row = await table.get(keys.connection(projectId, connId));
      if (row) await table.put({ ...row, item });
    },

    /** Every open connection on a project: { connId, who, item, at }. */
    async list(projectId, now = Date.now()) {
      return (await table.query(keys.connectionsOf(projectId))).filter((c) => c.expiresAt > now / 1000).map(strip);
    },

    /** A connection closed, or found gone. */
    async close(projectId, connId) {
      await table.write({ deletes: [keys.connection(projectId, connId), keys.socket(connId)] });
    },
  };
}

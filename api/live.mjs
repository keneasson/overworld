// The live connection (#572): one WebSocket per open page, held by API Gateway, so this code runs only when something
// happens and costs nothing while idle (#6 LIVE-04). It carries the project's pulse, so a page hears of every change at
// once (LIVE-16), and who has which item open (LIVE-17). Sending goes through `send(connId, message)`, which throws an
// error with `gone: true` for a connection that has closed: API Gateway's management API in AWS, a WebSocket server
// locally. A page opens its connection with a one-time ticket from the API, since a browser can't set headers on one.

import { createHash } from 'node:crypto';

const ITEM = /^[\w-]{1,80}$/;
/** What a page sees of another connection: never the connection's own id, which only this side uses. */
const idOf = (connId) => createHash('sha256').update(String(connId)).digest('base64url').slice(0, 10);

export function createLive({ model, send, log = console }) {
  async function tell(projectId, conns, messageFor) {
    await Promise.all(
      conns.map(async (c) => {
        try {
          await send(c.connId, messageFor(c));
        } catch (err) {
          if (err?.gone) await model.live.close(projectId, c.connId);
          else log.warn?.(`live: couldn't reach a connection on ${projectId}: ${err?.message ?? err}`);
        }
      }),
    );
  }

  /** Tell everyone on the project who is here, and which item each has open (LIVE-17). */
  async function presence(projectId) {
    const conns = await model.live.list(projectId);
    const here = conns.map((c) => ({ id: idOf(c.connId), name: c.who?.name ?? 'Someone', kind: c.who?.kind ?? 'person', item: c.item ?? null }));
    await tell(projectId, conns, (c) => ({ type: 'presence', you: idOf(c.connId), here }));
  }

  return {
    /** A connection asks to open with its ticket: 200, or 401 without a good one. */
    async connect(connId, { ticket } = {}) {
      const pass = await model.live.redeem(ticket);
      if (!pass) return { status: 401 };
      await model.live.open(pass.projectId, connId, pass.who);
      return { status: 200 };
    },

    async disconnect(connId) {
      const projectId = await model.live.projectOf(connId);
      if (!projectId) return;
      await model.live.close(projectId, connId);
      await presence(projectId);
    },

    /** A message from a page: { action: 'look', item } when it opens or closes an item, { action: 'ping' } to stay connected. */
    async message(connId, raw) {
      const projectId = await model.live.projectOf(connId);
      if (!projectId) return { status: 410 };
      let msg = null;
      try {
        msg = JSON.parse(raw);
      } catch {
        return { status: 400 };
      }
      if (msg?.action === 'look') {
        const item = typeof msg.item === 'string' && ITEM.test(msg.item) ? msg.item : null;
        await model.live.look(projectId, connId, item);
        await presence(projectId);
      } else if (msg?.action === 'ping') {
        await tell(projectId, [{ connId }], () => ({ type: 'pong' }));
      }
      return { status: 200 };
    },

    /** The project's pulse moved: tell every page on it at once (LIVE-16). */
    async notify(projectId, pulse) {
      const conns = await model.live.list(projectId);
      if (conns.length) await tell(projectId, conns, () => ({ type: 'pulse', pulse }));
    },
  };
}

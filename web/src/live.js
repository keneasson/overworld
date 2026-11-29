// The page's live connection (#572): it hears of every change in the project at once (LIVE-16) and who has which item
// open (LIVE-17). It opens with a one-time ticket from the API, reconnects on its own with a growing wait, and says when
// it is up, so the page can go back to asking for the pulse while it is down.

import { api } from './api.js';

const PING_MS = 5 * 60_000; // API Gateway closes a connection that is quiet for 10 minutes
const MAX_WAIT_MS = 60_000;

/**
 * Open the live connection for a project. `name()` is who this page is when nobody is signed in. Calls
 * `onPulse(pulse)` when the project changes, `onPresence({ you, here })` when who is here changes, and `onState(up)`.
 * @returns {{ look(itemKey: string | null): void, close(): void }}
 */
export function openLive({ projectId, name = () => '', onPulse, onPresence, onState, WebSocketImpl = globalThis.WebSocket, ticket = api.liveTicket }) {
  let ws = null;
  let stopped = false;
  let wait = 1000;
  let ping = null;
  let retry = null;
  let looking = null;
  const send = (msg) => ws?.readyState === 1 && ws.send(JSON.stringify(msg));
  const again = () => {
    if (stopped) return;
    retry = setTimeout(connect, wait);
    wait = Math.min(wait * 2, MAX_WAIT_MS);
  };

  async function connect() {
    if (stopped || !WebSocketImpl) return;
    let pass;
    try {
      pass = await ticket(projectId, { name: name() || '' });
    } catch {
      return again();
    }
    if (stopped) return;
    if (!pass?.url) return onState?.(false); // this server has no live connection: the page keeps asking
    ws = new WebSocketImpl(`${pass.url}?ticket=${encodeURIComponent(pass.ticket)}`);
    ws.onopen = () => {
      wait = 1000;
      onState?.(true);
      send({ action: 'look', item: looking });
      ping = setInterval(() => send({ action: 'ping' }), PING_MS);
    };
    ws.onmessage = (e) => {
      let msg = null;
      try {
        msg = JSON.parse(e.data);
      } catch {
        return;
      }
      if (msg?.type === 'pulse') onPulse?.(msg.pulse);
      else if (msg?.type === 'presence') onPresence?.({ you: msg.you, here: msg.here ?? [] });
    };
    ws.onclose = () => {
      clearInterval(ping);
      ws = null;
      onState?.(false);
      onPresence?.({ you: null, here: [] });
      again();
    };
  }
  connect();

  return {
    look(itemKey) {
      if (itemKey === looking) return;
      looking = itemKey ?? null;
      send({ action: 'look', item: looking });
    },
    close() {
      stopped = true;
      clearTimeout(retry);
      clearInterval(ping);
      ws?.close();
    },
  };
}

/** The others who have an item open, by name, never this page itself. */
export const othersOn = (presence, itemKey) => (presence?.here ?? []).filter((p) => p.item === itemKey && p.id !== presence.you);

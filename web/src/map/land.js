// The land, worked out beside the page (MAP-06). The page asks for the land its items need, keeps the map it has while
// a worker works it out, and takes the new land the moment it comes back. Where there is no worker (or it fails), the
// land is worked out on the page, as before.
import { buildScene } from './scene.js';

/** What the worker does with a request: the same land the page would have worked out itself. */
export function workOut({ sig, nodes, projectId, projection, report }) {
  try {
    const s = buildScene(nodes, projectId, null, projection, report);
    return { sig: s?.sig ?? sig, layout: s?.layout ?? null };
  } catch (err) {
    return { sig, error: String(err?.message ?? err) };
  }
}

/**
 * A source of land for `buildScene`'s `layoutFor`. `ready()` is called whenever new land arrives, so the page can build
 * its scene again. Only the newest request waits: an older one still running is let finish, and its land kept.
 */
export function landSource(ready) {
  const made = new Map(); // sig → layout, the newest few
  let worker = null, busy = null, next = null, broken = typeof Worker === 'undefined';
  const send = (req) => {
    busy = req.sig;
    worker.postMessage(req);
  };
  const start = () => {
    try {
      worker = new Worker(new URL('./land.worker.js', import.meta.url), { type: 'module' });
    } catch {
      broken = true;
      return;
    }
    worker.onmessage = ({ data }) => {
      busy = null;
      if (data.error || !data.layout) broken = true;
      else {
        made.set(data.sig, data.layout);
        while (made.size > 3) made.delete(made.keys().next().value);
      }
      if (next && !made.has(next.sig) && !broken) send(next);
      next = null;
      ready();
    };
    worker.onerror = () => {
      broken = true;
      busy = null;
      ready();
    };
  };
  return {
    /** Whether land must be worked out on the page: no worker here, or it failed. */
    get onPage() {
      return broken;
    },
    /** The land for `sig`, if it is ready; else asks for it with `request()` and says not yet. */
    layoutFor(sig, request) {
      if (made.has(sig)) return made.get(sig);
      if (broken) return undefined;
      if (!worker) start();
      if (broken) return undefined;
      if (busy === sig || next?.sig === sig) return undefined;
      const req = { sig, ...request() };
      if (busy) next = req;
      else send(req);
      return undefined;
    },
    stop() {
      worker?.terminate();
    },
  };
}

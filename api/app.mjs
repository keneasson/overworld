// HTTP-agnostic API. `handle({ method, path, headers, query, body })` -> { status, body }, or, for sign-in's routes,
// { status, headers, cookies, raw } with the body already written.
// Used by the Lambda handler in AWS and by the Vite dev server locally.

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { KINDS, ROOT_ID, ValidationError, newId, sanitizeNode } from '../shared/schema.js';
import { TITLE_CHANGE, changeKeys, compareItems, conflictKeys, expandPicks, issueOf, mergeChanges, newItemMarkdown, parseBehaviours, parseIssue, placeOf, sectionText, writeIssue } from '../shared/issue-shape.js';
import { demoProject } from './seed.mjs';
import { importGitHub } from './github.mjs';
import { applyTo, conflictsOf, editableOf, findItem, itemKeyOf, mergedOnto, partsAgainst, rebaseChangeset, same } from './edits.mjs';
import { keepPending, markEdited, saveNow } from './sync.mjs';
import { memoOf, numberNew } from './numbering.mjs';
import { createStores } from './stores/index.mjs';
import { eventsFromWebhook, githubKey, signedByGitHub } from './stores/github/index.mjs';
import { answerPrompt, awaitsApplying, questionsOfNode, questionsOnMap, settleAnswers } from './answers.mjs';
import { annotationOf, cleanAnchor, isDismissed, mentionsOf, notesByItem, whereOf } from '../shared/annotations.js';
import { questionId, questionsIn, withAnswer, withQuestion } from '../shared/questions.js';
import { isUnseen } from '../shared/unseen.js';
import { addresseesOf } from './notes.mjs';
import { byAgent, turnOf } from '../shared/turns.js';
import { settledAbove, settledMessage } from '../shared/settled.js';
import { createAgents } from './agents.mjs';
import { deleteAtFrom, forgetDue, isMarked, toBeDeleted, withoutMention } from '../shared/forget.js';
import { createMcp } from './mcp.mjs';
import { behavioursOf, childrenOf, isFinished, keyOf, missingOf, nextWork } from './work.mjs';
import { VOCABULARY, duplicateIds, pairKey, textHash, vocabularyDrift } from '../shared/coherence.js';
import { openQuestions } from './engine/lifecycle.mjs';
import { imageInfo } from './photos.mjs';
import { MAX_PHOTO_BYTES, PHOTO_SOURCES, cleanSpot, isPin, photoName } from '../shared/photos.js';

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

const BEHAVIOUR = /^[A-Z][A-Z0-9]*-\d+$/;
const VERDICTS = ['duplicate', 'contradiction', 'related', 'unrelated'];
const VECTOR_PAGE = 2000; // about 800 KB of vectors a page, well inside a Lambda response

/** Every behaviour on the map, as the spec's check reads them (#36): { id, item, title, text, hash }. */
const behavioursOn = (nodes) => nodes.flatMap((n) => behavioursOf(n).map((b) => ({ id: b.id, item: keyOf(n), title: n.title, text: b.text, hash: textHash(b.text) })));

const digest = (s) => createHash('sha256').update(String(s)).digest();

/**
 * @param {object} [o.sync] sync with each project's store (api/sync.mjs); without it, saved items wait in the outbox
 * @param {object} [o.stores] each project's store (api/stores/index.mjs)
 * @param {() => Promise<string>} [o.webhookSecret] the GitHub App's webhook secret
 * @param {(projectId: string) => void} [o.onSaved] runs after a save: in AWS the table's stream wakes the worker instead
 * @param {() => number} [o.clock] the time, in milliseconds: agents' claims, limits and standups, and comments' times, run on it
 * @param {number} [o.agentCallsPerMinute] each agent's limit on MCP tool calls
 * @param {object} [o.conf] shared config (#688): createConf from ./conf.mjs. Without it (no KMS key) the config routes answer 503.
 * @param {object} [o.auth] sign-in with GitHub (#52): a free-tier-auth instance, mounted at /api/auth. With it, people sign in, and
 *   the access key is left for scripts (AUTH-08)
 * @param {(person: object) => boolean} [o.mayEnter] who of those signed in may reach the app, until the store decides it (#56)
 */
export function createApi({ model, accessKey = '', fetchImpl = fetch, log = console, sync = null, stores = createStores({ fetchImpl }), webhookSecret = null, onSaved = null, clock = Date.now, agentCallsPerMinute, auth = null, mayEnter = () => false, liveUrl = null, conf = null }) {
  const expected = accessKey ? digest(accessKey) : null;
  const agents = createAgents({ model, clock, callsPerMinute: agentCallsPerMinute });

  const signIn = auth ? auth.providers : [];
  const SAFE = new Set(['GET', 'HEAD', 'OPTIONS']);

  // Who is calling: a signed-in person, or null for a script holding the access key (or anyone, when neither is set up, as in
  // local development). With sign-in, people come in through it and the key is only for scripts (AUTH-08).
  async function authorize(headers, method) {
    const given = headers['x-projectmap-key'] ?? headers.authorization?.replace(/^Bearer\s+/i, '') ?? '';
    if (expected && given && timingSafeEqual(digest(given), expected)) return null;
    const person = auth ? await auth.person(headers) : null;
    if (person) {
      if (!mayEnter(person)) throw Object.assign(new HttpError(403, `${person.profile?.login ?? 'This account'} hasn't been let in to this Overworld yet`), { extra: { notLetIn: true } });
      // The session rides in a cookie, so a change must also carry a header a page on another site can't send without CORS,
      // which this API never grants: a forged form or fetch from elsewhere is refused.
      if (!SAFE.has(method) && headers['x-projectmap-csrf'] !== '1') throw new HttpError(403, 'Missing the x-projectmap-csrf header');
      return person;
    }
    if (!expected && !auth) return null;
    throw Object.assign(new HttpError(401, auth ? 'Sign in first' : 'Access key required'), { extra: { signIn } });
  }

  // The name a signed-in person's changes and comments carry (AUTH-07), whatever the request says.
  const nameOf = (person) => String(person.profile?.name || person.profile?.login || 'Someone').trim().slice(0, 80);
  const asPerson = (body, person) => {
    if (!person || !body || typeof body !== 'object' || Array.isArray(body)) return body;
    const name = nameOf(person);
    return { ...body, ...('author' in body ? { author: name } : {}), ...('by' in body ? { by: name } : {}) };
  };

  async function loadProject(id) {
    const data = await model.projects.getWithNodes(id);
    if (!data) throw new HttpError(404, 'Project not found');
    return data;
  }

  async function touchProject(project, nodes, extra = {}) {
    const root = nodes.find((n) => n.id === ROOT_ID);
    const updated = {
      ...project,
      ...extra,
      title: root?.title ?? project.title,
      summary: root?.summary ?? project.summary,
      nodeCount: nodes.length,
      updatedAt: new Date().toISOString(),
    };
    await model.projects.put(updated);
    return updated;
  }

  async function saveNewProject({ title, summary, nodes }, source, extra = {}) {
    const now = new Date().toISOString();
    const project = { id: newId(), title, summary, source, ...extra, createdAt: now, updatedAt: now, nodeCount: nodes.length };
    await model.nodes.put(project.id, nodes);
    await model.projects.put(project);
    return { project, nodes };
  }

  function blankProject(title, summary) {
    const now = new Date().toISOString();
    const root = { ...sanitizeNode({ title, summary, kind: 'project', status: 'planned' }), id: ROOT_ID, parentId: null, createdAt: now, updatedAt: now };
    return { title: root.title, summary: root.summary, nodes: [root] };
  }

  /** Accept an exported project (or any {nodes:[...]}) and normalise ids, parents and links. */
  function fromImport(body) {
    const input = Array.isArray(body?.nodes) ? body.nodes : null;
    if (!input?.length) throw new ValidationError('nodes: expected a non-empty array');
    if (input.length > 5000) throw new ValidationError('nodes: at most 5000 per project');
    const now = new Date().toISOString();
    const rootIn = input.find((n) => n.id === ROOT_ID) ?? input.find((n) => !n.parentId) ?? input[0];
    const fresh = new Map(input.map((n) => [n, n === rootIn ? ROOT_ID : newId()]));
    const ids = new Map(input.filter((n) => n.id != null).map((n) => [n.id, fresh.get(n)]));
    const nodes = input.map((n) => {
      const clean = sanitizeNode({ ...n, parentId: null, links: [] });
      const isRoot = n === rootIn;
      return {
        ...clean,
        id: fresh.get(n),
        kind: isRoot ? 'project' : clean.kind === 'project' ? 'area' : clean.kind,
        parentId: isRoot ? null : (ids.get(n.parentId) ?? ROOT_ID),
        links: sanitizeNode({ links: (n.links ?? []).map((l) => ({ ...l, to: ids.get(l.to) })).filter((l) => l.to) }, { partial: true }).links,
        createdAt: n.createdAt ?? now,
        updatedAt: now,
      };
    });
    const root = nodes.find((n) => n.id === ROOT_ID);
    return { title: body.project?.title ?? root.title, summary: body.project?.summary ?? root.summary, nodes };
  }

  function subtreeIds(nodes, id) {
    const children = new Map();
    for (const n of nodes) {
      if (!children.has(n.parentId)) children.set(n.parentId, []);
      children.get(n.parentId).push(n.id);
    }
    const out = [];
    const stack = [id];
    while (stack.length) {
      const cur = stack.pop();
      out.push(cur);
      stack.push(...(children.get(cur) ?? []));
    }
    return out;
  }

  const KEY = /^(issue-\d+|node-[\w-]+)$/;
  // Comment ids start with the time, so a thread sorts in order; never reuse a millisecond.
  let lastMs = 0;
  const commentId = () => {
    lastMs = Math.max(Date.now(), lastMs + 1);
    return `${lastMs.toString(36).padStart(9, '0')}${newId().slice(0, 4)}`;
  };
  const author = (v) => String(v ?? '').trim().slice(0, 80) || 'Someone';
  const text = (v, max, what) => {
    if (typeof v !== 'string') throw new ValidationError(`${what}: expected text`);
    if (v.length > max) throw new ValidationError(`${what}: at most ${max} characters`);
    return v;
  };
  const version = (v, what) => ({ title: text(v?.title ?? '', 200, `${what}.title`).trim(), markdown: text(v?.markdown ?? '', 19000, `${what}.markdown`) });

  async function loadChangeset(pid, cid, { open = false } = {}) {
    const cs = await model.changesets.get(pid, cid);
    if (!cs) throw new HttpError(404, 'Changeset not found');
    if (open && cs.status !== 'open') throw new HttpError(409, `This changeset was already ${cs.status}`);
    return cs;
  }

  /**
   * An open changeset carried onto its items as they now are, where its edits and theirs touch different lines (ADOPT-17).
   * Never saved here: an editor still typing on the text it had would otherwise send that text against the new base, and
   * propose taking the change made since back out. Adopting or accepting saves what it carried, as it decides.
   */
  const carryOnto = (pid, cs, nodes) => rebaseChangeset(cs, nodes) ?? cs;

  /**
   * What changed an item under an edit in progress, for the editor to say so: the store (marked by sync's markConflicts), or
   * the latest adoption or accepted refinement in Overworld since the edit began that touched a part in conflict, with who
   * and which behaviours, when known.
   */
  async function whoChanged(pid, cs, it, keys) {
    if (it.conflict || it.theirs) return { on: 'store' };
    const since = it.at ?? cs.createdAt ?? '';
    const touched = (picks) => expandPicks(picks, keys).filter((k) => keys.includes(k));
    let last = null;
    const consider = (by, at, picks) => {
      const hit = touched(picks);
      if (hit.length && at >= since && (!last || at > last.at)) last = { by, at, behaviours: hit.filter((k) => !k.startsWith('text:') && k !== TITLE_CHANGE && !k.startsWith('section:')) };
    };
    for (const other of await model.changesets.list(pid)) {
      if (other.id === cs.id) continue;
      for (const d of other.adopted ?? []) if (d.key === it.key) consider(d.by, d.at, d.behaviours ?? []);
      if (other.status !== 'accepted' || other.adopted?.length) continue;
      const x = other.items.find((y) => y.key === it.key && y.base);
      if (x) consider(other.author, other.acceptedAt, changeKeys(compareItems(x.base, x.after)));
    }
    return { on: 'overworld', ...(last?.by ? { by: last.by } : {}), ...(last?.behaviours.length ? { behaviours: last.behaviours } : {}) };
  }

  /** A thread's first comment: reading, dismissing and making a task act on the thread, never on one reply in it. */
  async function rootOf(pid, itemKey, id) {
    const c = await model.comments.get(pid, { itemKey, id });
    if (!c) throw new HttpError(404, 'Comment not found');
    if (c.replyTo) throw new ValidationError('that is a reply: act on its thread');
    return c;
  }

  /** One of an item's screenshots, or 404. */
  async function photoOf(pid, itemKey, id) {
    const photo = await model.photos.get(pid, { itemKey, id });
    if (!photo) throw new HttpError(404, 'That screenshot is not in this item\'s Photos');
    return photo;
  }

  /** The item a screenshot goes on, or 404. */
  async function itemOf(pid, itemKey) {
    const { nodes } = await loadProject(pid);
    const node = findItem(nodes, itemKey);
    if (!node) throw new HttpError(404, 'No such item on the map');
    return node;
  }

  /** What a request to add a screenshot says, besides its bytes: where it goes, what it is called, where it came from, who added it. */
  function photoRequest(body) {
    const itemKey = String(body?.itemKey ?? '');
    if (!KEY.test(itemKey)) throw new ValidationError('itemKey: expected issue-<number> or node-<id>');
    const source = String(body?.source ?? 'upload');
    if (!PHOTO_SOURCES.includes(source)) throw new ValidationError(`source: one of ${PHOTO_SOURCES.join(', ')}`);
    const replaces = body?.replaces == null || body.replaces === '' ? null : String(body.replaces);
    if (replaces && !/^[\w-]{1,40}$/.test(replaces)) throw new ValidationError('replaces: expected a photo id');
    if (!String(body?.by ?? '').trim()) throw new ValidationError('by: say who is adding it');
    const caption = text(body?.caption ?? '', 200, 'caption').trim();
    return { itemKey, source, by: author(body.by), ...(caption ? { caption } : {}), ...(replaces ? { replaces } : {}) };
  }

  /**
   * Keep a screenshot in an item's Photos (SHOT-04), or a newer one in an old one's place (SHOT-02): the same screenshot,
   * one version on, so the pins on it stay and read as possibly out of date until someone confirms or moves them.
   */
  async function addPhoto(pid, { itemKey, bytes, caption, source, replaces, by }) {
    await itemOf(pid, itemKey);
    const info = imageInfo(bytes);
    const at = new Date(clock()).toISOString();
    const old = replaces ? await photoOf(pid, itemKey, replaces) : null;
    const photo = old
      ? { ...old, ...info, bytes: bytes.length, version: (old.version ?? 1) + 1, ...(caption ? { caption } : {}), source, replacedBy: by, replacedAt: at }
      : { id: newId(), itemKey, ...info, bytes: bytes.length, version: 1, ...(caption ? { caption } : {}), source, addedBy: by, addedAt: at };
    await model.photos.put(pid, photo, bytes);
    return photo;
  }

  /**
   * Drop a refinement's new items, and anything inside them: they never reach the store (NEW-06).
   * @returns {Promise<{ deleted: string[], updated: object[] }>}
   */
  async function dropNew(pid, nodes, ids) {
    const doomed = new Set(ids.flatMap((id) => (nodes.some((n) => n.id === id) ? subtreeIds(nodes, id) : [])));
    if (!doomed.size) return { deleted: [], updated: [] };
    return removeNodes(pid, nodes, doomed);
  }

  /**
   * A person's yes or no to a new item of someone else's refinement, as a whole: its title and its behaviours (ADOPT-05).
   * Adopting does what accepting a person's own new item does: it joins the spec and waits for a save, which creates it
   * in the store (NEW-04). Declining drops it, and what is inside it, so it never reaches the store (NEW-06).
   */
  async function decideNew(pid, cs, entry, action, body) {
    const now = new Date(clock()).toISOString(); // the agents' clock: its standup reports what was decided since
    const { project, nodes } = await loadProject(pid);
    const node = findItem(nodes, entry.key);
    if (!node) throw new HttpError(404, 'No such item on the map');
    const behavioursOf = (n) => compareItems({ title: '', markdown: '' }, editableOf(n)).behaviours.map((b) => b.id).filter(Boolean);
    const decided = (n) => ({ key: itemKeyOf(n), nodeTitle: n.title, new: true, behaviours: behavioursOf(n), by: author(body?.by), at: now });
    let changed = [];
    let deleted = [];
    if (action === 'adopt') {
      // A new item inside a new item is part of it: the spec takes the parent first.
      const parent = nodes.find((n) => n.id === node.parentId);
      if (parent?.refinement) throw new HttpError(409, `Adopt “${parent.title}” first: this item is inside it, and it is new too`);
      if (!editableOf(node).title.trim()) throw new ValidationError('a new item needs a title');
      const store = stores.forProject(project);
      const { refinement, ...adopted } = node;
      changed = [{ ...adopted, status: openQuestions(editableOf(node).markdown) ? 'needs_decision' : (node.adoptAs ?? node.status), updatedAt: now, ...(store ? { sync: 'unsaved' } : {}) }];
      delete changed[0].adoptAs;
      await model.nodes.put(pid, changed);
      await touchProject(project, nodes.map((n) => (n.id === node.id ? changed[0] : n)));
      cs.items = cs.items.filter((it) => it.key !== entry.key);
      cs.adopted = [...(cs.adopted ?? []), decided(node)];
    } else {
      const reason = text(body?.reason ?? '', 2000, 'reason').trim();
      const inside = new Set(subtreeIds(nodes, node.id));
      const gone = nodes.filter((n) => inside.has(n.id) && n.refinement === cs.id);
      ({ deleted } = await dropNew(pid, nodes, [node.id]));
      cs = await model.changesets.get(pid, cs.id); // dropping took them out of it
      cs.declined = [...(cs.declined ?? []), ...gone.map((n) => ({ ...decided(n), reason }))];
    }
    cs.updatedAt = now;
    if (!cs.items.length) Object.assign(cs, cs.adopted?.length ? { status: 'accepted', acceptedAt: now } : { status: 'declined' });
    await model.changesets.put(pid, cs);
    return { changeset: cs, nodes: changed, deleted };
  }

  /** Delete nodes, the links to them, and any refinement's mention of them. */
  async function removeNodes(pid, nodes, doomed) {
    await model.nodes.delete(pid, [...doomed]);
    const now = new Date().toISOString();
    const updated = nodes
      .filter((n) => !doomed.has(n.id) && n.links?.some((l) => doomed.has(l.to)))
      .map((n) => ({ ...n, links: n.links.filter((l) => !doomed.has(l.to)), updatedAt: now }));
    if (updated.length) await model.nodes.put(pid, updated);
    const gone = new Set(nodes.filter((n) => doomed.has(n.id)).map(itemKeyOf));
    for (const cs of await model.changesets.list(pid)) {
      if (cs.status !== 'open' || !cs.items.some((it) => it.new && gone.has(it.key))) continue;
      await model.changesets.put(pid, { ...cs, items: cs.items.filter((it) => !(it.new && gone.has(it.key))), updatedAt: now });
    }
    const { project } = await loadProject(pid);
    await touchProject(project, nodes.filter((n) => !doomed.has(n.id)).map((n) => updated.find((u) => u.id === n.id) ?? n));
    return { deleted: [...doomed], updated };
  }

  /** How a new item's head names its parent: the store's mention, an issue number, #new-<id> for one made here, or nothing for a plain area. */
  function partOf(store, parent) {
    const ref = store?.refOf(parent);
    if (ref) return store.mention(ref);
    const issue = issueOf(parent);
    if (issue) return `#${issue.number}`;
    return parent.refinement || parent.sync ? `#new-${parent.id}` : '';
  }

  /**
   * Change an item's text in place, the way accepting an edit does: it waits for a save (SYNC-07). Asking and answering a
   * question are such changes (ANSWER-01, ANSWER-07). Each open refinement of the item gets the same change, so what it
   * proposes is still proposed against the item as it now is, and no question leaves it a conflict.
   * @param {(markdown: string) => string | null} change  the new markdown, or null if it can't be made
   * @returns {Promise<{ node: object, changesets: object[] }>}
   */
  async function rewrite(pid, itemKey, change) {
    const { project, nodes } = await loadProject(pid);
    const node = findItem(nodes, itemKey);
    if (!node) throw new HttpError(404, 'No such item on the map');
    const before = editableOf(node);
    const markdown = change(before.markdown);
    if (markdown == null) throw new HttpError(404, 'That question is no longer in its item\'s Open questions');
    const now = new Date(clock()).toISOString();
    const after = { title: before.title, markdown };
    // A new item is part of its refinement, which adopts it (NEW-03): its state waits for that.
    const changed = node.refinement ? { ...applyTo(node, after, now), status: node.status } : markEdited(node, applyTo(node, after, now), stores.forProject(project));
    await model.nodes.put(pid, [changed]);
    await touchProject(project, nodes.map((n) => (n.id === node.id ? changed : n)));
    const carried = [];
    // Every open version of the item takes the change too, wherever it holds the same question (ANSWER-01), whatever text it
    // started from: adopting a version written before an answer must never take the answer out again.
    for (const cs of await model.changesets.list(pid)) {
      const at = cs.status === 'open' ? cs.items.findIndex((it) => it.key === itemKey && !it.new) : -1;
      if (at < 0) continue;
      const it = cs.items[at];
      const theirs = change(it.after.markdown);
      const current = same(it.base, before);
      if (!current && theirs == null) continue;
      const base = current ? after : it.base && change(it.base.markdown) != null ? { ...it.base, markdown: change(it.base.markdown) } : it.base;
      cs.items[at] = { ...it, base, after: theirs == null ? it.after : { ...it.after, markdown: theirs } };
      if (same(cs.items[at].base, cs.items[at].after)) cs.items.splice(at, 1);
      cs.updatedAt = now;
      await model.changesets.put(pid, cs);
      carried.push(cs);
    }
    return { node: changed, changesets: carried };
  }

  const routes = [
    ['GET', /^\/api\/health$/, async () => ({ ok: true, auth: Boolean(expected || auth), signIn }), { public: true }],

    // Who is signed in, if anyone (AUTH-07): the app writes as them, and offers to sign out.
    ['GET', /^\/api\/session$/, async ({ person }) => ({ ok: true, signIn, ...(person ? { person: { name: nameOf(person), login: person.profile?.login ?? null, picture: person.profile?.picture ?? null } } : {}) })],

    [
      'GET',
      /^\/api\/projects$/,
      async () => {
        let projects = await model.projects.list();
        if (!projects.length && !(await model.flags.has('seeded'))) {
          const { project } = await saveNewProject(demoProject(), 'demo');
          await model.flags.set('seeded');
          projects = [project];
        }
        return { projects };
      },
    ],

    [
      'POST',
      /^\/api\/projects$/,
      async ({ body }) => {
        const data = body?.template === 'demo' ? demoProject() : blankProject(body?.title || 'New project', body?.summary ?? '');
        return saveNewProject(data, body?.template === 'demo' ? 'demo' : 'blank');
      },
      { status: 201 },
    ],

    ['GET', /^\/api\/projects\/([\w-]+)$/, async ({ params: [pid] }) => loadProject(pid)],

    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)$/,
      async ({ params: [pid] }) => {
        const { project } = await loadProject(pid);
        await model.agents.revokeAll(pid);
        await model.projects.delete(pid);
        const store = stores.forProject(project);
        if (store) await model.links.unlink(store.key, pid);
        return { deleted: pid };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/nodes$/,
      async ({ params: [pid], body }) => {
        const { project, nodes } = await loadProject(pid);
        const incoming = Array.isArray(body?.nodes) ? body.nodes : [body?.node ?? body];
        if (incoming.length > 500) throw new ValidationError('at most 500 nodes per request');
        const known = new Set(nodes.map((n) => n.id));
        const now = new Date().toISOString();
        const created = [];
        for (const raw of incoming) {
          const clean = sanitizeNode(raw);
          const id = typeof raw?.id === 'string' && /^[\w-]{4,64}$/.test(raw.id) && !known.has(raw.id) ? raw.id : newId();
          if (clean.kind === 'project') clean.kind = 'area';
          const node = { ...clean, id, parentId: known.has(clean.parentId) ? clean.parentId : ROOT_ID, createdAt: now, updatedAt: now };
          node.links = node.links.filter((l) => known.has(l.to) && l.to !== id);
          known.add(id);
          created.push(node);
        }
        await model.nodes.put(pid, created);
        const updatedProject = await touchProject(project, [...nodes, ...created]);
        return { nodes: created, project: updatedProject };
      },
      { status: 201 },
    ],

    [
      'PATCH',
      /^\/api\/projects\/([\w-]+)\/nodes\/([\w-]+)$/,
      async ({ params: [pid, nid], body }) => {
        const { project, nodes } = await loadProject(pid);
        const current = nodes.find((n) => n.id === nid);
        if (!current) throw new HttpError(404, 'Node not found');
        const patch = sanitizeNode(body ?? {}, { partial: true });
        if (nid === ROOT_ID) {
          delete patch.parentId;
          delete patch.kind;
        } else if ('parentId' in patch) {
          if (!nodes.some((n) => n.id === patch.parentId)) throw new ValidationError('parentId: no such node');
          if (subtreeIds(nodes, nid).includes(patch.parentId)) throw new ValidationError('parentId: cannot move a node inside itself');
        }
        if (patch.kind === 'project') delete patch.kind;
        if (typeof patch.body === 'string') patch.body = (await numberNew(model, pid, { markdown: patch.body, title: patch.title ?? current.title, nodes })).markdown; // #13 ADOPT-11
        if (patch.links) {
          // A link to an item marked for deletion would point at a hole in a week (#641 LIFE-13).
          const going = nodes.find((n) => isMarked(n) && patch.links.some((l) => l.to === n.id) && !current.links?.some((l) => l.to === n.id));
          if (going) throw new HttpError(409, `${going.title}: ${toBeDeleted(going)}`);
          const known = new Set(nodes.map((n) => n.id));
          patch.links = patch.links.filter((l) => known.has(l.to) && l.to !== nid);
        }
        let node = { ...current, ...patch, id: nid, updatedAt: new Date().toISOString() };
        // A change to what the store holds (its text, its state or its priority) waits for a save (SYNC-07, SYNC-15).
        if (['title', 'body', 'status', 'priority'].some((k) => k in patch && patch[k] !== current[k])) node = markEdited(current, node, stores.forProject(project));
        await model.nodes.put(pid, [node]);
        const all = nodes.map((n) => (n.id === nid ? node : n));
        const updatedProject = await touchProject(project, all);
        return { node, project: updatedProject };
      },
    ],

    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/nodes\/([\w-]+)$/,
      async ({ params: [pid, nid] }) => {
        if (nid === ROOT_ID) throw new ValidationError('the project root cannot be deleted');
        const { project, nodes } = await loadProject(pid);
        if (!nodes.some((n) => n.id === nid)) throw new HttpError(404, 'Node not found');
        const { deleted, updated } = await removeNodes(pid, nodes, new Set(subtreeIds(nodes, nid)));
        return { deleted, updated, project: await model.projects.get(project.id) };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/nodes\/([\w-]+)\/delete$/,
      // Mark an archived item for deletion (#641): nothing reads it from now (LIFE-11), its links go and the mentions of it in
      // other items' text are proposed for removal in one refinement (LIFE-12), and in a week Overworld forgets it (LIFE-14).
      async ({ params: [pid, nid] }) => {
        const { project, nodes } = await loadProject(pid);
        const node = nodes.find((n) => n.id === nid);
        if (!node) throw new HttpError(404, 'Node not found');
        if (node.status !== 'rejected') throw new HttpError(409, 'Only an archived item can be marked for deletion: archive it first');
        if (isMarked(node)) return { node, updated: [], changeset: null };
        const now = new Date(clock()).toISOString();
        const marked = { ...node, links: [], deleteAt: deleteAtFrom(clock()), updatedAt: now };
        const updated = nodes
          .filter((n) => n.id !== nid && n.links?.some((l) => l.to === nid))
          .map((n) => ({ ...n, links: n.links.filter((l) => l.to !== nid), updatedAt: now }));
        await model.nodes.put(pid, [marked, ...updated]);
        const number = issueOf(node)?.number;
        let changeset = null;
        if (number) {
          const items = nodes
            .filter((n) => n.id !== nid && n.id !== ROOT_ID && !n.refinement && !isMarked(n) && n.status !== 'rejected')
            .map((n) => {
              const base = editableOf(n);
              const markdown = withoutMention(base.markdown, number, node.title);
              return markdown == null ? null : { key: itemKeyOf(n), nodeTitle: n.title, base, after: { ...base, markdown }, at: now };
            })
            .filter(Boolean);
          if (items.length) {
            const scope = nodes.find((n) => n.id === ROOT_ID);
            changeset = { id: newId(), scopeId: scope.id, scopeTitle: scope.title, status: 'open', author: 'Overworld', report: true, items, createdAt: now, updatedAt: now };
            await model.changesets.put(pid, changeset);
          }
        }
        await touchProject(project, nodes.map((n) => (n.id === nid ? marked : (updated.find((u) => u.id === n.id) ?? n))));
        return { node: marked, updated, changeset };
      },
    ],

    // ---- Changesets: edits to several items of an area, accepted or discarded together ----

    // A one-time ticket to open the project's live connection (#572 LIVE-16), which hears of every change at once. A browser
    // can't set headers on a WebSocket, so the page asks here, signed in as it is for every call, and opens it with this.
    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/live\/ticket$/,
      async ({ params: [pid], body, person }) => {
        await loadProjectHead(pid);
        if (!liveUrl) return { ticket: null, url: null };
        const name = person ? nameOf(person) : text(body?.name ?? '', 80, 'name').trim() || 'Someone';
        return { ticket: await model.live.ticket(pid, { name, kind: 'person' }), url: liveUrl };
      },
    ],

    // Everything an open page shows, in one request (#13 LIVE-19): when the map moves, a page catches up with one call, not
    // one per part, so a few open pages never crowd the server. Each part answers as its own route would, with the same
    // rights; `parts` picks some, and `item` adds that item's comments. `have` lists what the page already holds
    // (part:version, from `versions`), and a part that hasn't moved since is left out and named in `same`: a comment
    // never resends the whole map.
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/catch-up$/,
      async ({ params: [pid], headers, query }) => {
        const have = new Map(String(query.have ?? '').split(',').filter(Boolean).map((h) => h.split(':')));
        const all = { project: '', claims: '/claims', changesets: '/changesets', notes: '/notes', builds: '/builds' };
        const want = query.parts ? String(query.parts).split(',').filter((p) => p in all || p === 'comments') : [...Object.keys(all), 'comments'];
        const item = /^(issue-\d+|node-[\w-]+)$/.test(String(query.item ?? '')) ? query.item : null;
        const out = {}, versions = {}, same = [];
        await Promise.all(
          want
            .filter((part) => part !== 'comments' || item)
            .map(async (part) => {
              const path = `/api/projects/${pid}${part === 'comments' ? `/comments/${item}` : all[part]}`;
              const res = await handle({ method: 'GET', path, headers });
              if (res.status !== 200) return void (out[part] = { error: res.body?.error ?? 'Failed', status: res.status });
              const v = createHash('sha1').update(JSON.stringify(res.body)).digest('base64url').slice(0, 12);
              versions[part] = v;
              if (have.get(part) === v) same.push(part);
              else out[part] = res.body;
            }),
        );
        return { ...out, versions, same };
      },
    ],

    // Where the project's pulse is (#13 ADOPT-23): an open page reads it every second or two and reloads when it moves.
    ['GET', /^\/api\/projects\/([\w-]+)\/pulse$/, async ({ params: [pid] }) => ({ pulse: await model.pulse.get(pid) })],
    // Open refinements come carried onto their items as they now are, so a change made since is never hidden from them (#13 ADOPT-17).
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/changesets$/,
      async ({ params: [pid] }) => {
        const all = await model.changesets.list(pid);
        if (!all.some((cs) => cs.status === 'open')) return { changesets: all };
        const { nodes } = await loadProject(pid);
        // A part changed since it was proposed says who changed it, so the diff can mark whose words are whose (Ken, 2026-11-29).
        const marked = async (cs) => {
          const carried = carryOnto(pid, cs, nodes);
          const clashing = new Set(conflictsOf(carried, nodes).map((it) => it.key));
          if (!clashing.size) return carried;
          const items = await Promise.all(
            carried.items.map(async (it) => {
              const node = !it.new && clashing.has(it.key) ? findItem(nodes, it.key) : null; // a new item, or one gone from the map, has nothing newer
              return node ? { ...it, changedBy: await whoChanged(pid, carried, it, conflictKeys(partsAgainst(it, node))) } : it;
            }),
          );
          return { ...carried, items };
        };
        return { changesets: await Promise.all(all.map((cs) => (cs.status === 'open' ? marked(cs) : cs))) };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/changesets$/,
      async ({ params: [pid], body }) => {
        const { nodes } = await loadProject(pid);
        const scope = nodes.find((n) => n.id === body?.scopeId) ?? nodes.find((n) => n.id === ROOT_ID);
        const now = new Date().toISOString();
        const changeset = { id: newId(), scopeId: scope.id, scopeTitle: scope.title, status: 'open', author: author(body?.author), items: [], createdAt: now, updatedAt: now };
        await model.changesets.put(pid, changeset);
        return { changeset };
      },
      { status: 201 },
    ],

    [
      'PUT',
      /^\/api\/projects\/([\w-]+)\/changesets\/([\w-]+)\/items$/,
      // Record one item's edits. Its base is what the map holds now, the first time it's edited.
      async ({ params: [pid, cid], body }) => {
        const cs = await loadChangeset(pid, cid, { open: true });
        const key = String(body?.key ?? '');
        if (!KEY.test(key)) throw new ValidationError('key: expected issue-<number> or node-<id>');
        const { nodes } = await loadProject(pid);
        const node = findItem(nodes, key);
        if (!node) throw new HttpError(404, 'No such item on the map');
        const asked = version(body, 'item');
        if (!asked.title) throw new ValidationError('title: required');
        if (typeof body?.agent === 'string' && byAgent(body.agent) && settledAbove(nodes, node)) throw new HttpError(409, settledMessage(settledAbove(nodes, node)));
        if (node.refinement && node.refinement !== cs.id) throw new HttpError(409, 'This item is new in another refinement: it changes there until that one is adopted');
        // Its new behaviours get their numbers now, on their first save (#13 ADOPT-11), and the answer says which.
        const was = cs.items.find((it) => it.key === key);
        const { markdown, given } = await numberNew(model, pid, { markdown: asked.markdown, title: asked.title, nodes, memo: was?.numbered });
        const after = { ...asked, markdown };
        const numbered = given.length ? { numbered: given } : {};
        const remember = (it) => (given.some((g) => g.placeholder) ? { ...it, numbered: memoOf(given, it.numbered) } : it);
        if (node.refinement) {
          // A new item has no spec to protect: its edits change it in place, and everyone sees them (NEW-03).
          const changed = { ...applyTo(node, after, new Date().toISOString()), status: node.status };
          if (/^Kind:\s*Epic\b/im.test(after.markdown)) changed.kind = 'epic';
          await model.nodes.put(pid, [changed]);
          cs.items = cs.items.map((it) => (it.key === key ? remember({ ...it, nodeTitle: changed.title }) : it));
          cs.updatedAt = changed.updatedAt;
          await model.changesets.put(pid, cs);
          return { changeset: cs, node: changed, ...numbered };
        }
        const at = cs.items.findIndex((it) => it.key === key);
        // A whole new text, written after reading the item as it is now (an agent's revision, ADOPT-13), is based on
        // that, so an edit made since the refinement opened doesn't leave it a conflict that can never be adopted.
        const rebased = Boolean(body?.rebase) && at >= 0 && !same(cs.items[at].base, editableOf(node));
        const base = at >= 0 && !rebased ? cs.items[at].base : editableOf(node);
        const agentSaid = typeof body?.agent === 'string' && byAgent(body.agent);
        // An agent answering a person's edit never takes it out of their refinement (ADOPT-20): a text that is the item as it
        // is (or as it was) proposes nothing, so it is refused, and the person's edit stays as they left it.
        if (at >= 0 && agentSaid && !byAgent(cs.author) && !changeKeys(compareItems(base, after)).length) {
          throw new HttpError(409, `That text is the item as it is, so it would take ${cs.author}'s edit out of their refinement. Propose only what you change, on top of their text: their edit stays as it is.`);
        }
        if (same(base, after)) {
          if (at >= 0) cs.items.splice(at, 1);
        } else if (at >= 0) {
          const { conflict, theirs, ...kept } = cs.items[at];
          cs.items[at] = remember(rebased ? { ...kept, base, after } : { ...cs.items[at], after });
        } else cs.items.push(remember({ key, nodeTitle: node.title, base, after, at: new Date().toISOString() })); // `at`: waiting since (#62 REVIEW-02)
        cs.updatedAt = new Date().toISOString();
        // Whose turn it is (ADOPT-20): an agent writing into a person's refinement has looked at it; a person's own edit
        // goes to an agent, through the agents' queue, and waits for one to look again whatever it had marked ready.
        const entry = cs.items.find((it) => it.key === key);
        const agentSays = typeof body?.agent === 'string' && byAgent(body.agent) ? body.agent : null;
        // A person's edit is theirs while they write it: shared as they type, and handed to an agent only when they say Refine.
        if (entry && agentSays) entry.looked = { by: agentSays, at: cs.updatedAt };
        else if (entry && !byAgent(cs.author) && !cs.report) {
          delete entry.looked;
          delete entry.readyForAdoption;
          delete entry.handed;
          entry.writing = true;
        }
        await model.changesets.put(pid, cs);
        return { changeset: cs, ...(rebased ? { rebased: true } : {}), ...numbered };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/changesets\/([\w-]+)\/new$/,
      // A new item in an area (NEW-01): on the map at once, in the strict shape's template, part of this refinement (NEW-02).
      async ({ params: [pid, cid], body }) => {
        const cs = await loadChangeset(pid, cid, { open: true });
        const { project, nodes } = await loadProject(pid);
        const parent = nodes.find((n) => n.id === body?.parentId) ?? findItem(nodes, String(body?.parentId ?? '')) ?? nodes.find((n) => n.id === cs.scopeId);
        if (!parent) throw new HttpError(404, 'No such place on the map');
        if (typeof body?.agent === 'string' && byAgent(body.agent) && settledAbove(nodes, parent)) throw new HttpError(409, settledMessage(settledAbove(nodes, parent)));
        // A behaviour is saved before more work is added to it: a child under one the store hasn't given an ID yet would
        // name an unsaved key. One drafted in this same refinement is fine; it is saved with it (#571 BEH-07).
        const store = stores.forProject(project);
        if (store && parent.parentId && !store.refOf(parent) && parent.refinement !== cs.id) throw new HttpError(409, `Save ${parent.title} first: a behaviour is saved before more work is added to it`);
        const kind = KINDS.includes(body?.kind) && !['project', 'area'].includes(body.kind) ? body.kind : 'task';
        const now = new Date().toISOString();
        const title = text(body?.title ?? '', 200, 'title').trim() || `New ${kind}`;
        const asked = body?.markdown != null ? text(body.markdown, 19000, 'markdown') : newItemMarkdown({ kind, partOf: partOf(stores.forProject(project), parent), place: placeOf(editableOf(parent).markdown) });
        const { markdown, given } = await numberNew(model, pid, { markdown: asked, title, nodes }); // #13 ADOPT-11
        const id = newId();
        const node = { ...applyTo({ ...sanitizeNode({ kind, title, status: 'idea', tags: kind === 'story' ? ['new-feature'] : [] }), id, parentId: parent.id, createdAt: now }, { title, markdown }, now), status: 'idea', refinement: cs.id, ...(['ready', 'in_progress'].includes(body?.adoptAs) ? { adoptAs: 'ready' } : {}) };
        await model.nodes.put(pid, [node]);
        cs.items.push({ key: itemKeyOf(node), nodeTitle: node.title, new: true, at: now, ...(given.some((g) => g.placeholder) ? { numbered: memoOf(given) } : {}) });
        cs.updatedAt = now;
        await model.changesets.put(pid, cs);
        await touchProject(project, [...nodes, node]);
        return { changeset: cs, node, ...(given.length ? { numbered: given } : {}) };
      },
      { status: 201 },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/reports$/,
      // A bug report (REPORT-04, REPORT-05): a draft bug in its own refinement, under the place the reporter confirmed, and a
      // thread on it addressed to agents, who ask there until the bug is exact and then triage it. Its screenshots follow.
      async ({ params: [pid], body }) => {
        const { project, nodes } = await loadProject(pid);
        const parent = nodes.find((n) => n.id === body?.parentId) ?? findItem(nodes, String(body?.parentId ?? '')) ?? nodes.find((n) => n.id === ROOT_ID);
        if (!parent) throw new HttpError(404, 'No such place on the map');
        const said = text(body?.text ?? '', 12000, 'text').trim();
        if (!said) throw new ValidationError('text: say what happened');
        if (!String(body?.author ?? '').trim()) throw new ValidationError('author: say who is reporting');
        const writer = author(body.author);
        const title = text(body?.title ?? '', 200, 'title').trim() || said.split('\n')[0].replace(/[#*_`>]/g, '').trim().slice(0, 120) || 'Bug report';
        const ids = [...new Set((Array.isArray(body?.behaviours) ? body.behaviours : []).map(String).filter((id) => /^[A-Z][A-Z0-9]*(?:-[A-Z][A-Z0-9]*)*-\d+$/.test(id)))].slice(0, 20);
        const near = [...new Set((Array.isArray(body?.items) ? body.items : []).map(String))].map((k) => findItem(nodes, k)).filter((n) => n && n.id !== parent.id).slice(0, 10);
        const breaks = ids.length ? `\n\nIt seems to break ${ids.length === 1 ? ids[0] : `${ids.slice(0, -1).join(', ')} and ${ids.at(-1)}`}.` : '';
        const base = newItemMarkdown({ kind: 'bug', partOf: partOf(stores.forProject(project), parent), place: placeOf(editableOf(parent).markdown) });
        const markdown = base
          .replace(/## Why\n\n<!--[\s\S]*?-->/, `## Why\n\n${said}${breaks}`)
          .replace(/## Behaviours\n\n<!--[\s\S]*?-->/, '## Behaviours\n\n<!-- Triage writes the bug here, by the ID of the behaviour it breaks: Given … when … (the steps) then … (expected); now … (actual). -->');
        const now = new Date(clock()).toISOString();
        const cs = { id: newId(), scopeId: parent.id, scopeTitle: parent.title, status: 'open', author: writer, report: true, items: [], createdAt: now, updatedAt: now };
        const id = newId();
        const links = near.map((n) => ({ to: n.id, type: 'relates' }));
        const node = { ...applyTo({ ...sanitizeNode({ kind: 'bug', title, status: 'idea', links }), id, parentId: parent.id, createdAt: now }, { title, markdown }, now), status: 'idea', refinement: cs.id };
        cs.items.push({ key: itemKeyOf(node), nodeTitle: node.title, new: true, at: now });
        await model.nodes.put(pid, [node]);
        await model.changesets.put(pid, cs);
        await touchProject(project, [...nodes, node]);
        // The thread the conversation happens in: addressed to any agent, which gets it first, with the triage prompt (REPORT-05).
        const comment = {
          id: commentId(),
          itemKey: itemKeyOf(node),
          anchor: { on: 'place' },
          text: '@Claude A new bug report to triage. Ask me here whatever you need to make it exact.',
          to: [{ name: 'Claude', agent: true }],
          report: true,
          author: writer,
          readBy: [writer],
          createdAt: now,
          delivery: { state: 'waiting', for: 'any agent', at: now, since: now },
        };
        await model.comments.put(pid, comment);
        await model.queue.add(pid, { id: comment.id, kind: 'comment', itemKey: comment.itemKey, at: new Date(clock()).toISOString(), by: writer });
        return { changeset: cs, node, comment: annotationOf(comment) };
      },
      { status: 201 },
    ],

    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/changesets\/([\w-]+)\/items\/(issue-\d+|node-[\w-]+)$/,
      // Take an item out of a refinement: its edits go, and a new item goes altogether, never reaching the store (NEW-06).
      async ({ params: [pid, cid, key] }) => {
        const cs = await loadChangeset(pid, cid, { open: true });
        const entry = cs.items.find((it) => it.key === key);
        if (!entry) throw new HttpError(404, 'That item is not in this refinement');
        if (!entry.new) {
          cs.items = cs.items.filter((it) => it.key !== key);
          cs.updatedAt = new Date().toISOString();
          await model.changesets.put(pid, cs);
          return { changeset: cs, deleted: [], updated: [] };
        }
        const { nodes } = await loadProject(pid);
        const node = findItem(nodes, key);
        const dropped = await dropNew(pid, nodes, node ? [node.id] : []);
        if (!node) await model.changesets.put(pid, { ...cs, items: cs.items.filter((it) => it.key !== key) });
        return { changeset: await model.changesets.get(pid, cid), ...dropped };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/changesets\/([\w-]+)\/items\/(issue-\d+|node-[\w-]+)\/refine$/,
      // Refine (Ken, 2026-11-28): the person has finished their thought and wants it refined. Their edit, with `note` as the
      // instruction if they gave one ("this duplicates #12", "do it this way"), goes to an agent; it is the agent's turn.
      async ({ params: [pid, cid, key], body }) => {
        const cs = await loadChangeset(pid, cid, { open: true });
        const entry = cs.items.find((it) => it.key === key);
        if (!entry) throw new HttpError(404, 'That item is not in this refinement');
        if (byAgent(cs.author)) throw new ValidationError("an agent's proposal is refined by commenting on it: its author revises it");
        const now = new Date().toISOString();
        const note = body?.note == null ? '' : text(body.note, 2000, 'note').trim();
        delete entry.writing;
        delete entry.looked;
        delete entry.readyForAdoption;
        entry.handed = { at: now, ...(note ? { note } : {}) };
        cs.updatedAt = now;
        await model.changesets.put(pid, cs);
        const id = `edit-${cs.id}-${key}`;
        await model.queue.add(pid, { id, kind: 'edit', changeset: cs.id, itemKey: key, at: new Date(clock()).toISOString(), by: cs.author }); // the agents' clock orders the queue
        return { changeset: cs };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/changesets\/([\w-]+)\/items\/(issue-\d+|node-[\w-]+)\/(adopt|decline)$/,
      // A person's yes or no to someone else's refinement of an item, one behaviour at a time (ADOPT-05): `behaviours`
      // lists the ticked changes (behaviour IDs, 'title', and 'section:Why' and the like, each decided on its own; 'other'
      // still means the title and every section), and without it, all of them. Adopting merges just those into the item, which waits for a save like any accepted edit (SYNC-07);
      // declining takes them out of the proposal, with a reason its author sees at standup. The item stays in the
      // refinement until nothing is left in it, and the refinement until no item is (ADOPT-06).
      // Agents have no tool that reaches this (ADOPT-10).
      async ({ params: [pid, cid, key, action], body }) => {
        const { project, nodes } = await loadProject(pid);
        const cs = carryOnto(pid, await loadChangeset(pid, cid, { open: true }), nodes);
        const entry = cs.items.find((it) => it.key === key);
        if (!entry) throw new HttpError(404, 'That item is not in this refinement');
        if (entry.new) return decideNew(pid, cs, entry, action, body);
        const now = new Date(clock()).toISOString(); // the agents' clock: its standup reports what was decided since
        const by = author(body?.by);
        const before = findItem(nodes, key);
        if (!before) throw new HttpError(404, 'No such item on the map');
        // What it changes is what it changed from its base (ADOPT-17): a part it didn't touch is never adopted over the item.
        const base = entry.base ?? null;
        const diff = compareItems(editableOf(before), entry.after, base);
        const all = changeKeys(diff);
        if (body?.behaviours != null && !Array.isArray(body.behaviours)) throw new ValidationError('behaviours: expected a list of behaviour IDs');
        // 'other' (an older client's tick) is every title and section change at once.
        const picks = body?.behaviours == null ? all : expandPicks(body.behaviours.map(String), all);
        if (!picks.length && all.length) throw new ValidationError('behaviours: tick at least one');
        const unknown = picks.filter((p) => !all.includes(p));
        if (unknown.length) throw new ValidationError(`behaviours: not changed in this refinement: ${unknown.join(', ')}`);
        const whole = all.every((p) => picks.includes(p));
        let changed = [];
        let clashes = [];
        if (action === 'adopt') {
          // Open questions don't hold it back: they show as badges, and are answered in their threads (ADOPT-08).
          // A part that changed since it was proposed is never a block (Ken, 2026-11-29: a conversation, not a dictatorship): the
          // person saw both, and what they adopt replaces the newer words. The log keeps which parts it replaced.
          clashes = base ? conflictKeys(diff).filter((k) => picks.includes(k)) : conflictsOf({ items: [entry] }, nodes).length ? picks : [];
          const adopted = !base && whole ? entry.after : mergeChanges(editableOf(before), entry.after, picks, base);
          changed = [markEdited(before, applyTo(before, adopted, now), stores.forProject(project))];
          await model.nodes.put(pid, changed);
          await touchProject(project, nodes.map((n) => (n.id === before.id ? changed[0] : n)));
          // What is left is proposed against the item as it now is.
          entry.base = base ? mergeChanges(base, entry.after, picks, base) : editableOf(changed[0]);
        } else entry.after = mergeChanges(entry.after, base ?? editableOf(before), picks); // declined: back to what it started from
        const ready = entry.readyForAdoption?.filter((id) => picks.includes(id)) ?? [];
        const decided = { key, nodeTitle: entry.nodeTitle, behaviours: picks, by, at: now, ...(ready.length ? { readyForAdoption: ready } : {}), ...(clashes.length ? { replacedNewer: clashes } : {}) };
        if (action === 'adopt') cs.adopted = [...(cs.adopted ?? []), decided];
        // A person's adoption is news to the agents working there (QUEUE-01): it joins their queue until one has seen it.
        if (action === 'adopt') await model.queue.add(pid, { id: `adopted-${cs.id}-${key}-${now}`, kind: 'adoption', itemKey: key, changeset: cs.id, behaviours: picks, at: now, by });
        else cs.declined = [...(cs.declined ?? []), { ...decided, reason: text(body?.reason ?? '', 2000, 'reason').trim() }];
        const spec = changed[0] ? editableOf(changed[0]) : editableOf(before);
        const left = whole ? [] : changeKeys(compareItems(spec, entry.after, entry.base ?? null));
        if (left.length) {
          entry.readyForAdoption = entry.readyForAdoption?.filter((id) => left.includes(id));
          if (!entry.readyForAdoption?.length) delete entry.readyForAdoption;
        } else cs.items = cs.items.filter((it) => it.key !== key);
        cs.updatedAt = now;
        // A refinement with nothing left in it is closed: adopted if anything in it was.
        if (!cs.items.length) Object.assign(cs, cs.adopted?.length ? { status: 'accepted', acceptedAt: now } : { status: 'declined' });
        await model.changesets.put(pid, cs);
        return { changeset: cs, nodes: changed };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/changesets\/([\w-]+)\/(accept|discard)$/,
      async ({ params: [pid, cid, action] }) => {
        let cs = await loadChangeset(pid, cid, { open: true });
        const now = new Date().toISOString();
        if (action === 'discard') {
          // The refinement's new items go with it (NEW-06).
          const { nodes } = await loadProject(pid);
          const made = nodes.filter((n) => n.refinement === cs.id).map((n) => n.id);
          const { deleted, updated } = await dropNew(pid, nodes, made);
          Object.assign(cs, { status: 'discarded', updatedAt: now });
          await model.changesets.put(pid, cs);
          return { changeset: cs, nodes: updated, deleted };
        }
        if (!cs.items.length) throw new ValidationError('nothing to accept: this changeset has no edits');
        const { project, nodes } = await loadProject(pid);
        cs = carryOnto(pid, cs, nodes);
        const untitled = nodes.filter((n) => n.refinement === cs.id && !editableOf(n).title.trim());
        if (untitled.length) throw new ValidationError('every new item needs a title');
        // A part both changed is never a block (Ken, 2026-11-29): accepting takes this refinement's words there, and says over whose.
        const conflicts = conflictsOf(cs, nodes);
        const changedBy = Object.fromEntries(await Promise.all(conflicts.map(async (it) => [it.key, await whoChanged(pid, cs, it, findItem(nodes, it.key) ? conflictKeys(partsAgainst(it, findItem(nodes, it.key))) : [])])));
        if (conflicts.length) cs.replacedNewer = changedBy;
        // Accepting changes the map, part by part: what each edit changed from its base, over the item as it is now.
        // Items from a store are then unsaved: nothing reaches the store until a save (SYNC-07).
        const store = stores.forProject(project);
        // An item gone from the map since (deleted, or forgotten) has nothing to take the edit: it is left out, never a crash.
        const edits = cs.items.filter((it) => !it.new && findItem(nodes, it.key) && changeKeys(partsAgainst(it, findItem(nodes, it.key))).length).map((it) => {
          const before = findItem(nodes, it.key);
          return markEdited(before, applyTo(before, mergedOnto(it, before), now), store);
        });
        // New items join the spec, and wait for a save like any accepted edit: a save creates them in the store (NEW-04).
        const adopted = nodes.filter((n) => n.refinement === cs.id).map(({ refinement, ...n }) => ({ ...n, status: openQuestions(editableOf(n).markdown) ? 'needs_decision' : n.status, updatedAt: now, ...(store ? { sync: 'unsaved' } : {}) }));
        const changed = [...adopted, ...edits];
        await model.nodes.put(pid, changed);
        const byId = new Map(changed.map((n) => [n.id, n]));
        await touchProject(project, nodes.map((n) => byId.get(n.id) ?? n));
        Object.assign(cs, { status: 'accepted', acceptedAt: now, updatedAt: now });
        await model.changesets.put(pid, cs);
        // Adopting it applies the answers it carries, and an item with nothing else open comes back ready (ANSWER-04).
        // The comments it acted on stay where they are: adopting dismisses nothing (NOTE-19, NOTE-05).
        const { applied, ready } = await settleAnswers(model, pid, cs, nodes, changed, now);
        const marked = ready.filter((n) => n.status !== 'ready').map((n) => markEdited(n, { ...n, status: 'ready', updatedAt: now }, store));
        if (marked.length) await model.nodes.put(pid, marked);
        return { changeset: cs, nodes: changed.map((n) => marked.find((m) => m.id === n.id) ?? n), ...(applied.length ? { applied } : {}) };
      },
    ],

    // ---- Comments (#15): anchored to the words, block, section or place they are about; no kinds ----

    ['GET', /^\/api\/projects\/([\w-]+)\/comments$/, async ({ params: [pid] }) => ({ comments: (await model.comments.list(pid)).map(annotationOf) })],
    // What the map badges (NOTE-03, NOTE-04): comments not dismissed, by item, and who has read them all, without sending every thread.
    // Beside them, the open questions waiting on someone (#62 REVIEW-02), from the items' Open questions sections: asked and
    // not answered, or answered and not yet written in. Comments are never among them (NOTE-22).
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/notes$/,
      async ({ params: [pid] }) => {
        const { nodes } = await loadProject(pid);
        const questions = {};
        const byKey = new Map(nodes.map((n) => [itemKeyOf(n), n]));
        for (const q of await questionsOnMap(model, pid, nodes)) {
          const waits = !q.answer ? 'asked' : awaitsApplying(q, byKey.get(q.itemKey)) ? 'answered' : null;
          if (!waits) continue;
          const here = (questions[q.itemKey] ??= { asked: 0, answered: 0 });
          here[waits] += 1;
          const since = (waits === 'asked' ? q.asked?.at : q.answered?.at) ?? byKey.get(q.itemKey).updatedAt;
          if (since && (!here.since || since < here.since)) here.since = since;
          // An answer nobody has picked up a few minutes on shows in red on its card (#768 QUEUE-03).
          if (waits === 'answered' && !q.refinement && isUnseen(q.answered?.at, clock())) here.unseen = (here.unseen ?? 0) + 1;
        }
        return { open: notesByItem(await model.comments.list(pid)), questions };
      },
    ],
    // One item's threads: the web app loads comments only for what is open, never a whole project's.
    ['GET', /^\/api\/projects\/([\w-]+)\/comments\/(issue-\d+|node-[\w-]+)$/, async ({ params: [pid, itemKey] }) => ({ comments: (await model.comments.list(pid, itemKey)).map(annotationOf) })],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/comments$/,
      // A new comment is its own thread (NOTE-11); a reply joins one, on the same anchor, and makes it unread again for everyone else (NOTE-03).
      async ({ params: [pid], body }) => {
        await loadProject(pid);
        const itemKey = String(body?.itemKey ?? '');
        if (!KEY.test(itemKey)) throw new ValidationError('itemKey: expected issue-<number> or node-<id>');
        const said = text(body?.text ?? '', 4000, 'text').trim();
        if (!said) throw new ValidationError('text: required');
        const root = body?.replyTo ? await model.comments.get(pid, { itemKey, id: String(body.replyTo) }) : null;
        if (body?.replyTo && !root) throw new HttpError(404, 'The thread to reply in is gone');
        let anchor = root ? root.anchor : cleanAnchor(body?.anchor ?? {});
        // A pin is on the screenshot as it is now (#16 SHOT-01): the version it was pinned on says when it may be out of date (SHOT-02).
        if (!root && isPin(anchor)) {
          const photo = await model.photos.get(pid, { itemKey, id: anchor.photo });
          if (!photo) throw new HttpError(404, 'That screenshot is not in this item\'s Photos');
          anchor = { ...anchor, version: photo.version, quote: photoName(photo) };
        }
        const at = new Date(clock()).toISOString();
        const fromAgent = typeof body?.fromAgent === 'string' ? body.fromAgent : null;
        // On a behaviour in a refinement (#13 ADOPT-14): it is for the refinement's author, as a comment on a pull request is.
        const refinement = anchor.refinement ? await model.changesets.get(pid, anchor.refinement) : null;
        if (anchor.refinement && !refinement) throw new HttpError(404, 'That refinement is gone');
        // Every comment says who wrote it (#15 NOTE-21): one with no name would show as "Someone", and nobody could tell whose it is.
        if (!String(body?.author ?? '').trim()) throw new ValidationError('author: say who is commenting');
        const writer = author(body?.author);
        const forAuthor = refinement && !fromAgent && refinement.author !== writer;
        const agents = mentionsOf(said).length || forAuthor ? await model.agents.list(pid) : [];
        // Addressed to whoever it mentions (NOTE-14). One for an agent waits in the agents' queue until an agent replies, and
        // every agent call hands it on at once (NOTE-17); the thread says where it is.
        const to = addresseesOf(said, agents);
        if (forAuthor && !to.some((t) => t.name === refinement.author)) {
          const agent = agents.find((a) => !a.revokedAt && refinement.author === `${a.name} (${a.id})`);
          to.unshift(agent ? { name: refinement.author, agent: true, agentId: agent.id } : { name: refinement.author });
        }
        const comment = {
          id: commentId(),
          itemKey,
          anchor,
          ...(root ? { replyTo: root.id } : {}),
          text: said,
          ...(to.length ? { to } : {}),
          ...(typeof body?.refinement === 'string' && body.refinement ? { refinement: body.refinement.slice(0, 40) } : {}),
          author: writer,
          createdAt: at,
        };
        if (!root) comment.readBy = [comment.author];
        let thread = root && { ...root, readBy: [comment.author] };
        // In a bug report's thread the conversation is with the agent triaging it: a person's reply goes back to it, no @ needed (REPORT-06).
        if (root?.report && !fromAgent && !to.some((t) => t.agent)) to.push(root.triage ? { name: root.triage.name, agent: true, agentId: root.triage.agentId } : { name: 'Claude', agent: true });
        // A thread an agent started is a conversation with that agent: a person's reply goes back to it, no @ needed (#13 ADOPT-20).
        const starter = root && !root.report && !fromAgent && byAgent(root.author) ? root.author.match(/\((a[0-9a-f]{4})\)$/)[1] : null;
        if (starter && !to.some((t) => t.agent)) to.push({ name: root.author, agent: true, agentId: starter });
        const agent = !fromAgent && to.find((t) => t.agent);
        if (agent) {
          const one = to.find((t) => t.agentId);
          await model.queue.add(pid, { id: root?.id ?? comment.id, kind: 'comment', itemKey, at, by: comment.author, ...(one ? { agentId: one.agentId } : {}) });
          const delivery = { state: 'waiting', for: one?.name ?? 'any agent', at, since: at };
          if (root) thread = { ...thread, delivery };
          else comment.delivery = delivery;
        } else if (fromAgent && root?.delivery && root.delivery.state !== 'replied') {
          thread = { ...thread, delivery: { ...root.delivery, state: 'replied', by: comment.author, at } };
          await model.queue.remove(pid, root.id);
        }
        if (fromAgent && root?.report) thread = { ...thread, triage: { name: comment.author, agentId: fromAgent } };
        // A reply is a reply, wherever its thread is anchored: a comment is never an open question, so it answers none (NOTE-22).
        await model.comments.put(pid, comment);
        if (thread !== root) await model.comments.put(pid, thread);
        return { comment: annotationOf(comment), ...(thread !== root ? { thread: annotationOf(thread) } : {}) };
      },
      { status: 201 },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/comments\/(issue-\d+|node-[\w-]+)\/([\w-]+)\/read$/,
      // A person has read a thread (NOTE-03): it shows as read for them until someone replies. Nothing moves.
      async ({ params: [pid, itemKey, id], body }) => {
        const comment = await rootOf(pid, itemKey, id);
        const by = author(body?.by);
        if ((comment.readBy ?? [comment.author]).includes(by)) return { comment: annotationOf(comment) };
        const read = { ...comment, readBy: [...(comment.readBy ?? [comment.author]), by] };
        await model.comments.put(pid, read);
        return { comment: annotationOf(read) };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/comments\/(issue-\d+|node-[\w-]+)\/([\w-]+)\/(dismiss|restore)$/,
      // Dismissing moves a thread to the item's conversation log, still readable there, naming who did it; restoring brings it
      // back (NOTE-05). People and agents both can; nothing dismisses itself.
      async ({ params: [pid, itemKey, id, action], body }) => {
        const comment = await rootOf(pid, itemKey, id);
        const at = new Date(clock()).toISOString();
        if (action === 'restore') {
          const { dismissed, resolved, cleared, ...back } = comment;
          if (!isDismissed(comment)) return { comment: annotationOf(comment) };
          await model.comments.put(pid, back);
          return { comment: annotationOf(back) };
        }
        if (isDismissed(comment)) throw new HttpError(409, 'This comment is already dismissed');
        const note = text(body?.note ?? '', 2000, 'note').trim();
        const done = { ...comment, dismissed: { by: author(body?.by), at, ...(note ? { note } : {}) } };
        await model.comments.put(pid, done);
        await model.queue.remove(pid, id);
        return { comment: annotationOf(done) };
      },
    ],

    // ---- Open questions (#68): lines in an item's Open questions section, answered directly under each ----

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/questions$/,
      // A question is added to its item's Open questions, in place of "None.", at once: a question decides nothing, so it
      // waits for no adoption, and reaches the store with the next save like any accepted edit (ANSWER-07). Who asked, and
      // when, are kept beside the text. Asking the same question again changes nothing.
      async ({ params: [pid], body }) => {
        const itemKey = String(body?.itemKey ?? '');
        if (!KEY.test(itemKey)) throw new ValidationError('itemKey: expected issue-<number> or node-<id>');
        const said = text(body?.text ?? '', 2000, 'text').replace(/\s+/g, ' ').trim();
        if (!said) throw new ValidationError('text: required');
        const id = questionId(itemKey, said);
        const { nodes } = await loadProject(pid);
        const node = findItem(nodes, itemKey);
        if (!node) throw new HttpError(404, 'No such item on the map');
        const there = questionsIn(itemKey, editableOf(node).markdown).some((q) => q.id === id);
        const res = there ? { node } : await rewrite(pid, itemKey, (md) => withQuestion(md, said));
        const meta = await model.questions.get(pid, { itemKey, id });
        if (!meta?.asked) {
          const agentId = typeof body?.agentId === 'string' ? body.agentId.slice(0, 40) : null;
          await model.questions.put(pid, { ...meta, itemKey, id, text: said, asked: { by: author(body?.author), at: new Date(clock()).toISOString(), ...(agentId ? { agentId } : {}) } });
        }
        return { question: { id, itemKey, text: said }, ...res };
      },
      { status: 201 },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/questions\/(issue-\d+|node-[\w-]+)\/([\w-]+)\/(answer|prompt)$/,
      // Answering writes the answer directly under its question, as "Answer: …" (ANSWER-01), and it goes to an agent with
      // one prompt (ANSWER-02); the prompt is kept only if the person changed it (ANSWER-05). Who answered, and when, are
      // kept beside the text. `prompt` is that prompt, built as if the answer were written, to read and change first.
      async ({ params: [pid, itemKey, id, action], body }) => {
        const said = text(body?.text ?? '', 4000, 'text').replace(/\s+/g, ' ').trim();
        if (!said) throw new ValidationError('text: required');
        const by = author(body?.by ?? body?.author);
        const { nodes } = await loadProject(pid);
        const node = findItem(nodes, itemKey);
        if (!node) throw new HttpError(404, 'No such item on the map');
        const meta = await model.questions.get(pid, { itemKey, id });
        const question = questionsOfNode(node, meta ? [meta] : []).find((q) => q.id === id);
        if (!question) throw new HttpError(404, 'That question is no longer in its item\'s Open questions');
        const answered = withAnswer(editableOf(node).markdown, itemKey, id, said);
        const as = nodes.map((n) => (n === node ? applyTo(n, { ...editableOf(n), markdown: answered }, n.updatedAt) : n));
        const built = answerPrompt({ nodes: as, question, answer: said, answeredBy: by });
        if (action === 'prompt') return { prompt: built };
        const res = await rewrite(pid, itemKey, (md) => withAnswer(md, itemKey, id, said));
        const asked = body?.prompt == null ? '' : text(body.prompt, 40000, 'prompt').trim();
        const { handedAt, refinement, applied, ...kept } = meta ?? {};
        const answer = { text: said, by, at: new Date(clock()).toISOString(), ...(asked && asked !== built.trim() ? { prompt: asked } : {}) };
        await model.questions.put(pid, { ...kept, itemKey, id, text: question.text, answered: answer });
        // An answer is the agents' to write into the spec (ANSWER-03): it joins their queue until it is applied (QUEUE-01).
        await model.queue.add(pid, { id: `answer-${itemKey}-${id}`, kind: 'answer', itemKey, question: id, at: answer.at, by });
        return { question: { ...question, answer: said, answered: answer }, prompt: answer.prompt ?? built, ...res };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/comments\/(issue-\d+|node-[\w-]+)\/([\w-]+)\/promote$/,
      // Any comment becomes a child task in the strict shape (NOTE-06), linked both ways: the task names the comment, and
      // the comment names the task. The task is new in the person's refinement, like any item they add (NEW-01). The
      // thread says so, and the comment is dismissed into the conversation log, since the task has taken it on (NOTE-05).
      async ({ params: [pid, itemKey, id], body }) => {
        const note = await rootOf(pid, itemKey, id);
        if (isDismissed(note)) throw new HttpError(409, 'This comment is dismissed: restore it first');
        const { project, nodes } = await loadProject(pid);
        const parent = findItem(nodes, itemKey);
        if (!parent) throw new HttpError(404, 'Its item is no longer on the map');
        const by = author(body?.by);
        const call = async (method, path, b) => {
          const res = await handle({ method, path, body: b, trusted: true });
          if (res.status >= 400) throw new HttpError(res.status, res.body?.error ?? 'Failed');
          return res.body;
        };
        const cid = body?.changeset ? String(body.changeset) : (await call('POST', `/api/projects/${pid}/changesets`, { scopeId: parent.id, author: by })).changeset.id;
        const first = note.text.split('\n')[0].replace(/@[A-Za-z][\w.-]*\s*/g, '').trim();
        const title = (first || 'From a comment').slice(0, 120);
        const template = newItemMarkdown({ kind: 'task', partOf: partOf(stores.forProject(project), parent), place: placeOf(editableOf(parent).markdown) });
        const said = note.anchor?.quote ? ` at “${note.anchor.quote.slice(0, 200)}”` : '';
        const why = `${note.author} commented on ${parent.title}, in ${whereOf(note.anchor)}${said}:\n\n${note.text.split('\n').map((l) => `> ${l}`).join('\n')}\n\nFrom comment ${note.id} on ${itemKey}.`;
        const markdown = writeIssue(parseIssue(template), { Why: why });
        const { node, changeset } = await call('POST', `/api/projects/${pid}/changesets/${encodeURIComponent(cid)}/new`, { parentId: parent.id, kind: 'task', title, markdown });
        const at = new Date(clock()).toISOString();
        const task = { key: itemKeyOf(node), title: node.title };
        const told = { id: commentId(), itemKey, anchor: note.anchor, replyTo: note.id, text: `Made it a task: ${node.title}.`, task, author: by, createdAt: at };
        const comment = { ...note, task, readBy: [by], dismissed: { by, at, task } };
        await model.comments.put(pid, told);
        await model.comments.put(pid, comment);
        await model.queue.remove(pid, id);
        return { comment: annotationOf(comment), reply: told, node, changeset };
      },
      { status: 201 },
    ],

    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/comments\/(issue-\d+|node-[\w-]+)\/([\w-]+)$/,
      async ({ params: [pid, itemKey, id] }) => {
        if (!(await model.comments.get(pid, { itemKey, id }))) throw new HttpError(404, 'Comment not found');
        await model.comments.delete(pid, { itemKey, id });
        return { deleted: id };
      },
    ],

    // ---- Sync with each project's store (#3) ----

    [
      'POST',
      /^\/api\/github\/webhook$/,
      // GitHub signs every delivery with the App's webhook secret; anything unsigned or wrongly signed is refused.
      async ({ headers, rawBody, body }) => {
        if (!sync || !webhookSecret) throw new HttpError(404, 'Webhooks are not set up here');
        if (!signedByGitHub(rawBody, headers['x-hub-signature-256'], await webhookSecret())) throw new HttpError(401, 'Bad signature');
        const delivery = eventsFromWebhook(String(headers['x-github-event'] ?? ''), body);
        if (!delivery) return { handled: false };
        // What a pull request's closing means for the claims it carries is agents' business, not the map's (HANDOFF-11).
        const pulls = delivery.events.filter((e) => e.type === 'pull_closed');
        for (const pid of pulls.length ? await model.links.projectsOf(delivery.key) : []) for (const e of pulls) await agents.pullClosed(pid, e);
        return sync.onEvents(delivery.key, delivery.events.filter((e) => e.type !== 'pull_closed'));
      },
      { public: true },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/save$/,
      // Save: every unsaved item (or just body.keys) goes to the project's store as it is now. It decides nothing (SYNC-08).
      async ({ params: [pid], body }) => {
        const { project } = await loadProject(pid);
        if (!stores.forProject(project)) throw new ValidationError('this project lives only in Overworld: there is no store to save to');
        const keys = Array.isArray(body?.keys) ? body.keys.filter((k) => typeof k === 'string' && KEY.test(k)) : null;
        const result = await saveNow({ model, stores }, pid, { keys });
        if (result.saved.length) onSaved?.(pid);
        return result;
      },
    ],

    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/sync$/,
      // What is still on its way to the store, and what the last reconciliations fixed.
      async ({ params: [pid] }) => {
        if (!(await model.projects.get(pid))) throw new HttpError(404, 'Project not found');
        return { enabled: Boolean(sync), jobs: await model.jobs.list(pid), reports: await model.audits.list(pid) };
      },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/sync$/,
      // Retry now, without waiting for the booked retry.
      async ({ params: [pid] }) => {
        if (!sync) throw new HttpError(409, 'Sync is not set up here');
        if (!(await model.projects.get(pid))) throw new HttpError(404, 'Project not found');
        return sync.drain(pid, { now: true });
      },
    ],

    ['POST', /^\/api\/import\/json$/, async ({ body }) => saveNewProject(fromImport(body), 'json'), { status: 201 }],

    [
      'POST',
      /^\/api\/import\/github$/,
      async ({ body }) => {
        const data = await importGitHub({ repo: body?.repo, token: body?.token || undefined }, fetchImpl);
        const saved = await saveNewProject(data, 'github', { githubRepo: data.title, strictLifecycle: data.strictLifecycle, guide: data.guide, tested: data.tested, airports: data.airports, waste: data.waste, testing: data.testing });
        await model.links.link(stores.forProject(saved.project).key, saved.project.id);
        return saved;
      },
      { status: 201 },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/refresh$/,
      // Map the project from its store again, in place: same project, same link, today's code and items.
      async ({ params: [pid], body }) => {
        const { project, nodes: old } = await loadProject(pid);
        const store = stores.forProject(project);
        if (!store) throw new ValidationError('only projects imported from a store can be refreshed');
        const data = await store.mapAgain({ token: body?.token || undefined, previous: project });
        const kept = keepPending(data.nodes, await model.nodes.pending(pid), store);
        // What the store doesn't know: items marked for deletion, and those forgotten (#641 LIFE-14, LIFE-15).
        const known = forgetDue({ fresh: kept.nodes, old, forgotten: project.forgotten, now: clock() });
        await model.nodes.replace(pid, known.nodes);
        const updated = await touchProject(project, known.nodes, { ...data.project, forgotten: known.forgotten });
        await model.links.link(store.key, pid);
        return { project: updated, nodes: known.nodes };
      },
    ],

    // ---- The spec checks itself (#36): deterministic checks on every read, near pairs found by a script with a model ----

    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/coherence$/,
      // The same behaviour ID in two items and two words for one thing (COHERE-01), worked out from the map as it is now, and
      // the close pairs a check found whose behaviours still read as they did (COHERE-04), each naming its model (COHERE-07).
      async ({ params: [pid] }) => {
        const { nodes } = await loadProject(pid);
        const list = behavioursOn(nodes);
        const now = new Map(list.map((b) => [`${b.item}:${b.id}`, b]));
        const current = (s) => now.get(`${s.item}:${s.id}`)?.hash === s.hash;
        const found = await model.findings.list(pid);
        const show = (s) => ({ id: s.id, item: s.item, title: now.get(`${s.item}:${s.id}`).title, text: now.get(`${s.item}:${s.id}`).text });
        const pairs = found.filter((f) => current(f.a) && current(f.b)).sort((p, q) => q.cosine - p.cosine || (p.key < q.key ? -1 : 1));
        return {
          vocabulary: VOCABULARY,
          duplicate_ids: duplicateIds(list),
          drift: vocabularyDrift(list),
          pairs: pairs.map((f) => ({ key: f.key, cosine: f.cosine, model: f.model, ...(f.version ? { version: f.version } : {}), a: show(f.a), b: show(f.b), ...(f.judged ? { judged: f.judged } : {}) })),
          stale: found.length - pairs.length,
        };
      },
    ],

    // Every behaviour with the hash of its words: what a check embeds, and how it tells what changed since it last ran.
    // CI runs the check with the project's agent token (COHERE-08), so these take it as well as the access key.
    ['GET', /^\/api\/projects\/([\w-]+)\/coherence\/behaviours$/, async ({ params: [pid] }) => ({ behaviours: behavioursOn((await loadProject(pid)).nodes) }), { agents: true }],

    [
      'PUT',
      /^\/api\/projects\/([\w-]+)\/coherence\/pairs$/,
      // A check's close pairs. A pair found again with the same words keeps its judgement; one whose words changed starts over.
      async ({ params: [pid], body }) => {
        await loadProjectHead(pid);
        const pairs = Array.isArray(body?.pairs) ? body.pairs : null;
        if (!pairs) throw new ValidationError('pairs: expected an array');
        if (pairs.length > 500) throw new ValidationError('pairs: at most 500 at once');
        const side = (s, what) => {
          if (!KEY.test(String(s?.item)) || !BEHAVIOUR.test(String(s?.id)) || !/^[0-9a-f]{16}$/.test(String(s?.hash))) throw new ValidationError(`${what}: expected { id, item, hash }`);
          return { id: s.id, item: s.item, hash: s.hash };
        };
        const at = new Date(clock()).toISOString();
        const had = new Map((await model.findings.list(pid)).map((f) => [f.key, f]));
        const list = pairs.map((p, i) => {
          const a = side(p.a, `pairs[${i}].a`);
          const b = side(p.b, `pairs[${i}].b`);
          const key = pairKey(a, b);
          const cosine = Number(p.cosine);
          if (!(cosine >= -1 && cosine <= 1)) throw new ValidationError(`pairs[${i}].cosine: expected a number from -1 to 1`);
          const was = had.get(key);
          const same = was && was.a.hash === a.hash && was.b.hash === b.hash;
          const modelName = text(p.model ?? '', 200, `pairs[${i}].model`);
          if (!modelName) throw new ValidationError(`pairs[${i}].model: required, so a finding says what found it (COHERE-07)`);
          return { key, a, b, cosine, model: modelName, ...(p.version ? { version: text(p.version, 200, `pairs[${i}].version`) } : {}), foundAt: same ? was.foundAt : at, ...(same && was.judged ? { judged: was.judged } : {}) };
        });
        await model.findings.put(pid, list);
        return { recorded: list.length };
      },
      { agents: true },
    ],

    // Each behaviour's vector as the check last kept it (COHERE-08), packed, a page at a time in item and ID order.
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/vectors$/,
      async ({ params: [pid], query }) => {
        const { nodes } = await loadProject(pid);
        // An item marked for deletion is never found by meaning again (#641 LIFE-11).
        const marked = new Set(nodes.filter(isMarked).map(itemKeyOf));
        const all = (await model.vectors.list(pid)).filter((v) => !marked.has(v.item));
        const after = String(query?.after ?? '');
        const from = after ? all.findIndex((v) => `${v.item}:${v.behaviourId}` > after) : 0;
        const page = from < 0 ? [] : all.slice(from, from + VECTOR_PAGE);
        const more = from >= 0 && from + VECTOR_PAGE < all.length;
        return { vectors: page, next: more ? `${page.at(-1).item}:${page.at(-1).behaviourId}` : null };
      },
      { agents: true },
    ],

    [
      'PUT',
      /^\/api\/projects\/([\w-]+)\/vectors$/,
      // A check's new vectors, over the old ones, and the behaviours gone since. Each names its model, so a new model re-embeds all.
      async ({ params: [pid], body }) => {
        await loadProjectHead(pid);
        const puts = Array.isArray(body?.vectors) ? body.vectors : [];
        const removes = Array.isArray(body?.remove) ? body.remove : [];
        if (puts.length > 500 || removes.length > 1000) throw new ValidationError('at most 500 vectors and 1000 removals at once');
        const at = new Date(clock()).toISOString();
        const which = (v, what) => {
          if (!KEY.test(String(v?.item)) || !BEHAVIOUR.test(String(v?.id))) throw new ValidationError(`${what}: expected { id, item }`);
          return { id: v.id, item: v.item };
        };
        const rows = puts.map((v, i) => {
          const { id, item } = which(v, `vectors[${i}]`);
          if (!/^[0-9a-f]{16}$/.test(String(v.hash))) throw new ValidationError(`vectors[${i}].hash: expected the behaviour's text hash`);
          const modelName = text(v.model ?? '', 200, `vectors[${i}].model`);
          if (!modelName) throw new ValidationError(`vectors[${i}].model: required, so a new model re-embeds everything`);
          const dims = Number(v.dims);
          const packed = String(v.vector ?? '');
          if (!(Number.isInteger(dims) && dims > 0 && dims <= 4096) || !/^[A-Za-z0-9+/]+=*$/.test(packed) || Buffer.from(packed, 'base64').length !== 4 + dims) {
            throw new ValidationError(`vectors[${i}].vector: expected { dims, vector } packed as shared/coherence.js packVector does`);
          }
          return { behaviourId: id, item, textHash: v.hash, model: modelName, dims, vector: packed, savedAt: at };
        });
        await model.vectors.write(pid, { puts: rows, removes: removes.map((r, i) => which(r, `remove[${i}]`)) });
        return { saved: rows.length, removed: removes.length };
      },
      { agents: true },
    ],

    // Which project an agent token belongs to, so CI, holding only the token, can find its project's routes.
    [
      'GET',
      /^\/api\/agent$/,
      async ({ headers }) => {
        const who = await agents.authenticate(String(headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
        if (!who) throw new HttpError(401, 'An agent token is required, as "Authorization: Bearer <token>"');
        return { projectId: who.projectId, agent: { id: who.agent.id, name: who.agent.name } };
      },
      { public: true },
    ],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/coherence\/judge$/,
      // Someone looked at a pair. A duplicate or a contradiction becomes an open question on both items, each naming the
      // other, so reconciling them is ordinary refinement (COHERE-05).
      async ({ params: [pid], body }) => {
        const key = String(body?.pair ?? '');
        const verdict = String(body?.verdict ?? '');
        if (!VERDICTS.includes(verdict)) throw new ValidationError(`verdict: one of ${VERDICTS.join(', ')}`);
        const finding = await model.findings.get(pid, key);
        if (!finding) throw new HttpError(404, 'No such pair: coherence() lists them');
        const note = text(body?.note ?? '', 1000, 'note').replace(/\s+/g, ' ').trim();
        const by = author(body?.by);
        const asked = [];
        if (verdict === 'duplicate' || verdict === 'contradiction') {
          const { nodes } = await loadProject(pid);
          const titleOf = (item) => findItem(nodes, item)?.title ?? item;
          const say = (here, there) => `${here.id} and ${there.id} in ${titleOf(there.item)} look like a ${verdict}${note ? `: ${note}` : ''}. Which should hold, and should one change?`;
          for (const [here, there] of [[finding.a, finding.b], [finding.b, finding.a]]) {
            const res = await handle({ method: 'POST', path: `/api/projects/${pid}/questions`, body: { itemKey: here.item, text: say(here, there), author: by, agentId: body?.agentId }, trusted: true });
            if (res.status >= 400) throw new HttpError(res.status, res.body?.error ?? 'Could not ask');
            asked.push({ item: here.item, question: res.body.question.id });
          }
        }
        const judged = { verdict, by, at: new Date(clock()).toISOString(), ...(note ? { note } : {}), ...(asked.length ? { asked } : {}) };
        await model.findings.put(pid, [{ ...finding, judged }]);
        return { pair: key, judged };
      },
    ],

    // ---- Agents (#4): people make and revoke their tokens, and see what they claimed, changed and remembered ----

    ['GET', /^\/api\/projects\/([\w-]+)\/agents$/, async ({ params: [pid] }) => {
      await loadProjectHead(pid);
      return { agents: (await model.agents.list(pid)).map(({ tokenHash, ...a }) => a) };
    }],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/agents$/,
      // The token is shown this once; only its hash is kept (MCP-07).
      async ({ params: [pid], body }) => {
        await loadProjectHead(pid);
        return agents.issueToken(pid, body?.name);
      },
      { status: 201 },
    ],

    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/agents\/([\w-]+)$/,
      async ({ params: [pid, aid] }) => {
        const agent = await agents.revoke(pid, aid);
        if (!agent) throw new HttpError(404, 'Agent not found');
        return { agent };
      },
    ],

    ['GET', /^\/api\/projects\/([\w-]+)\/agents\/([\w-]+)\/actions$/, async ({ params: [pid, aid] }) => ({ actions: await model.actions.list(pid, aid) })],

    ['GET', /^\/api\/projects\/([\w-]+)\/claims$/, async ({ params: [pid] }) => {
      await loadProjectHead(pid);
      return { claims: [...(await agents.liveClaims(pid)).live.values()] };
    }],

    // What went wrong in someone's browser (#71 SHIP-14): the app sends each error it catches, so it can be read here.
    [
      'POST',
      /^\/api\/errors$/,
      async ({ body }) => {
        const clip = (v, max) => (v == null ? undefined : String(v).slice(0, max));
        const report = {
          id: newId(),
          at: new Date(clock()).toISOString(),
          message: clip(body?.message, 1000) || 'Unknown error',
          stack: clip(body?.stack, 8000),
          componentStack: clip(body?.componentStack, 8000),
          where: clip(body?.where, 80),
          url: clip(body?.url, 500),
          userAgent: clip(body?.userAgent, 300),
          build: clip(body?.build, 200),
        };
        log.error?.(`Browser error (${report.where ?? 'app'}): ${report.message}`);
        await model.errors.put(report);
        return { id: report.id };
      },
      { status: 201 },
    ],
    ['GET', /^\/api\/errors$/, async () => ({ errors: await model.errors.list(clock()) })],

    // A production deploy finished (#14 HANDOFF-11): the Production workflow says which merged pull requests it carried, and
    // whether it succeeded. Their claims end only when it did.
    [
      'POST',
      /^\/api\/deploys$/,
      async ({ body }) => {
        const repo = String(body?.repo ?? '');
        if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new ValidationError('repo: expected owner/name');
        if (!['success', 'failure'].includes(body?.outcome)) throw new ValidationError('outcome: success or failure');
        const pulls = Array.isArray(body?.pulls) ? body.pulls.map(Number).filter((n) => Number.isInteger(n) && n > 0).slice(0, 200) : [];
        const sha = String(body?.sha ?? '').slice(0, 40);
        const projects = await model.links.projectsOf(githubKey(repo));
        // The commit the code is at now, so a coverage report from before it says it is older than the code (#21 PROVEN-05).
        if (body.outcome === 'success' && /^[0-9a-f]{7,40}$/.test(sha)) await Promise.all(projects.map(async (pid) => {
          const project = await model.projects.get(pid);
          if (project) await model.projects.put({ ...project, deployed: { sha, at: new Date(clock()).toISOString() } });
        }));
        return { projects: await Promise.all(projects.map(async (pid) => ({ project: pid, ...(await agents.deployed(pid, { sha, outcome: body.outcome, pulls })) }))) };
      },
    ],

    // Build requests (#14 HANDOFF-05): what waits for a builder, and what the card may offer to build.
    ['GET', /^\/api\/projects\/([\w-]+)\/builds$/, async ({ params: [pid] }) => {
      const { project, nodes } = await loadProject(pid);
      const { live } = await agents.liveClaims(pid);
      const [requests, notes] = await Promise.all([agents.buildRequests(pid, { nodes, live }), agents.buildNotes(pid, { live })]);
      const asked = new Set(requests.flatMap((r) => r.waiting));
      const buildable = {};
      const { work } = nextWork(nodes, live, { tested: project?.tested, report: await model.coverage.get(pid) });
      for (const w of work) {
        const open = w.behaviours.map((b) => b.id).filter((id) => !asked.has(id));
        if (open.length) buildable[w.item] = open;
      }
      // What each item that can't be built lacks, so its card says so instead of offering nothing (HANDOFF-03).
      const missing = {};
      const kids = childrenOf(nodes);
      const byId = new Map(nodes.map((n) => [n.id, n]));
      const tested = new Set(project?.tested ?? []);
      const offered = new Set(work.map((w) => w.item));
      for (const n of nodes) {
        if (offered.has(keyOf(n))) continue;
        const lacks = missingOf(n, { kids: kids.get(n.id) ?? [], tested, byId });
        if (lacks.length) missing[keyOf(n)] = lacks;
      }
      return { requests: requests.map(({ prompt, ...r }) => r), buildable, missing, notes };
    }],

    // The prompt a build would go out with (HANDOFF-02), for the person to read and change before they send it.
    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/builds\/prompt$/,
      async ({ params: [pid], body }) => {
        const key = String(body?.item ?? '');
        if (!KEY.test(key)) throw new ValidationError('item: expected an item key');
        const behaviours = body?.behaviours == null ? [] : Array.isArray(body.behaviours) ? body.behaviours.map(String) : null;
        if (!behaviours) throw new ValidationError('behaviours: expected a list of behaviour IDs');
        await loadProjectHead(pid);
        const { title, behaviours: ids, prompt } = await agents.buildPlan(pid, { item: key, behaviours });
        return { item: key, title, behaviours: ids, prompt };
      },
      { people: true },
    ],

    // Only people choose Build: an agent's call through MCP is refused. Anyone with the project's access key may, since that
    // is who can change it today; checking the person's own write access to the repository comes with #52 (Sign in with GitHub).
    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/builds$/,
      async ({ params: [pid], body }) => {
        const key = String(body?.item ?? '');
        if (!KEY.test(key)) throw new ValidationError('item: expected an item key');
        const behaviours = body?.behaviours == null ? [] : Array.isArray(body.behaviours) ? body.behaviours.map(String) : null;
        if (!behaviours) throw new ValidationError('behaviours: expected a list of behaviour IDs');
        const project = await loadProjectHead(pid);
        let { request, already } = await agents.requestBuild(pid, { item: key, behaviours, by: author(body?.by), prompt: body?.prompt });
        // A new request starts the project's runner, its own GitHub Actions (HANDOFF-07). If it can't be started, the request
        // still waits for an open session (HANDOFF-10), and the card says why the runner didn't start.
        const store = !already && stores.forProject(project);
        if (store?.startBuild) {
          const at = new Date(clock()).toISOString();
          const runner = await store.startBuild({ request: request.id, item: key, behaviours: request.behaviours }).then(
            () => ({ state: 'started', at }),
            (err) => ({ state: 'not_started', at, reason: err.message }),
          );
          const { waiting, stale, ...stored } = request;
          await model.builds.put(pid, { ...stored, runner });
          request = { ...request, runner };
        }
        const { prompt, ...shown } = request;
        return { request: shown, ...(already ? { already: true } : {}) };
      },
      { status: 201, people: true },
    ],

    // ---- Photos (#16): screenshots of the running app, and comments pinned on them. Whatever a screenshot's source, it is
    // kept, shown, pinned and handed on the same way (SHOT-04); only the words say where it came from. ----

    // Shared config (#688): entries by environment. A value goes in and never comes out: these routes answer with names, versions, fingerprints, who and when.
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/conf\/([\w-]+)$/,
      async ({ params: [pid, env] }) => {
        await loadProjectHead(pid);
        return { entries: await confOf().list(pid, env) };
      },
    ],
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/conf\/([\w-]+)\/([\w.-]+)$/,
      async ({ params: [pid, env, name] }) => {
        await loadProject(pid);
        const entry = await confOf().meta(pid, env, name);
        if (!entry) throw new HttpError(404, 'No such entry');
        return { entry };
      },
    ],
    [
      'PUT',
      /^\/api\/projects\/([\w-]+)\/conf\/([\w-]+)\/([\w.-]+)$/,
      // { value, base?: the version the saver saw, overwrite?: true, by? }. A newer version held is a 409 saying who changed it and when (CONF-07).
      async ({ params: [pid, env, name], body }) => {
        await loadProjectHead(pid);
        return { entry: await confOf().set(pid, env, name, body?.value, { by: body?.by, base: body?.base, overwrite: body?.overwrite === true }) };
      },
    ],
    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/conf\/([\w-]+)\/([\w.-]+)$/,
      async ({ params: [pid, env, name] }) => {
        await loadProjectHead(pid);
        await confOf().remove(pid, env, name);
        return { ok: true };
      },
    ],
    ['GET', /^\/api\/projects\/([\w-]+)\/photos\/(issue-\d+|node-[\w-]+)$/, async ({ params: [pid, itemKey] }) => ({ photos: await model.photos.list(pid, itemKey) })],
    [
      'GET',
      /^\/api\/projects\/([\w-]+)\/photos\/(issue-\d+|node-[\w-]+)\/([\w-]+)$/,
      async ({ params: [pid, itemKey, id] }) => {
        const photo = await photoOf(pid, itemKey, id);
        return { photo, data: (await model.photos.bytes(pid, photo)).toString('base64') };
      },
    ],
    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/photos$/,
      // A screenshot in its bytes, as base64 (a data: URL is fine), from a person or an agent. With `replaces`, it is a newer one in an old one's place.
      async ({ params: [pid], body }) => {
        const data = String(body?.data ?? '').replace(/^data:[\w/+.-]+;base64,/, '');
        if (data.length > Math.ceil(MAX_PHOTO_BYTES / 3) * 4 + 4) throw new ValidationError(`data: at most ${MAX_PHOTO_BYTES / 1_000_000} MB`);
        return { photo: await addPhoto(pid, { ...photoRequest(body), bytes: Buffer.from(data, 'base64') }) };
      },
      { status: 201 },
    ],
    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/photos\/uploads$/,
      // A one-time link to send a screenshot's bytes to (SHOT-04): an agent with a file sends it with curl, rather than as base64 in a tool call.
      async ({ params: [pid], body }) => {
        const request = photoRequest(body);
        await itemOf(pid, request.itemKey);
        if (request.replaces) await photoOf(pid, request.itemKey, request.replaces);
        const link = randomBytes(24).toString('base64url');
        const expiresAt = Math.floor(clock() / 1000) + 15 * 60;
        await model.uploads.put(digest(link).toString('hex'), { projectId: pid, ...request, expiresAt });
        return { upload: `/api/uploads/${link}`, expires: new Date(expiresAt * 1000).toISOString() };
      },
      { status: 201 },
    ],
    [
      'POST',
      /^\/api\/uploads\/([\w-]+)$/,
      // The link is the permission: it was made by someone signed in, says which item, and works once.
      async ({ params: [link], rawBytes }) => {
        const row = await model.uploads.take(digest(link).toString('hex'), Math.floor(clock() / 1000));
        if (!row) throw new HttpError(404, 'This upload link is used or out of date: ask for another');
        const { projectId, expiresAt, ...request } = row;
        return { photo: await addPhoto(projectId, { ...request, bytes: rawBytes ?? Buffer.alloc(0) }) };
      },
      { status: 201, public: true },
    ],
    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/photos\/(issue-\d+|node-[\w-]+)\/([\w-]+)$/,
      // A screenshot with open pins stays: its conversation isn't over (#15 NOTE-05).
      async ({ params: [pid, itemKey, id] }) => {
        const photo = await photoOf(pid, itemKey, id);
        const open = (await model.comments.list(pid, itemKey)).filter((c) => !c.replyTo && !isDismissed(c) && c.anchor?.photo === id);
        if (open.length) throw new HttpError(409, `This screenshot has ${open.length} open comment${open.length === 1 ? '' : 's'} pinned on it: dismiss ${open.length === 1 ? 'it' : 'them'} first, or replace the screenshot`);
        await model.photos.delete(pid, photo);
        return { deleted: id };
      },
    ],
    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/comments\/(issue-\d+|node-[\w-]+)\/([\w-]+)\/pin$/,
      // Confirm a pin on the newer screenshot, or move it there (SHOT-02): either way it is on the version shown now.
      async ({ params: [pid, itemKey, id], body }) => {
        const comment = await rootOf(pid, itemKey, id);
        if (!isPin(comment.anchor)) throw new ValidationError('that comment is not pinned on a screenshot');
        const photo = await photoOf(pid, itemKey, comment.anchor.photo);
        const { x, y, w, h, ...rest } = comment.anchor;
        const spot = body?.x != null ? cleanSpot(body) : { x, y, ...(w != null ? { w, h } : {}) };
        const pinned = { ...comment, anchor: { ...rest, ...spot, version: photo.version, quote: photoName(photo) }, pinned: { by: author(body?.by), at: new Date(clock()).toISOString(), moved: body?.x != null } };
        await model.comments.put(pid, pinned);
        return { comment: annotationOf(pinned) };
      },
    ],

    // Coverage per behaviour (#20 COVER-03): CI saves its latest report with the project's agent token, over the last one;
    // the map reads it for the proof layer (#21).
    [
      'PUT',
      /^\/api\/coverage$/,
      async ({ headers, body }) => {
        const who = await agents.authenticate(String(headers.authorization ?? '').replace(/^Bearer\s+/i, ''));
        if (!who) throw new HttpError(401, 'An agent token is required, as "Authorization: Bearer <token>"');
        const report = coverageReport(body);
        await model.coverage.put(who.projectId, report, new Date(clock()).toISOString());
        return { saved: report.commit, behaviours: Object.keys(report.behaviours).length };
      },
      { public: true },
    ],

    // With the commit the code is at now (the last deploy's), so the map can say when the report is older (#21 PROVEN-05).
    ['GET', /^\/api\/projects\/([\w-]+)\/coverage$/, async ({ params: [pid] }) => {
      const [coverage, project] = await Promise.all([model.coverage.get(pid), loadProjectHead(pid)]);
      return { coverage, code: project.deployed?.sha ?? null };
    }],

    ['GET', /^\/api\/projects\/([\w-]+)\/facts$/, async ({ params: [pid] }) => ({ facts: await model.facts.list(pid) })],

    [
      'POST',
      /^\/api\/projects\/([\w-]+)\/facts$/,
      async ({ params: [pid], body }) => {
        await loadProjectHead(pid);
        return { fact: await agents.remember(pid, { name: author(body?.author) }, body?.text) };
      },
      { status: 201 },
    ],

    [
      'DELETE',
      /^\/api\/projects\/([\w-]+)\/facts\/([\w:.-]+)\/([\w-]+)$/,
      async ({ params: [pid, at, id] }) => {
        await model.facts.delete(pid, { at, id });
        return { deleted: id };
      },
    ],
  ];

  /** A coverage report as scripts/coverage.mjs writes it, checked before it is kept. */
  function coverageReport(body) {
    const bad = (why) => {
      throw new ValidationError(`coverage report: ${why}`);
    };
    if (!body || typeof body !== 'object') bad('expected a JSON object');
    const { commit, coverage, behaviours } = body;
    if (!/^[0-9a-f]{7,40}$/.test(String(commit ?? ''))) bad('commit: expected a git commit hash');
    if (!['behaviour', 'file'].includes(coverage)) bad('coverage: expected "behaviour" or "file"');
    if (!behaviours || typeof behaviours !== 'object' || Array.isArray(behaviours)) bad('behaviours: expected an object by behaviour ID');
    const ids = Object.keys(behaviours);
    if (ids.length > 5000) bad('behaviours: at most 5000');
    for (const id of ids) {
      const b = behaviours[id];
      if (!/^(?:[A-Z][A-Z0-9]*-\d+|#\d+)$/.test(id) || typeof b?.passed !== 'boolean' || !Array.isArray(b.tests) || !b.files || typeof b.files !== 'object') bad(`${id}: expected { passed, tests, files }`);
    }
    if (JSON.stringify(body).length > 4_000_000) bad('at most 4 MB');
    return { commit, coverage, behaviours };
  }

  // The MCP server signs agents in with their own tokens, and reaches the routes above as a trusted caller.
  const mcp = createMcp({ model, agents, log, call: (method, path, body) => handle({ method, path, body, trusted: true }) });

  async function agentOf(headers, pid) {
    const token = String(headers.authorization ?? '').replace(/^Bearer\s+/i, '');
    const who = token && !headers['x-projectmap-key'] ? await agents.authenticate(token) : null;
    return Boolean(who && who.projectId === pid);
  }

  const confOf = () => {
    if (!conf) throw new HttpError(503, 'Shared config is not set up on this Overworld');
    return conf;
  };

  async function loadProjectHead(pid) {
    const project = await model.projects.get(pid);
    if (!project) throw new HttpError(404, 'Project not found');
    return project;
  }

  return handle;

  async function handle({ method, path, headers = {}, query = {}, body = null, rawBody = null, rawBytes = null, trusted = false }) {
    try {
      if (path === '/api/mcp') return await mcp({ method, headers, body });
      // Sign-in's own routes (#52): /api/auth/github, its callback, /api/auth/me and /api/auth/signout. They answer with cookies.
      if (auth && !trusted && (path === '/api/auth' || path.startsWith('/api/auth/'))) {
        const out = await auth.handle({ method, path, query, headers });
        if (out) return { status: out.status, headers: out.headers, cookies: out.cookies, raw: out.body };
      }
      for (const [m, re, fn, opts = {}] of routes) {
        const match = path.match(re);
        if (!match || m !== method) continue;
        // A route open to agents also takes an agent token, but only for the agent's own project (the route's first part).
        const asAgent = opts.agents && !trusted && (await agentOf(headers, match[1]));
        const person = !opts.public && !trusted && !asAgent ? await authorize(headers, method) : null;
        if (opts.people && trusted) throw new HttpError(403, 'Only a person can do this');
        const result = await fn({ params: match.slice(1), body: asPerson(body, person), headers, query, rawBody, rawBytes, person });
        return { status: opts.status ?? 200, body: result };
      }
      const pathKnown = routes.some(([, re]) => re.test(path));
      throw new HttpError(pathKnown ? 405 : 404, pathKnown ? 'Method not allowed' : 'Not found');
    } catch (err) {
      const status = err.status ?? 500;
      if (status >= 500) log.error?.(err);
      return { status, body: { error: status >= 500 ? 'Internal error' : err.message, ...(err.conflicts ? { conflicts: err.conflicts } : {}), ...(err.extra ?? {}) } };
    }
  }
}

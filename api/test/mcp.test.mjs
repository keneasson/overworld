// Bug reports and their triage (REPORT-04 to REPORT-07). The MCP server's behaviours (MCP-01 to MCP-10, MCP-12 to MCP-14, #4), the standup (CONN-03 to CONN-05, #34), applying an answer (ANSWER-01 to ANSWER-05, ANSWER-07, #68), annotations addressed to agents (NOTE-07, NOTE-08, NOTE-14, NOTE-17 to NOTE-19, #15), a comment never an open question (NOTE-22) and leaf-only work (STATE-09, STATE-10, #32) and build requests and the runner they start (HANDOFF-01, HANDOFF-05 to HANDOFF-07, HANDOFF-09, HANDOFF-10, #14), tested the way an agent uses it: JSON-RPC over HTTP.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../app.mjs';
import { modelFor } from '../model/index.mjs';
import { fileTable } from '../model/table.mjs';
import { fakeShop } from './fake-github.mjs';
import { refinementThreads } from '../../shared/annotations.js';
import { editableOf, itemKeyOf } from '../../shared/issue-shape.js';
import { createHmac } from 'node:crypto';
import { githubKey } from '../stores/github/index.mjs';

const issue = (n, title, extra = {}) => ({ id: `i${n}`, url: `https://github.com/octo/app/issues/${n}`, title: `#${n} ${title}`, kind: 'story', status: 'ready', order: n, parentId: 'web', ...extra });
const body = ({ why = 'Because.', behaviours, questions = 'None' }) => `Part of #1\n\n## Why\n\n${why}\n\n## Behaviours\n\n${behaviours.map((b) => `- ${b}`).join('\n')}\n\n## Acceptance\n\nIt works.\n\n## Out of scope\n\nNothing.\n\n## Open questions\n\n${questions}\n`;

/** A small project: ready work at two priorities, work blocked by a dependency, a finished sibling and an epic. */
const PROJECT = {
  nodes: [
    { id: 'root', title: 'App', kind: 'project' },
    { id: 'web', parentId: 'root', title: 'Web', kind: 'area', tags: ['code'], status: 'in_progress', body: '**Code here** (2 files):\n\n- [web/zoom.js](https://x/zoom.js)\n- [web/claims.js](https://x/claims.js)' },
    issue(10, 'Zoom', { priority: 'P1', body: body({ why: 'Agents need the map.\n\nDecided by the maintainer: zoom is semantic.', behaviours: ['ZOOM-01 Given a place, when zoomed, then its children show.', 'ZOOM-02 Given a child, when shown, then it has counts.', 'ZOOM-03 Not worked out yet: zooming by date.'] }) }),
    issue(11, 'Claims', { priority: 'P0', body: body({ behaviours: ['CL-01 Given work, when claimed, then it is held.', 'CL-02 Given a claim, when it ends, then it says so.'] }) }),
    issue(12, 'Blocked', { body: body({ behaviours: ['BL-01 Given a dependency, when unfinished, then this waits.'] }), links: [{ to: 'i13', type: 'depends' }] }),
    issue(13, 'Dependency', { status: 'planned', body: body({ behaviours: ['DEP-01 Given time, when spent, then it is done.'] }) }),
    issue(14, 'Finished', { status: 'done', body: body({ behaviours: ['FIN-01 Given done, when looked at, then done.'] }) }),
    issue(15, 'Epic', { kind: 'epic', body: body({ behaviours: ['EP-01 Given an epic, when big, then not work.'] }) }),
  ],
};

/** @param {object} [o] @param {number} [o.racing] hold the first this-many claim writes until they have all arrived, so they truly race */
async function setup({ callsPerMinute, racing = 0, stores, webhooks = false } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'overworld-mcp-'));
  const file = join(dir, 'table.json');
  const table = fileTable(file);
  const waiting = [];
  const model = modelFor(!racing ? table : {
    ...table,
    async claimAll(...args) {
      if (racing && waiting.length < racing - 1) await new Promise((go) => waiting.push(go));
      else if (racing) (racing = 0), waiting.splice(0).forEach((go) => go());
      return table.claimAll(...args);
    },
  });
  const clock = { now: Date.parse('2030-01-07T10:00:00Z') };
  const shop = fakeShop();
  const api = createApi({ model, accessKey: 'k', fetchImpl: shop.fetch, log: { error() {} }, clock: () => clock.now, agentCallsPerMinute: callsPerMinute, ...(stores ? { stores } : {}), ...(webhooks ? { sync: { onEvents: async () => ({ handled: true }) }, webhookSecret: async () => 'hook' } : {}) });
  const rest = async (method, path, b) => (await api({ method, path, body: b, headers: { 'x-projectmap-key': 'k' } })).body;
  const pid = (await rest('POST', '/api/import/json', PROJECT)).project.id;
  const post = (token, msg) => api({ method: 'POST', path: '/api/mcp', body: msg, headers: token ? { authorization: `Bearer ${token}` } : {} });
  /** A new agent on a project, and its MCP client. */
  async function agent(name, project = pid) {
    const { agent: me, token } = await rest('POST', `/api/projects/${project}/agents`, { name });
    let id = 0;
    const rpc = async (method, params) => (await post(token, { jsonrpc: '2.0', id: ++id, method, params })).body;
    const tool = async (n, args = {}) => (await rpc('tools/call', { name: n, arguments: args })).result;
    const use = async (n, args) => {
      const r = await tool(n, args);
      assert.ok(!r.isError, `${n}: ${r.content[0].text}`);
      return r.structuredContent;
    };
    return { id: me.id, token, rpc, tool, use, refused: async (n, args) => (await tool(n, args)).structuredContent };
  }
  // A comment a person dismissed into the conversation log (NOTE-05).
  const clear = async (itemKey, id) => rest('POST', `/api/projects/${pid}/comments/${itemKey}/${id}/dismiss`, { by: 'Ken' });
  /** A GitHub webhook, signed as GitHub signs it. */
  const deliver = (event, payload) => {
    const raw = JSON.stringify(payload);
    return api({ method: 'POST', path: '/api/github/webhook', body: payload, rawBody: raw, headers: { 'x-github-event': event, 'x-hub-signature-256': `sha256=${createHmac('sha256', 'hook').update(raw).digest('hex')}` } });
  };
  /** Issue #n on the map as it is now (importing gives every node a new id). */
  const item = async (n, project = pid) => (await rest('GET', `/api/projects/${project}`)).nodes.find((x) => x.title.startsWith(`#${n} `));
  return { api, rest, pid, agent, post, clock, file, shop, clear, model, deliver, item };
}

test('MCP-07 an agent signs in with its own token, acts only in its project, and its token can be revoked alone', async () => {
  const { rest, pid, agent, post, file } = await setup();
  assert.equal((await post(null, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  assert.equal((await post('owk_made-up', { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401);
  const a = await agent('Builder');
  const b = await agent('Reviewer');
  const init = await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.equal(init.result.protocolVersion, '2025-06-18');
  assert.ok(init.result.capabilities.tools);
  assert.ok((await a.rpc('tools/list')).result.tools.some((t) => t.name === 'claim'));

  const other = (await rest('POST', '/api/import/json', { nodes: [{ id: 'root', title: 'Elsewhere', kind: 'project' }, { id: 'x', parentId: 'root', title: 'Secret plans' }] })).project.id;
  const c = await agent('Outsider', other);
  assert.equal((await c.use('zoom')).place.title, 'Elsewhere');
  assert.ok((await c.refused('context', { issue: 'issue-10' })).error, "another project's items can't be reached");
  assert.equal((await a.use('zoom')).place.title, 'App');

  assert.ok(!(await readFile(file, 'utf8')).includes(a.token), 'the token itself is never stored');
  await rest('DELETE', `/api/projects/${pid}/agents/${a.id}`);
  assert.equal((await post(a.token, { jsonrpc: '2.0', id: 1, method: 'tools/list' })).status, 401, 'revoked');
  assert.equal((await b.use('zoom')).place.title, 'App', 'every other token still works');
});

test('MCP-01 zoom returns a place and its children, each with title, summary, state and counts', async () => {
  const { agent } = await setup();
  const a = await agent('Builder');
  const top = await a.use('zoom');
  assert.deepEqual(top.children.map((c) => c.title), ['Web']);
  assert.equal(top.place.counts.behaviours, 8, 'behaviours in the Fog are not counted');
  const web = await a.use('zoom', { place: top.children[0].key });
  assert.deepEqual(web.path, ['App']);
  const zoom = web.children.find((c) => c.key === 'issue-10');
  assert.equal(zoom.state, 'ready');
  assert.deepEqual(zoom.counts, { items: 1, open: 1, done: 0, behaviours: 2, claimed: 0, questions: 0 });
});

test('MCP-02 next_work returns new, unclaimed behaviours by issue in priority order, leaving out blocked work', async () => {
  const { agent } = await setup();
  const a = await agent('Builder');
  const b = await agent('Other');
  const { work, blocked } = await a.use('next_work');
  assert.deepEqual(work.map((w) => w.item), ['issue-11', 'issue-10'], 'P0 first; not the epic, the blocked, the planned or the finished');
  assert.deepEqual(work[1].behaviours.map((x) => x.id), ['ZOOM-01', 'ZOOM-02'], 'not the behaviour still in the Fog');
  assert.equal(blocked, 1);
  assert.deepEqual((await a.use('context', { issue: 'issue-12' })).blocked_by.map((x) => x.key), ['issue-13'], 'asking about blocked work says what blocks it');
  await b.use('claim', { behaviours: ['CL-01', 'CL-02'] });
  assert.deepEqual((await a.use('next_work')).work.map((w) => w.item), ['issue-10'], 'claimed work is no longer offered');
});

test('MCP-03 context gives one issue whole, with finished siblings and old discussion summarised', async () => {
  const { agent, rest, pid, clear } = await setup();
  const a = await agent('Builder');
  await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-10', anchor: { behaviour: 'ZOOM-01' }, text: 'Children in order?', author: 'Ann' });
  const old = (await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-10', text: 'Settled long ago.', author: 'Ann' })).comment;
  await clear('issue-10', old.id);
  await a.use('claim', { behaviours: ['ZOOM-01'] });
  await a.use('handoff', { note: 'Children render; counts next.' });
  const c = await a.use('context', { issue: 'issue-10' });
  assert.deepEqual(c.parents.map((p) => p.title), ['App', 'Web']);
  assert.match(c.siblings.finished, /^1 finished: #14 Finished/);
  assert.ok(c.siblings.open.some((s) => s.key === 'issue-11'));
  assert.deepEqual(c.decisions, ['Decided by the maintainer: zoom is semantic.']);
  assert.deepEqual(c.behaviours.map((x) => [x.id, x.state]), [['ZOOM-01', 'new'], ['ZOOM-02', 'new'], ['ZOOM-03', 'not worked out yet']]);
  assert.deepEqual(c.discussion.open.map((d) => [d.on, d.said]), [['ZOOM-01', 'Children in order?']]);
  assert.equal(c.discussion.dismissed, '1 dismissed comment, in the conversation log');
  assert.deepEqual(c.handoff_notes.map((n) => n.note), ['Children render; counts next.']);
  assert.deepEqual(c.files, ['web/zoom.js', 'web/claims.js']);
  assert.deepEqual(c.open_questions, []);

  // From a repository: the pull requests that close an issue, and where it lives in the code.
  const shopId = (await rest('POST', '/api/import/github', { repo: 'octo/shop' })).project.id;
  const s = await agent('Shopper', shopId);
  assert.deepEqual((await s.use('context', { issue: '5' })).pull_requests, ['#9']);
  assert.ok((await s.use('context', { issue: 'issue-4' })).files.includes('apps/web/app/api/payments/route.ts'));
});

test('MCP-04 a claim is atomic and time-limited; a second claimant is refused and told who holds it', async () => {
  const { agent } = await setup();
  const a = await agent('Builder');
  const b = await agent('Rival');
  const mine = await a.use('claim', { behaviours: ['ZOOM-01'] });
  assert.deepEqual(mine.claimed, ['ZOOM-01']);
  assert.equal(mine.until, '2030-01-07T12:00:00.000Z');
  const no = await b.refused('claim', { behaviours: ['ZOOM-02', 'ZOOM-01'] });
  assert.match(no.error, /ZOOM-01 by Builder/);
  assert.equal(no.held_by[0].behaviour, 'ZOOM-01');
  assert.equal((await a.use('context', { issue: 'issue-10' })).behaviours.find((x) => x.id === 'ZOOM-02').state, 'new', 'a refused claim takes nothing');
  assert.equal((await a.use('context', { issue: 'issue-10' })).behaviours.find((x) => x.id === 'ZOOM-01').state, 'being coded');

  assert.match((await b.refused('claim', { behaviours: ['BL-01'] })).error, /waits on #13 Dependency/);
});

test('BEH-07 a behaviour that is its own issue is claimed by its store ID as well as its own, and never on a retired copy', async () => {
  const { agent, rest } = await setup();
  const own = (await rest('POST', '/api/import/json', { nodes: [
    { id: 'root', title: 'App', kind: 'project' },
    // An old copy, retired (closed as not planned), still holds the same text: the claim goes to the live item.
    issue(19, 'Refund to the card: what’s left', { parentId: 'root', status: 'rejected', body: body({ behaviours: ['PAY-01 Given a refund, when asked, then the card is paid.'] }) }),
    issue(20, 'Refund to the card', { parentId: 'root', body: body({ behaviours: ['PAY-01 Given a refund, when asked, then the card is paid.'] }) }),
    issue(21, 'Payments', { parentId: 'root', body: body({ behaviours: ['PAY-02 Given a card, when saved, then it is a token.', 'PAY-03 Given a wallet, when saved, then it is kept.'] }) }),
  ] })).project.id;
  const a = await agent('Builder', own);
  assert.deepEqual((await a.use('claim', { behaviours: ['#20'] })).claimed, ['PAY-01']);
  assert.equal((await a.use('context', { issue: 'issue-20' })).behaviours.find((x) => x.id === 'PAY-01').state, 'being coded', 'on the live item, not its retired copy');
  const b = await agent('Rival', own);
  assert.match((await b.refused('claim', { behaviours: ['PAY-01'] })).error, /PAY-01 by Builder/, 'both names are the same behaviour');
  assert.match((await b.refused('claim', { behaviours: ['#21'] })).error, /isn't one behaviour/);
});

test('MCP-04 two agents claiming the next work at the same moment never get the same work', async () => {
  const { agent } = await setup({ racing: 2 });
  const [a, b] = [await agent('One'), await agent('Two')];
  const [x, y] = await Promise.all([a.use('claim'), b.use('claim')]);
  assert.ok(x.claimed.length && y.claimed.length, 'both got work');
  assert.equal(new Set([...x.claimed, ...y.claimed]).size, x.claimed.length + y.claimed.length, 'none of it the same');
});

test('MCP-05 ANSWER-07 ask adds the question to its item\'s Open questions at once, in place of None, who asked kept beside it, and it waits for the next save', async () => {
  const { agent, rest, item } = await setup();
  const a = await agent('Builder');
  const asked = await a.use('ask', { place: 'issue-11', question: 'How long should a claim last?' });
  const node = await item(11);
  assert.match(node.body, /## Open questions\n\n- How long should a claim last\?\n/);
  assert.doesNotMatch(node.body, /None|Builder/, 'in place of None, and who asked is not in the text');
  assert.equal(node.status, 'needs_decision');
  assert.deepEqual((await a.use('context', { issue: 'issue-11' })).open_questions, [{ question_id: asked.question, question: 'How long should a claim last?', asked_by: `Builder (${a.id})`, answered: false }]);
  await a.use('ask', { place: 'issue-11', question: 'Weekends too?' });
  assert.match((await item(11)).body, /- How long should a claim last\?\n- Weekends too\?\n/);

  // On an item from GitHub, it is an edit like any accepted one: it reaches GitHub with the next save.
  const shopId = (await rest('POST', '/api/import/github', { repo: 'octo/shop' })).project.id;
  await (await agent('Shopper', shopId)).use('ask', { place: 'issue-4', question: 'Which vault?' });
  const four = await item(4, shopId);
  assert.equal(four.sync, 'unsaved');
  assert.match(four.body, /- Which vault\?/);
});

test('MCP-06 ADOPT-08 refine and propose open and fill a refinement; an agent marks behaviours ready, and never adopts', async () => {
  const { agent, rest, pid } = await setup();
  const a = await agent('Builder');
  const { refinement } = await a.use('refine', { place: 'issue-11' });
  assert.equal((await a.use('refine', { place: 'issue-11' })).refinement, refinement, 'refining the same place again returns the open refinement');
  const markdown = body({ behaviours: ['CL-01 Given work, when claimed, then it is held for two hours.', 'CL-02 Given a claim, when it ends, then it says so.'] });
  const done = await a.use('propose', { refinement, item: 'issue-11', markdown, ready_for_adoption: ['CL-01'] });
  assert.deepEqual(done.ready_for_adoption, ['CL-01']);
  assert.match((await a.use('context', { issue: 'issue-11' })).behaviours[0].text, /then it is held\.$/, 'the spec is unchanged until a person adopts');
  const cs = (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((x) => x.id === refinement);
  assert.equal(cs.status, 'open');
  assert.equal(cs.author, `Builder (${a.id})`);
  assert.match(cs.items[0].after.markdown, /two hours/);
  assert.deepEqual((await a.use('propose', { refinement, item: 'issue-11', markdown: body({ behaviours: ['CL-01 x'], questions: 'How long?' }), ready_for_adoption: ['CL-01'] })).ready_for_adoption, ['CL-01'], 'open questions never block it');
  assert.ok(!(await a.rpc('tools/list')).result.tools.some((t) => /adopt|accept/.test(t.name)), 'no tool adopts');
});

test('ADOPT-11 a placeholder in proposed markdown gets its area\'s next number when it is proposed', async () => {
  const { agent, rest, pid } = await setup();
  const [a, b] = [await agent('Builder'), await agent('Other')];
  const { refinement } = await a.use('refine', { place: 'issue-11' });
  const other = (await b.use('refine', { place: 'issue-12' })).refinement;
  await Promise.all([
    a.use('propose', { refinement, item: 'issue-11', markdown: body({ behaviours: ['CL-01 Given work, when claimed, then it is held.', 'CL-? Given a claim, when it ends, then it says so.'] }) }),
    b.use('propose', { refinement: other, item: 'issue-12', markdown: body({ behaviours: ['CL-? Given a claim, when it is taken, then it is logged.'] }) }),
  ]);
  const proposed = async (id) => (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((x) => x.id === id).items[0].after.markdown;
  const ids = [...(await proposed(refinement)).matchAll(/- (CL-\S+)/g), ...(await proposed(other)).matchAll(/- (CL-\S+)/g)].map((m) => m[1]);
  assert.equal(ids[0], 'CL-01');
  assert.deepEqual(ids.slice(1).sort(), ['CL-03', 'CL-04'], 'each its own number, though both agents wrote at once, and never CL-02, which this proposal drops');
});

test("ADOPT-05 ADOPT-10 a person adopts or declines an agent's refinement, and the agent hears which, and why, at its standup", async () => {
  const { agent, rest, pid, clock } = await setup();
  const a = await agent('Builder');
  await a.use('standup');
  clock.now += 60_000;
  const { refinement } = await a.use('refine', { place: 'issue-10' });
  await a.use('propose', { refinement, item: 'issue-11', markdown: body({ behaviours: ['CL-01 Given work, when claimed, then it is held for two hours.'] }), ready_for_adoption: ['CL-01'] });
  await a.use('propose', { refinement, item: 'issue-12', markdown: body({ behaviours: ['BL-01 Given a dependency, when unfinished, then nothing waits.'] }) });
  await rest('POST', `/api/projects/${pid}/changesets/${refinement}/items/issue-11/adopt`, { by: 'Ken' });
  await rest('POST', `/api/projects/${pid}/changesets/${refinement}/items/issue-12/decline`, { by: 'Ken', reason: 'Work must wait for its dependency.' });
  assert.match((await a.use('context', { issue: 'issue-11' })).behaviours[0].text, /two hours/, 'adopted into the spec');
  assert.match((await a.use('context', { issue: 'issue-12' })).behaviours[0].text, /then this waits/, 'declined: the spec stays');
  const decided = (await a.use('standup')).done.your_refinements_decided;
  assert.deepEqual(decided, ['adopted CL-01, CL-02 by Ken', 'declined BL-01 by Ken: Work must wait for its dependency.'], 'which behaviours, as people decide them one at a time: the proposal changed CL-01 and dropped CL-02');
  assert.ok(!(await a.rpc('tools/list')).result.tools.some((t) => /adopt|accept|decline/.test(t.name)), 'the agent itself never adopts');
});

test('ADOPT-03 ADOPT-05 ADOPT-06 ADOPT-14 a person reviews a refinement one behaviour at a time, asks about one, and the agent answers with a revision that is adopted later', async () => {
  const { agent, rest, pid, clock } = await setup();
  const a = await agent('Builder');
  await a.use('standup');
  clock.now += 60_000;
  const cl = (n, then) => `CL-0${n} Given work, when step ${n} happens, then ${then}.`;
  const { refinement } = await a.use('refine', { place: 'issue-11' });
  await a.use('propose', { refinement, item: 'issue-11', markdown: body({ behaviours: [cl(1, 'it is held for two hours'), cl(2, 'it says so'), cl(3, 'it lasts longer'), cl(4, 'it is logged'), cl(5, 'it expires in five minutes')] }) });
  const decide = (action, b) => rest('POST', `/api/projects/${pid}/changesets/${refinement}/items/issue-11/${action}`, { by: 'Ken', ...b });
  const spec = async () => (await a.use('context', { issue: 'issue-11' })).behaviours.map((b) => `${b.id} ${b.text}`).join('\n');

  // Three adopted, one declined with a reason, and a question on the fifth.
  await decide('adopt', { behaviours: ['CL-01', 'CL-02', 'CL-03'] });
  const declined = await decide('decline', { behaviours: ['CL-04'], reason: 'We log everything already.' });
  assert.equal(declined.changeset.status, 'open', 'one still to decide');
  const asked = (await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { on: 'behaviour', behaviour: 'CL-05', refinement }, text: 'Why five minutes? A long build takes longer.', author: 'Ken' })).comment;
  assert.deepEqual(asked.anchor, { on: 'behaviour', section: 'Behaviours', behaviour: 'CL-05', refinement }, 'on the behaviour as the refinement proposes it, not the adopted text');
  const threads = async () => refinementThreads((await rest('GET', `/api/projects/${pid}/comments/issue-11`)).comments, (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((c) => c.id === refinement));
  assert.equal((await threads()).get('CL-05').unanswered, 1, 'it waits for the refinement\'s author: a badge on CL-05');
  const heading = 'section:Why issues are not always visible on the map. Tasks should be houses, not countries.';
  const onSection = await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { on: 'behaviour', behaviour: heading, refinement }, text: 'Mixed case, please.', author: 'Ken' });
  assert.equal(onSection.comment?.anchor.behaviour, heading, `a change to a section whose heading is a whole sentence can be commented on too: ${onSection.error ?? ''}`);

  // A comment can be on one clause of it, too (ADOPT-03): the agent gets the words it is on.
  const then = (await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { on: 'phrase', behaviour: 'CL-05', refinement, quote: 'five minutes', prefix: 'then it expires in ', suffix: '.' }, text: 'Too short.', author: 'Ken' })).comment;
  assert.deepEqual([then.anchor.refinement, then.anchor.behaviour, then.anchor.quote], [refinement, 'CL-05', 'five minutes']);
  assert.equal((await threads()).get('CL-05').unanswered, 2);

  // The author hears of it at standup, as other comments addressed to it, with what it proposed and how to answer.
  const report = await a.use('standup');
  assert.ok(report.queue.some((q) => q.kind === 'comment' && q.item === 'issue-11'), 'the standup points at it');
  const opened = (await a.use('inbox', { item: 'issue-11' })).addressed_to_you;
  const note = opened.find((n) => n.annotation === asked.id);
  assert.ok(note, 'addressed to the refinement\'s author');
  assert.match(note.prompt, new RegExp(`CL-05, as your refinement ${refinement} proposes it`));
  assert.match(note.prompt, /You propose:\n> CL-05 .*five minutes/);
  assert.match(note.prompt, new RegExp(`propose\\(refinement: "${refinement}"`));
  assert.match(opened.find((n) => n.annotation === then.id).prompt, new RegExp(`on these words of behaviour CL-05, as your refinement ${refinement} proposes it:\n> five minutes`));
  assert.deepEqual(report.done.your_refinements_decided, ['adopted CL-01, CL-02, CL-03 by Ken', 'declined CL-04 by Ken: We log everything already.']);

  // The agent answers with a revision and a reply; the thread stays with CL-05 through it.
  await a.use('propose', { refinement, item: 'issue-11', markdown: body({ behaviours: [cl(1, 'it is held for two hours'), cl(2, 'it says so'), cl(3, 'it lasts longer'), cl(5, 'it expires when its build does')] }), annotations: [asked.id] });
  await a.use('reply', { annotation: asked.id, item: 'issue-11', text: 'It now lasts as long as the build.', refinement });
  await a.use('reply', { annotation: then.id, item: 'issue-11', text: 'Agreed: it follows the build now.', refinement });
  const after = (await threads()).get('CL-05');
  assert.equal(after.unanswered, 0, 'answered');
  assert.deepEqual(after.threads.map((t) => t.replies.map((r) => r.text)), [['It now lasts as long as the build.'], ['Agreed: it follows the build now.']]);
  assert.doesNotMatch(await spec(), /CL-05/, 'nothing adopted yet');

  // Adopted later: nothing is left, so the refinement closes.
  const done = await decide('adopt', { behaviours: ['CL-05'] });
  assert.equal(done.changeset.status, 'accepted');
  assert.match(await spec(), /CL-05 .*when its build does/);
  assert.doesNotMatch(await spec(), /CL-04/);
});

test('SYNC-06 an agent proposes a new item, and it arrives in the refinement the way a person\'s does', async () => {
  const { agent, rest, pid } = await setup();
  const a = await agent('Builder');
  const { refinement } = await a.use('refine', { place: 'issue-15' });
  const made = await a.use('propose', { refinement, parent: 'issue-15', kind: 'feature', title: 'Epic part one' });
  assert.equal(made.new, true);
  const cs = (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((x) => x.id === refinement);
  assert.deepEqual(cs.items.map((it) => [it.key, it.new]), [[made.item, true]]);
  const { nodes } = await rest('GET', `/api/projects/${pid}`);
  const node = nodes.find((n) => `node-${n.id}` === made.item);
  assert.equal(node.parentId, nodes.find((n) => n.title.startsWith('#15 ')).id);
  assert.ok(node.body.startsWith('Part of #15\nKind: Feature'), node.body);
  const markdown = body({ behaviours: ['PART-01 Given a part, when built, then it fits.'] });
  assert.deepEqual((await a.use('propose', { refinement, item: made.item, markdown, ready_for_adoption: ['PART-01'] })).ready_for_adoption, ['PART-01'], 'then it is refined like any item');
  assert.equal((await a.use('zoom', { place: 'issue-15' })).children.find((c) => c.key === made.item).state, 'needs improvement');
  assert.ok(!(await a.use('next_work', {})).work.some((w) => w.item === made.item), 'not work until a person adopts it');
});

test('MCP-08 prime returns the conventions, standing decisions, remembered facts, and your own claims and handoff notes', async () => {
  const { agent, rest, shop } = await setup();
  shop.tree.push({ path: 'CONTRIBUTING.md', type: 'blob' }, { path: 'CLAUDE.md', type: 'blob' });
  shop.docs['CONTRIBUTING.md'] = '# Contributing\n\n## Standing decisions\n\n1. Test behaviour, never mechanics.\n\n## Lifecycle\n\nLabels.\n';
  const shopId = (await rest('POST', '/api/import/github', { repo: 'octo/shop' })).project.id;
  const a = await agent('Builder', shopId);
  const p = await a.use('prime');
  assert.equal(p.you.name, 'Builder');
  assert.equal(p.standing_decisions, '1. Test behaviour, never mechanics.');
  assert.equal(p.conventions, 'Read CONTRIBUTING.md and CLAUDE.md in the repository.');
  assert.ok(p.how_to_work.length < 10, 'short');
  assert.deepEqual(p.your_claims, []);
});

test('MCP-09 handoff releases a claim with a note the next agent reads; a claim that runs out is released and says so', async () => {
  const { agent, clock } = await setup();
  const a = await agent('Builder');
  const b = await agent('Successor');
  await a.use('claim', { behaviours: ['CL-01', 'CL-02'] });
  const out = await a.use('handoff', { behaviours: ['CL-01'], note: 'Held in a transaction; tests next.' });
  assert.deepEqual(out.released, ['CL-01']);
  await b.use('claim', { behaviours: ['CL-01'] });
  const p = await b.use('prime');
  assert.deepEqual(p.your_claims.map((c) => c.behaviours), [['CL-01']]);
  assert.deepEqual(p.handoff_notes.map((n) => n.note), ['Held in a transaction; tests next.']);
  assert.equal((await a.use('prime')).your_last_handoff.note, 'Held in a transaction; tests next.');

  clock.now += 3 * 60 * 60 * 1000; // past both claims
  const c = await b.use('context', { issue: 'issue-11' });
  assert.deepEqual(c.behaviours.map((x) => x.state), ['new', 'new'], 'released');
  assert.equal(c.handoff_notes.filter((n) => n.expired).length, 2);
  assert.match(c.handoff_notes.find((n) => n.expired && n.behaviours[0] === 'CL-02').note, /ran out .* without a handoff/);
  assert.equal((await b.use('context', { issue: 'issue-11' })).handoff_notes.length, 3, 'noticing an expiry again adds nothing');
});

test('MCP-10 remember records a fact, attributed, that every agent gets from prime and people can see', async () => {
  const { agent, rest, pid, clock } = await setup();
  const a = await agent('Builder');
  const b = await agent('Later');
  await a.use('remember', { fact: 'Claims last two hours.' });
  clock.now += 1000;
  await rest('POST', `/api/projects/${pid}/facts`, { text: 'Never merge.', author: 'Ken' });
  assert.deepEqual((await b.use('prime')).remembered.map((f) => [f.fact, f.by]), [['Claims last two hours.', `Builder (${a.id})`], ['Never merge.', 'Ken']]);
  assert.equal((await rest('GET', `/api/projects/${pid}/facts`)).facts.length, 2);
});

test('MCP-12 a repeated call with the same request key changes nothing more and returns the first result', async () => {
  const { agent, rest, pid, item } = await setup();
  const a = await agent('Builder');
  const first = await a.use('ask', { place: 'issue-10', question: 'Order?', request_key: 'q-1' });
  const again = await a.use('ask', { place: 'issue-10', question: 'Order?', request_key: 'q-1' });
  assert.deepEqual(again, first);
  assert.equal((await item(10)).body.split('Order?').length, 2, 'asked once');
  await a.use('remember', { fact: 'Once.', request_key: 'f-1' });
  await a.use('remember', { fact: 'Once.', request_key: 'f-1' });
  assert.equal((await rest('GET', `/api/projects/${pid}/facts`)).facts.length, 1);
});

test('MCP-13 an agent past its limit is refused with when to try again, and nobody else is slowed', async () => {
  const { agent, clock } = await setup({ callsPerMinute: 3 });
  const a = await agent('Busy');
  const b = await agent('Calm');
  for (let i = 0; i < 3; i++) await a.use('next_work');
  const no = await a.refused('next_work');
  assert.match(no.error, /Too many calls/);
  assert.equal(no.retry_after, '2030-01-07T10:01:00.000Z');
  await b.use('next_work');
  clock.now += 60_000;
  await a.use('next_work');
});

test('MCP-14 every change is recorded with the agent, the time and what changed', async () => {
  const { agent, rest, pid } = await setup();
  const a = await agent('Builder');
  await a.use('claim', { behaviours: ['ZOOM-01'] });
  await a.use('zoom');
  await a.use('handoff', { note: 'Done for today.' });
  const { actions } = await rest('GET', `/api/projects/${pid}/agents/${a.id}/actions`);
  assert.deepEqual(actions.map((x) => x.tool), ['handoff', 'claim'], 'newest first; reads are not changes');
  assert.ok(actions.every((x) => x.agentId === a.id && x.at === '2030-01-07T10:00:00.000Z'));
  assert.deepEqual(actions[1].change.result.claimed, ['ZOOM-01']);
});

/** An agent's question on #11, answered by a person in the app with its Answer control. */
async function answered({ prompt } = {}) {
  const s = await setup();
  const a = await s.agent('Builder');
  await a.use('standup');
  const { question } = await a.use('ask', { place: 'issue-11', question: 'How long should a claim last?' });
  const path = `/api/projects/${s.pid}/questions/issue-11/${question}`;
  const sent = await s.rest('POST', `${path}/answer`, { text: 'Two hours, renewable.', by: 'Ken', prompt });
  const bodyOf = async () => (await s.item(11)).body;
  return { ...s, a, question, path, sent, bodyOf };
}

test('ANSWER-01 ANSWER-02 ANSWER-05 an answer is written directly under its question, typed or by hand, and goes out with one prompt the person can read and change first', async () => {
  const { a, agent, rest, pid, path, sent, question, bodyOf, item } = await answered();
  assert.match(await bodyOf(), /## Open questions\n\n- How long should a claim last\?\nAnswer: Two hours, renewable\.\n/);
  assert.doesNotMatch(await bodyOf(), /Ken/, 'who answered is not in the text');
  const seen = await rest('POST', `${path}/prompt`, { text: 'Two hours, renewable.', by: 'Ken' });
  assert.equal(seen.prompt, sent.prompt, 'the person sees the prompt that goes');
  for (const part of [/How long should a claim last\?/, /in its Open questions section, asked by Builder/, /Two hours, renewable\./, /from Ken/, /## Behaviours\n\n- CL-01/, /parent: Web/, /#10 Zoom \(issue-10\), ready/, /would be ready/, /Write the decision where it belongs/, /Take the question and its answer out of Open questions/, /behaviours to add/, /Still needs refining if anything is unclear/, /ready_for_adoption: \[every behaviour ID in it\]/, new RegExp(`answers: \\["${question}"\\]`)]) assert.match(sent.prompt, part);
  assert.deepEqual((await a.use('context', { issue: 'issue-11' })).open_questions, [{ question_id: question, question: 'How long should a claim last?', asked_by: `Builder (${a.id})`, answered: true, answer: 'Two hours, renewable.', answered_by: 'Ken' }]);
  // Answered again, the new answer takes the old one's place.
  await rest('POST', `${path}/answer`, { text: 'A day.', by: 'Ken' });
  assert.match(await bodyOf(), /- How long should a claim last\?\nAnswer: A day\.\n/);
  assert.doesNotMatch(await bodyOf(), /Two hours/);

  // An answer typed by hand counts the same.
  const body = await bodyOf();
  await rest('PATCH', `/api/projects/${pid}/nodes/${(await item(11)).id}`, { body: body.replace('Answer: A day.', 'Answer: A day.\n- Weekends too?\n- Answer: Yes.') });
  const hand = (await a.use('context', { issue: 'issue-11' })).open_questions[1];
  assert.deepEqual([hand.question, hand.answered, hand.answer], ['Weekends too?', true, 'Yes.']);
  assert.ok((await (await agent('Reviewer')).use('next_work')).answers_to_apply.some((x) => x.question === 'Weekends too?'), 'a person asked it, so it is any agent\'s to apply');

  const edited = await answered({ prompt: `${sent.prompt}\n\nKeep the wording short.` });
  assert.match(edited.sent.prompt, /Keep the wording short\.$/);
  assert.match((await edited.a.use('inbox', { item: 'issue-11' })).answers_to_apply[0].prompt, /Keep the wording short\.$/, 'the changed prompt is the one that goes');
});

test("ANSWER-03 the agent that asked gets the prompt as its first step; once it stays away a claim's length, any agent gets it from next_work", async () => {
  const { a, agent, clock, question } = await answered();
  const b = await agent('Reviewer');
  assert.ok(!(await b.use('next_work')).answers_to_apply, 'it waits for the agent that asked');
  const r = await a.use('standup');
  assert.deepEqual(r.queue.map((q) => [q.kind, q.item, q.question_id]), [['answer', 'issue-11', question]], 'the standup points at it');
  const [opened] = (await a.use('inbox', { item: 'issue-11' })).answers_to_apply;
  assert.deepEqual([opened.question_id, opened.answer, opened.answered_by], [question, 'Two hours, renewable.', 'Ken']);
  assert.match(opened.prompt, /Two hours, renewable/);
  assert.match(r.first_step, /^Apply the answer to your question on #11 Claims/);
  clock.now += 121 * 60_000;
  const open = (await b.use('next_work')).answers_to_apply;
  assert.deepEqual(open.map((x) => [x.item, x.question_id]), [['issue-11', question]]);
  assert.match(open[0].prompt, /propose\(/);
});

test('ANSWER-04 the answer is applied through a refinement that takes the question out; adopting it records the answer as applied, so it stops going to agents, and the item comes back ready', async () => {
  const { a, rest, pid, question, item } = await answered();
  const { refinement } = await a.use('refine', { place: 'issue-11' });
  const markdown = body({ behaviours: ['CL-01 Given work, when claimed, then it is held for two hours, and can be held again.', 'CL-02 Given a claim, when it ends, then it says so.'] });
  assert.match((await a.refused('propose', { refinement, item: 'issue-11', markdown, answers: ['qnope'] })).error, /isn't an answered question/);
  const done = await a.use('propose', { refinement, item: 'issue-11', markdown, answers: [question], item_ready: true });
  assert.deepEqual([done.answers, done.item_ready], [[question], true]);
  assert.ok(!(await item(11)).body.includes('held for two hours'), 'nothing changes until it is adopted');
  const adopted = await rest('POST', `/api/projects/${pid}/changesets/${refinement}/accept`);
  assert.deepEqual(adopted.applied, [question]);
  assert.equal(adopted.nodes[0].status, 'ready');
  assert.match(adopted.nodes[0].body, /two hours, and can be held again/);
  assert.ok(!(await a.use('standup')).queue?.some((q) => q.kind === 'answer'), 'it no longer goes to agents');
  assert.ok(!(await a.use('inbox', { item: 'issue-11' })).answers_to_apply);
  assert.deepEqual((await a.use('context', { issue: 'issue-11' })).open_questions, [], 'nor is it an open question');
});

test('NOTE-22 a comment on Open questions is never an open question: a reply to it is a reply, nothing goes to an agent to apply, and Review counts no question', async () => {
  const { agent, rest, pid, clock } = await setup();
  const a = await agent('Builder');
  const { comment } = await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { section: 'Open questions' }, text: 'What hex is the button?', author: `Builder (${a.id})` });
  const { thread } = await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', replyTo: comment.id, text: '#1a73e8.', author: 'Ken' });
  assert.equal(thread.answer, undefined, 'a reply, not an answer');
  clock.now += 121 * 60_000;
  assert.ok(!(await a.use('next_work')).answers_to_apply);
  assert.ok(!(await a.use('standup')).queue?.some((q) => q.kind === 'answer'));
  const c = await a.use('context', { issue: 'issue-11' });
  assert.deepEqual(c.open_questions, []);
  assert.deepEqual(c.discussion.open.map((d) => d.said), ['What hex is the button?'], 'it is discussion');
  const notes = await rest('GET', `/api/projects/${pid}/notes`);
  assert.deepEqual([notes.open['issue-11'].count, notes.questions['issue-11']], [1, undefined], 'badged as a comment, not waiting as a question');
});

/** A person's annotation on #11's Why, with an @mention in it. */
const annotate = (rest, pid, body) => rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { on: 'word', section: 'Why', quote: 'Because', prefix: '', suffix: '.' }, author: 'Ken', ...body });

test('NOTE-14 NOTE-17 an @Claude annotation is addressed to an agent, reaches the next agent to call in whatever it calls, and the thread says where it went', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const b = await agent('Reviewer');
  const { comment } = await annotate(rest, pid, { text: '@Claude this says nothing. @Ken agrees.' });
  assert.deepEqual(comment.to, [{ name: 'Claude', agent: true }, { name: 'Ken' }]);
  assert.equal(comment.delivery.state, 'waiting');
  const now = (await a.use('zoom')).addressed_to_you_now;
  assert.deepEqual(now.map((n) => [n.annotation, n.from]), [[comment.id, 'Ken']]);
  assert.match(now[0].prompt, /this says nothing/);
  assert.ok(!(await a.use('zoom')).addressed_to_you_now, 'handed over once');
  assert.ok(!(await b.use('zoom')).addressed_to_you_now, 'it is the first agent’s');
  const [c] = (await rest('GET', `/api/projects/${pid}/comments/issue-11`)).comments;
  assert.deepEqual([c.delivery.state, c.delivery.to], ['delivered', `Builder (${a.id})`]);
  const up = await a.use('standup');
  assert.deepEqual(up.queue.map((q) => [q.kind, q.item, q.state]), [['comment', 'issue-11', 'taken']], 'and the standup keeps it as the first step');
  assert.equal((await a.use('inbox', { item: 'issue-11' })).addressed_to_you[0].annotation, c.id);
  assert.match(up.first_step, /^Act on what Ken addressed to you/);
  const named = (await annotate(rest, pid, { text: '@Reviewer have a look' })).comment;
  assert.ok(!(await a.use('zoom')).addressed_to_you_now, 'one named agent: nobody else');
  assert.equal((await b.use('inbox')).addressed_to_you_now[0].annotation, named.id);
});

test('NOTE-18 a comment reaches the agent with everything needed to act on it: what it says and quotes, where, its thread, the other open comments, the whole item and its place on the map', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const { comment } = await annotate(rest, pid, { text: '@Claude make this blue' });
  await annotate(rest, pid, { replyTo: comment.id, text: 'Only the heading, mind.' });
  await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { behaviour: 'CL-02' }, text: 'Say how long.', author: 'Ana' });
  const gone = (await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { section: 'Why' }, text: 'Old news.', author: 'Ana' })).comment;
  await rest('POST', `/api/projects/${pid}/comments/issue-11/${gone.id}/dismiss`, { by: 'Ana' });
  const [{ prompt }] = (await a.use('inbox')).addressed_to_you_now;
  for (const part of [/^Ken addressed you in a comment on #11 Claims \(issue-11\)/, /The comment, on these words in Why:\n> Because/, /> @Claude make this blue/, /- Ken: Only the heading, mind\./, /- Ana, on CL-02: Say how long\./, /## Behaviours\n\n- CL-01/, /parent: Web/, /#10 Zoom \(issue-10\), ready/, new RegExp(`annotations: \\["${comment.id}"\\]`), /reply\(annotation:/])
    assert.match(prompt, part);
  assert.doesNotMatch(prompt, /Old news|Question|Problem|Refactor/, 'only open comments, and no kinds');
});

test('NOTE-19 NOTE-08 NOTE-05 the agent acts through a refinement and replies in the thread naming it; adopting the refinement dismisses nothing, and an agent dismisses by name', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const { comment } = await annotate(rest, pid, { text: '@Claude this Why says nothing' });
  const id = comment.id;
  assert.equal((await a.use('inbox')).addressed_to_you_now[0].annotation, id);
  const read = await a.use('annotations', { item: 'issue-11' });
  assert.deepEqual(read.annotations.map((n) => [n.annotation, n.kind, n.quoting, n.delivery]), [[id, undefined, 'Because', 'delivered']], 'read the way a person reads it, with no kind');
  const { refinement } = await a.use('refine', { place: 'issue-11' });
  const markdown = body({ why: 'Agents must not build the same thing twice.', behaviours: ['CL-01 Given work, when claimed, then it is held.', 'CL-02 Given a claim, when it ends, then it says so.'] });
  assert.deepEqual((await a.use('propose', { refinement, item: 'issue-11', markdown, annotations: [id] })).annotations, [id]);
  await a.use('reply', { annotation: id, item: 'issue-11', text: 'The Why now says what claims prevent.', refinement });
  let [root, reply] = (await rest('GET', `/api/projects/${pid}/comments/issue-11`)).comments;
  assert.deepEqual([reply.replyTo, reply.author, reply.refinement], [id, `Builder (${a.id})`, refinement]);
  assert.deepEqual([root.delivery.state, root.dismissed], ['replied', undefined], 'replied, and still there');
  assert.ok(!(await a.use('standup')).queue?.some((q) => q.kind === 'comment'), 'nothing left addressed to it');
  await rest('POST', `/api/projects/${pid}/changesets/${refinement}/accept`);
  [root] = (await rest('GET', `/api/projects/${pid}/comments/issue-11`)).comments;
  assert.equal(root.dismissed, undefined, 'adopting dismisses nothing');
  assert.equal((await a.use('annotations', { item: 'issue-11' })).annotations.length, 1);
  const { tools } = (await a.rpc('tools/list')).result;
  assert.match(tools.find((t) => t.name === 'dismiss').description, /Never dismiss a person's comment just because you replied/, 'the tool says when not to');
  assert.ok((await a.use('prime')).how_to_work.some((l) => /Never dismiss a person's comment just because you replied/.test(l)));
  const gone = await a.use('dismiss', { annotation: id, item: 'issue-11', note: 'Settled by the refinement.' });
  assert.equal(gone.by, `Builder (${a.id})`);
  [root] = (await rest('GET', `/api/projects/${pid}/comments/issue-11`)).comments;
  assert.deepEqual([root.dismissed.by, root.dismissed.note], [`Builder (${a.id})`, 'Settled by the refinement.'], 'an agent’s dismissal names it');
  assert.deepEqual((await a.use('annotations', { item: 'issue-11' })).annotations, []);
});

test('CONN-07 the agents list shows when each agent last called, written at most every few minutes', async () => {
  const { rest, pid, agent, clock } = await setup();
  const a = await agent('Builder');
  const seen = async () => (await rest('GET', `/api/projects/${pid}/agents`)).agents.find((x) => x.id === a.id).lastSeenAt;
  assert.equal(await seen(), null, 'not connected until its first call');
  await a.use('zoom');
  const first = await seen();
  assert.equal(first, new Date(clock.now).toISOString(), 'connected after its first call');
  clock.now += 60 * 1000;
  await a.use('zoom');
  assert.equal(await seen(), first, 'a minute later, nothing new is written');
  clock.now += 10 * 60 * 1000;
  await a.use('zoom');
  assert.equal(await seen(), new Date(clock.now).toISOString(), 'later calls move it on');
  await rest('DELETE', `/api/projects/${pid}/agents/${a.id}`);
  const after = (await rest('GET', `/api/projects/${pid}/agents`)).agents.find((x) => x.id === a.id);
  assert.ok(after.revokedAt && after.lastSeenAt, 'a revoked agent keeps its last call, and its revocation');
});

test('CONN-03 the standup prompt asks the agent for its local state, and the standup tool reports it beside what is waiting', async () => {
  const { rest, pid, agent, clock, item } = await setup();
  const a = await agent('Builder');
  const b = await agent('Reviewer');
  const init = await a.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '1' } });
  assert.ok(init.result.capabilities.prompts);
  assert.deepEqual((await a.rpc('prompts/list')).result.prompts.map((p) => p.name), ['standup']);
  const prompt = (await a.rpc('prompts/get', { name: 'standup' })).result.messages[0].content.text;
  assert.match(prompt, /git status/);
  assert.match(prompt, /standup tool/);

  await a.use('standup');
  clock.now += 60_000;
  await a.use('ask', { place: 'issue-10', question: 'Semantic or geometric?' });
  await a.use('claim', { behaviours: ['CL-01'] });
  clock.now += 10 * 60_000;
  await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', anchor: { behaviour: 'CL-01' }, text: 'Hold it for a day?', author: 'Ken' });
  const ten = await item(10);
  await rest('PATCH', `/api/projects/${pid}/nodes/${ten.id}`, { body: ten.body.replace('- Semantic or geometric?', 'None.') }); // settled: it left Open questions
  await b.use('standup');

  const r = await a.use('standup', { branch: 'claims', ahead: 1, behind: 2, unpushed: ['Hold claims'], uncommitted: ['api/claims.mjs'], pull_requests: [{ number: 7, title: 'Claims', state: 'OPEN' }] });
  assert.equal(r.mode, 'up_to_date');
  assert.deepEqual(r.done.your_questions_settled, ['Semantic or geometric? on #10 Zoom']);
  assert.equal(r.done.new_comments, 1);
  assert.deepEqual(r.next.you_hold.map((h) => [h.item, h.behaviours]), [['issue-11', ['CL-01']]]);
  assert.ok(r.next.ready && !r.next.ready.behaviours.includes('CL-01'), 'what is ready leaves out what is held');
  assert.equal(r.blockers[0], 'Your copy is 2 commits behind GitHub.');
  assert.deepEqual([r.local_and_github.branch, r.local_and_github.ahead, r.local_and_github.behind, r.local_and_github.in_line], ['claims', 1, 2, false]);
  assert.equal(r.local_and_github.pull_requests[0].number, 7);
  assert.match(r.first_step, /^Pull first: 2 commits/);
  assert.ok(!(await a.use('standup')).done?.your_questions_settled, 'a settled question is reported once');
});

test('CONN-03 QUEUE-01 the standup is a Daily Scrum of pointers: short however much waits, never a prompt, and an answer from before the queue is in it', async () => {
  const { a, model, pid, question, rest, clock } = await answered();
  await model.queue.remove(pid, `answer-issue-11-${question}`); // answered before the queue existed: no row of its own
  clock.now += 60_000;
  for (let i = 0; i < 12; i++) await annotate(rest, pid, { text: `@Claude point ${i}: ${'a long comment. '.repeat(100)}` });
  const r = await a.use('standup');
  const said = JSON.stringify(r);
  assert.ok(said.length < 4000, `a few lines, not a briefing: ${said.length} characters`);
  assert.doesNotMatch(said, /"prompt"/, 'prompts stay behind their pointers');
  assert.deepEqual([r.queue[0].kind, r.queue[0].question_id], ['answer', question], 'the older answer is in the queue, oldest first');
  assert.deepEqual([r.queue.length, r.more_in_queue, r.outstanding.queue], [5, 8, 13]);
  assert.match(r.first_step, /inbox\(item: "issue-11"\)/);
  const opened = await a.use('inbox', { item: 'issue-11' });
  assert.match(opened.answers_to_apply[0].prompt, /Two hours, renewable/, 'inbox(item) opens it with its prompt');
  assert.equal(opened.addressed_to_you.length, 12);
});

test('QUEUE-05 one order says what to do next: what a person marked to come first leads, otherwise the oldest, and the first step is the queue\'s first entry', async () => {
  const { a, rest, pid, clock, item } = await answered();
  clock.now += 60_000;
  await annotate(rest, pid, { itemKey: 'issue-10', anchor: { on: 'item' }, text: '@Claude a newer comment.' });
  const prioritise = async (n, priority) => rest('PATCH', `/api/projects/${pid}/nodes/${(await item(n)).id}`, { priority });
  await prioritise(10, '');
  await prioritise(11, '');
  const first = async () => {
    const r = await a.use('standup');
    const { queue } = await a.use('inbox');
    return [r.queue[0].item, queue[0].item, r.first_step.match(/inbox\(item: "([^"]+)"\)/)?.[1]];
  };
  assert.deepEqual(await first(), ['issue-11', 'issue-11', 'issue-11'], 'no priorities: the oldest leads everywhere');
  await prioritise(11, 'P2');
  await prioritise(10, 'P0');
  assert.deepEqual(await first(), ['issue-10', 'issue-10', 'issue-10'], 'the newer comment on a P0 item leads the older answer on a P2 item, everywhere');
});

test('CONN-04 the first standup on a machine onboards; the next one stays short', async () => {
  const { agent } = await setup();
  const a = await agent('Builder');
  const first = await a.use('standup');
  assert.equal(first.mode, 'onboarding');
  assert.equal(first.onboarding.project, 'App');
  assert.ok(first.onboarding.how_to_work.some((line) => /standup\(\)/.test(line)));
  assert.match(first.first_step, /Claim the next work: #11 Claims/);
  const next = await a.use('standup');
  assert.equal(next.mode, 'up_to_date');
  assert.ok(!next.onboarding && !next.while_you_were_away);
});

test('CONN-05 after a while away, or many changes by others, the standup regroups: what changed, where you left off, what ran out', async () => {
  const { agent, clock } = await setup();
  const a = await agent('Builder');
  const b = await agent('Reviewer');
  await a.use('standup');
  await a.use('claim', { behaviours: ['ZOOM-01'] });
  await a.use('standup');
  clock.now += 9 * 3_600_000;
  const back = await a.use('standup', { branch: 'zoom', uncommitted: ['web/zoom.js'] });
  assert.equal(back.mode, 'regroup');
  assert.equal(back.away, '9 hours');
  assert.deepEqual(back.done.claims_ran_out, ['ZOOM-01 on #10 Zoom']);
  assert.match(back.first_step, /claim on ZOOM-01 ran out/);

  clock.now += 10 * 60_000;
  for (let i = 0; i < 10; i++) await b.use('remember', { fact: `Fact ${i}` });
  const busy = await a.use('standup');
  assert.equal(busy.mode, 'regroup', 'ten changes by others regroup even after a short break');
  assert.equal(busy.done.by_other_agents, 10, 'a count, not the list');
  assert.equal((await a.use('standup')).mode, 'up_to_date');
});

test('CONN-08 after the standup the agent builds unassisted: blockers go to ask() on the item, never a wait in its own window', async () => {
  const { agent } = await setup();
  const a = await agent('Builder');
  const prompt = (await a.rpc('prompts/get', { name: 'standup' })).result.messages[0].content.text;
  assert.doesNotMatch(prompt, /wait for me/i);
  assert.match(prompt, /without waiting/);
  assert.match(prompt, /ask\(\)/);
  assert.match(prompt, /handoff\(\)/);
  const { how_to_work } = await a.use('prime');
  assert.ok(how_to_work.some((line) => /without waiting/.test(line) && /ask\(/.test(line)), 'how work goes here says so too');
});

test('STATE-09 only leaves are offered as work: a parent with children is never offered as a whole, only the behaviours it lists itself', async () => {
  const { rest, agent } = await setup();
  const leafy = (await rest('POST', '/api/import/json', {
    nodes: [
      { id: 'root', title: 'App', kind: 'project' },
      { id: 'web', parentId: 'root', title: 'Web', kind: 'area' },
      issue(20, 'Parent', { body: body({ behaviours: ['PA-01 Given a parent, when big, then split.'] }) }),
      issue(21, 'Child', { parentId: 'i20', body: body({ behaviours: ['CH-01 Given a child, when small, then built.'] }) }),
    ],
  })).project.id;
  const a = await agent('Builder', leafy);
  const next = await a.use('next_work');
  assert.deepEqual(next.work.map((w) => w.item).sort(), ['issue-20', 'issue-21'], 'the child, and the parent\'s own behaviour beside it');
  assert.deepEqual(next.work.find((w) => w.item === 'issue-20').behaviours.map((b) => b.id), ['PA-01']);
  assert.equal((await a.use('context', { issue: 'issue-20' })).needs_split, undefined, 'nothing ever needs a split first');
  assert.ok((await a.use('claim', { behaviours: ['PA-01'] })).claimed ?? true);
});

test('STATE-09 a behaviour with a child issue of its own is work once, in the child, and claimed there', async () => {
  const { rest, agent } = await setup();
  const pid = (await rest('POST', '/api/import/json', {
    nodes: [
      { id: 'root', title: 'App', kind: 'project' },
      issue(20, 'Doors', { body: body({ behaviours: ['DOOR-01 Given a door, when closed, then it latches.', 'DOOR-02 Given a door, when locked, then it holds.'] }) }),
      issue(21, 'DOOR-01 it latches', { parentId: 'i20', body: body({ behaviours: ['DOOR-01 Given a door, when closed, then it latches.'] }) }),
    ],
  })).project.id;
  const a = await agent('Builder', pid);
  const { work } = await a.use('next_work');
  assert.deepEqual(work.map((w) => [w.item, w.behaviours.map((b) => b.id)]).sort(), [['issue-20', ['DOOR-02']], ['issue-21', ['DOOR-01']]]);
  await a.use('claim', { behaviours: ['DOOR-01'] });
  assert.equal((await a.use('context', { issue: 'issue-21' })).behaviours[0].state, 'being coded', 'claimed in the child');
});

test('STATE-12 an issue tested throughout is to verify, not done, and is not offered to build; what is untested still is', async () => {
  const { rest, agent, shop } = await setup();
  const ready = { labels: [{ name: 'status:ready' }] };
  shop.issues.push(
    shop.issue(30, 'Half built', body({ behaviours: ['HB-01 Given one, when built, then tested.', 'HB-02 Given two, when not, then not.'] }), ready),
    shop.issue(31, 'All built', body({ behaviours: ['AB-01 Given all, when built, then tested.'] }), ready),
    shop.issue(32, 'Not started', body({ behaviours: ['NS-01 Given none, when started, then work.'] }), ready),
  );
  shop.tree.push({ path: 'test/app.test.mjs', type: 'blob' });
  shop.docs['test/app.test.mjs'] = "test('HB-01 one is built', () => {});\ntest('AB-01 all are built', () => {});\n";
  const pid = (await rest('POST', '/api/import/github', { repo: 'octo/shop' })).project.id;
  const a = await agent('Builder', pid);
  const next = await a.use('next_work');
  assert.ok(next.work.some((w) => w.item === 'issue-32'), 'untested work is still offered');
  assert.deepEqual(next.work.find((w) => w.item === 'issue-30').behaviours.map((b) => b.id), ['HB-02'], 'of a partly built issue, only what has no test');
  assert.ok(!next.work.some((w) => w.item === 'issue-31'), 'wholly tested work is not');
  const s = await a.use('standup');
  assert.equal(s.outstanding.to_verify, 1);
  assert.deepEqual(next.to_verify, ['issue-31']);
});

test('HANDOFF-05 HANDOFF-01 a person chooses Build on an issue or on one behaviour: the request carries the prompt and waits for a builder; an agent cannot make one', async () => {
  const { api, rest, pid, agent, clock } = await setup();
  const build = (b) => api({ method: 'POST', path: `/api/projects/${pid}/builds`, body: b, headers: { 'x-projectmap-key': 'k' } });
  const before = await rest('GET', `/api/projects/${pid}/builds`);
  assert.deepEqual([before.requests, before.notes, before.buildable], [[], [], { 'issue-11': ['CL-01', 'CL-02'], 'issue-10': ['ZOOM-01', 'ZOOM-02'] }], 'only new, unclaimed, unblocked behaviours can be built');

  const whole = await build({ item: 'issue-11', by: 'Ken' });
  assert.equal(whole.status, 201);
  assert.deepEqual(whole.body.request.behaviours, ['CL-01', 'CL-02']);
  clock.now += 60_000;
  const house = (await build({ item: 'issue-10', behaviours: ['ZOOM-02'], by: 'Ken' })).body.request;
  assert.deepEqual(house.behaviours, ['ZOOM-02'], "Build on one behaviour's house asks for that one");
  const again = await build({ item: 'issue-11', by: 'Ken' });
  assert.equal(again.body.request.id, whole.body.request.id, 'asking again for what already waits changes nothing');
  assert.ok(again.body.already);

  const now = await rest('GET', `/api/projects/${pid}/builds`);
  assert.deepEqual(now.requests.map((r) => [r.itemKey, r.waiting, r.by, r.stale]), [['issue-11', ['CL-01', 'CL-02'], 'Ken', false], ['issue-10', ['ZOOM-02'], 'Ken', false]], 'waiting for a builder');
  assert.deepEqual(now.buildable, { 'issue-10': ['ZOOM-01'] });

  for (const [b, why] of [[{ item: 'issue-12' }, /waits on/], [{ item: 'issue-13' }, /not ready/], [{ item: 'issue-10', behaviours: ['ZOOM-03'] }, /isn't worked out yet/], [{ item: 'issue-10', behaviours: ['CL-01'] }, /isn't a behaviour of/]]) {
    const r = await build(b);
    assert.equal(r.status, 409, JSON.stringify(b));
    assert.match(r.body.error, why);
  }
  const byAgent = await api({ method: 'POST', path: `/api/projects/${pid}/builds`, body: { item: 'issue-10' }, trusted: true });
  assert.equal(byAgent.status, 403, 'only a person chooses Build');

  const { build_requests: [first] } = await (await agent('Builder')).use('next_work');
  assert.equal(first.item, 'issue-11');
  for (const part of ['CL-01 Given work, when claimed, then it is held.', 'CL-02 Given a claim', 'It works.', 'Out of scope', 'Its parent: Web', '#10 Zoom (issue-10)', 'claim(behaviours: ["CL-01", "CL-02"])', 'never push to main']) assert.ok(first.prompt.includes(part), `the prompt has ${part}`);
});

test('NOTE-07 an issue handed to an agent carries its comments still open, each with what it is on and its thread', async () => {
  const { rest, pid, agent, clock } = await setup();
  const say = (b) => rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', author: 'Ann', ...b });
  const onWords = (await say({ anchor: { on: 'word', section: 'Why', quote: 'Because', prefix: '', suffix: '.' }, text: 'Because of what?' })).comment;
  clock.now += 1000;
  await say({ replyTo: onWords.id, text: 'Of the outage.', author: 'Ken' });
  clock.now += 1000;
  await say({ anchor: { on: 'behaviour', behaviour: 'CL-02' }, text: 'How long is a claim?' });
  const settled = (await say({ anchor: { on: 'section', section: 'Why' }, text: 'Old news.' })).comment;
  await rest('POST', `/api/projects/${pid}/comments/issue-11/${settled.id}/dismiss`, { by: 'Ann' });
  await say({ itemKey: 'issue-10', anchor: { on: 'section', section: 'Why' }, text: 'On another issue.' });

  await rest('POST', `/api/projects/${pid}/builds`, { item: 'issue-11', by: 'Ken' });
  const { build_requests: [r] } = await (await agent('Builder')).use('next_work');
  const from = r.prompt.indexOf('Its open comments (2)');
  assert.ok(from > 0, 'the open comments are in the prompt');
  const part = r.prompt.slice(from, r.prompt.indexOf('The item as it stands'));
  for (const said of ['Ann, on these words in Why:', '> Because', 'Ann: Because of what?', '- Ken: Of the outage.', 'Ann, on behaviour CL-02', 'Ann: How long is a claim?']) assert.ok(part.includes(said), `the prompt has ${said}`);
  assert.ok(part.indexOf('Because of what?') < part.indexOf('Of the outage.'), 'each with its thread, in order');
  assert.ok(!r.prompt.includes('Old news.'), 'a dismissed comment is in the log, not the prompt');
  assert.ok(!r.prompt.includes('On another issue.'), "another issue's comments stay there");
});

test('HANDOFF-02 the person reads the prompt before it goes, and the builder gets it as they changed it', async () => {
  const { api, rest, pid, agent } = await setup();
  const shown = await rest('POST', `/api/projects/${pid}/builds/prompt`, { item: 'issue-10', behaviours: ['ZOOM-01'] });
  assert.deepEqual(shown.behaviours, ['ZOOM-01']);
  assert.match(shown.prompt, /^Build this behaviour of #10 Zoom \(issue-10\)/);
  assert.deepEqual((await rest('GET', `/api/projects/${pid}/builds`)).requests, [], 'seeing the prompt asks for nothing');
  const changed = `${shown.prompt}\n\nKeep the zoom animation under 300 ms.`;
  await rest('POST', `/api/projects/${pid}/builds`, { item: 'issue-10', behaviours: ['ZOOM-01'], prompt: changed, by: 'Ken' });
  await rest('POST', `/api/projects/${pid}/builds`, { item: 'issue-11', by: 'Ken' });
  const { build_requests: asked } = await (await agent('Builder')).use('next_work');
  assert.equal(asked.find((r) => r.item === 'issue-10').prompt, changed, 'the builder gets the prompt as the person left it');
  assert.match(asked.find((r) => r.item === 'issue-11').prompt, /^Build these behaviours of #11 Claims/, 'one left alone is the one Overworld built');
  const byAgent = await api({ method: 'POST', path: `/api/projects/${pid}/builds/prompt`, body: { item: 'issue-10' }, trusted: true });
  assert.equal(byAgent.status, 403, 'an agent gets the prompt with the request, not before it');
  assert.equal((await api({ method: 'POST', path: `/api/projects/${pid}/builds/prompt`, body: { item: 'issue-13' }, headers: { 'x-projectmap-key': 'k' } })).status, 409, 'what cannot be built has no prompt');
});

test('HANDOFF-03 an issue with nothing adopted and new offers no Build, and its card says what is missing', async () => {
  const { rest } = await setup();
  const pid = (await rest('POST', '/api/import/json', {
    nodes: [
      { id: 'root', title: 'App', kind: 'project' },
      { id: 'web', parentId: 'root', title: 'Web', kind: 'area' },
      issue(40, 'Asking', { body: body({ behaviours: ['AS-01 Given a question, when open, then wait.'], questions: '- Which way?' }) }),
      issue(41, 'Planned', { status: 'planned', body: body({ behaviours: ['PL-01 Given a plan, when unready, then wait.'] }) }),
      issue(42, 'Empty', { body: body({ behaviours: [] }) }),
      issue(43, 'Foggy', { body: body({ behaviours: ['FG-01 Not worked out yet.'] }) }),
      issue(44, 'Parent', { body: body({ behaviours: ['PA-01 Given a parent, when big, then split.'] }) }),
      issue(45, 'Child', { parentId: 'i44', body: body({ behaviours: ['CH-01 Given a child, when small, then built.'] }) }),
      issue(46, 'Waiting', { body: body({ behaviours: ['WT-01 Given a dependency, when unfinished, then wait.'] }), links: [{ to: 'i41', type: 'depends' }] }),
      issue(47, 'Finished', { status: 'done', body: body({ behaviours: ['FI-01 Given done, when looked at, then done.'] }) }),
    ],
  })).project.id;
  const { buildable, missing } = await rest('GET', `/api/projects/${pid}/builds`);
  assert.deepEqual(Object.keys(buildable).sort(), ['issue-44', 'issue-45'], 'only what is adopted and new is offered, a parent\'s own behaviours included');
  assert.deepEqual(Object.keys(missing).sort(), ['issue-40', 'issue-41', 'issue-42', 'issue-43', 'issue-46'], 'nothing is said about work, places or what is finished');
  for (const [key, says] of [['issue-40', /open questions/], ['issue-41', /planned, not ready: its behaviours still need improvement/], ['issue-42', /no behaviours yet/], ['issue-43', /FG-01 isn't worked out yet/], ['issue-46', /waits on #41 Planned \(planned\)/]]) {
    assert.ok(missing[key].some((m) => says.test(m)), `${key}: ${missing[key].join(' ')}`);
  }
});

test('HANDOFF-06 HANDOFF-10 an open session takes a build request by claiming it, before other work, so nobody else builds it; one nobody takes within an hour says so', async () => {
  const { api, rest, pid, agent, clock } = await setup();
  const build = (b) => rest('POST', `/api/projects/${pid}/builds`, { by: 'Ken', ...b });
  await build({ item: 'issue-10', behaviours: ['ZOOM-01'] });
  const a = await agent('Builder');
  const b = await agent('Reviewer');

  const up = await a.use('standup');
  assert.deepEqual([up.next.build_request.item, up.next.build_request.behaviours, up.next.build_request.requested_by, up.outstanding.build_requests], ['issue-10', ['ZOOM-01'], 'Ken', 1]);
  assert.match(up.first_step, /Ken asked for #10 Zoom to be built: claim\(behaviours: \["ZOOM-01"\]\)/);
  const took = await a.use('claim', {});
  assert.deepEqual(took.claimed, ['ZOOM-01'], 'the request comes before the higher-priority work next_work would offer');
  assert.equal(took.build_requests_taken.length, 1);
  assert.deepEqual((await rest('GET', `/api/projects/${pid}/builds`)).requests, [], 'no longer waiting');
  assert.deepEqual((await rest('GET', `/api/projects/${pid}/claims`)).claims.map((c) => [c.behaviour, c.owner]), [['ZOOM-01', a.id]], 'so the bulldozer appears');
  assert.match((await b.refused('claim', { behaviours: ['ZOOM-01'] })).error, /Already claimed: ZOOM-01/);
  assert.equal((await api({ method: 'POST', path: `/api/projects/${pid}/builds`, body: { item: 'issue-10', behaviours: ['ZOOM-01'] }, headers: { 'x-projectmap-key': 'k' } })).status, 409, 'what is being coded cannot be asked for again');

  // Claiming part of a request takes that part; the rest still waits.
  await build({ item: 'issue-11' });
  await b.use('claim', { behaviours: ['CL-01'] });
  assert.deepEqual((await rest('GET', `/api/projects/${pid}/builds`)).requests.map((r) => r.waiting), [['CL-02']]);

  clock.now += 61 * 60_000;
  assert.equal((await rest('GET', `/api/projects/${pid}/builds`)).requests[0].stale, true, 'waiting over an hour says so');
  assert.equal((await a.use('next_work')).build_requests[0].waiting_over_an_hour, true);
});

test('HANDOFF-07 HANDOFF-09 Build starts the project\'s runner, or says why it could not; a builder that stops says why on the card and the work can be built again', async () => {
  const started = [];
  let refuse = null;
  const stores = { forProject: () => ({ startBuild: async (r) => (refuse ? Promise.reject(new Error(refuse)) : started.push(r)) }) };
  const { rest, pid, agent, clock } = await setup({ stores });
  const ask = await rest('POST', `/api/projects/${pid}/builds`, { item: 'issue-11', by: 'Ken' });
  assert.deepEqual(started, [{ request: ask.request.id, item: 'issue-11', behaviours: ['CL-01', 'CL-02'] }], 'the runner is started for the new request');
  assert.equal(ask.request.runner.state, 'started');
  await rest('POST', `/api/projects/${pid}/builds`, { item: 'issue-11', by: 'Ken' });
  assert.equal(started.length, 1, 'asking again starts nothing more');
  refuse = 'GitHub 403 on POST /repos/octo/app/dispatches';
  clock.now += 60_000;
  const second = await rest('POST', `/api/projects/${pid}/builds`, { item: 'issue-10', behaviours: ['ZOOM-01'], by: 'Ken' });
  assert.equal(second.request.runner.state, 'not_started');
  const waiting = (await rest('GET', `/api/projects/${pid}/builds`)).requests.find((r) => r.itemKey === 'issue-10');
  assert.match(waiting.runner.reason, /403/, 'the card can say why the runner did not start; the request still waits for a session');

  const runner = await agent('Runner');
  await runner.use('claim', { behaviours: ['CL-01', 'CL-02'] });
  clock.now += 60_000;
  await runner.use('handoff', { behaviours: ['CL-01', 'CL-02'], note: 'The runner stopped on CL-01, CL-02: The tests fail on what the agent built, so no pull request was opened.' });
  const after = await rest('GET', `/api/projects/${pid}/builds`);
  assert.deepEqual(after.notes.map((n) => [n.itemKey, n.behaviours, n.by.startsWith('Runner'), /tests fail/.test(n.note)]), [['issue-11', ['CL-01', 'CL-02'], true, true]], 'the card shows why');
  assert.deepEqual(after.buildable['issue-11'], ['CL-01', 'CL-02'], 'nothing is left claimed and idle: it can be built again');
});

test('HANDOFF-11 HANDOFF-04 HANDOFF-08 a claim whose pull request opened holds through review and merge, ends only when the deploy carrying it succeeds, and a closed pull request or a failed deploy leaves it with its builder, saying so; it says which agent built it', async () => {
  const { rest, pid, agent, clock, model, deliver } = await setup({ webhooks: true });
  await model.links.link(githubKey('octo/app'), pid);
  const a = await agent('Builder');
  const b = await agent('Reviewer');
  const claims = async () => (await rest('GET', `/api/projects/${pid}/claims`)).claims.map((c) => [c.behaviour, c.owner === a.id, c.pr?.number, c.pr?.state, c.pr?.deploy?.state]);
  await a.use('claim', { behaviours: ['CL-01', 'CL-02'] });
  const standIn = 'aider (anthropic/claude-sonnet-5-5), chosen by falling back from claude-code: claude-code couldn\'t be installed';
  assert.equal((await a.use('claim', { behaviours: ['CL-01', 'CL-02'], pull_request: 12, built_with: standIn })).pull_request, 12);
  assert.deepEqual((await rest('GET', `/api/projects/${pid}/claims`)).claims.filter((c) => c.pr?.number === 12).map((c) => c.pr.builtWith), [standIn, standIn], 'the card can say an agent stood in for the project\'s own');
  assert.match((await a.refused('claim', { behaviours: ['CL-01'], built_with: 'aider' })).error, /built_with: name the pull_request/);
  await a.use('claim', { behaviours: ['ZOOM-01'] });
  const zoom = (await rest('GET', `/api/projects/${pid}`)).nodes.find((n) => n.title === '#10 Zoom');
  await rest('PATCH', `/api/projects/${pid}/nodes/${zoom.id}`, { status: 'in_progress' });
  await a.use('claim', { behaviours: ['ZOOM-01'], pull_request: 13 }); // its item is in progress now: its builder can still name the pull request
  assert.match((await b.refused('claim', { behaviours: ['ZOOM-02'] })).error, /in progress, not ready/, 'anyone else is still refused work that is in progress');

  clock.now += 24 * 3_600_000;
  assert.deepEqual(await claims(), [['CL-01', true, 12, 'open', undefined], ['CL-02', true, 12, 'open', undefined], ['ZOOM-01', true, 13, 'open', undefined]], 'held through review, long past any claim\'s length, so the agent badge stays');
  assert.match((await b.refused('claim', { behaviours: ['CL-01'] })).error, /Already claimed: CL-01/);
  await a.use('claim', { behaviours: ['CL-01', 'CL-02'] });
  assert.deepEqual((await claims())[0], ['CL-01', true, 12, 'open', undefined], 'claiming again keeps its pull request');

  const pull = (number, merged) => deliver('pull_request', { action: 'closed', pull_request: { number, merged, state: 'closed' }, repository: { full_name: 'octo/app' } });
  assert.equal((await pull(13, false)).status, 200);
  assert.deepEqual((await claims())[2], ['ZOOM-01', true, 13, 'closed', undefined], 'closed without merging: still the builder\'s, and the card says so');
  await pull(12, true);
  assert.deepEqual((await claims()).slice(0, 2).map((c) => c[3]), ['merged', 'merged'], 'merged: still held, waiting for the deploy');

  const deploy = (outcome, pulls) => rest('POST', '/api/deploys', { repo: 'octo/app', sha: 'abc1234def', outcome, pulls });
  await deploy('failure', [12]);
  assert.deepEqual((await claims()).slice(0, 2).map((c) => c[4]), ['failed', 'failed'], 'a failed deploy leaves the claims, and says so');
  await deploy('success', [11]);
  assert.equal((await claims()).length, 3, 'a deploy that does not carry it changes nothing');
  const done = await deploy('success', [11, 12]);
  assert.deepEqual(done.projects[0].released, ['CL-01', 'CL-02']);
  assert.deepEqual((await claims()).map((c) => c[0]), ['ZOOM-01'], 'deployed: the claims end, and the bulldozer and badge with them');
  const notes = (await b.use('context', { issue: 'issue-11' })).handoff_notes;
  assert.match(notes.at(-1).note, /Deployed to production in abc1234, with #12: done/);
  assert.match((await rest('POST', '/api/deploys', { repo: 'octo/app', outcome: 'maybe' })).error, /success or failure/);
});

test('ANSWER-09 an answer on a finished item goes to an agent to reopen it or build on it, never to edit it in place', async () => {
  const { answerPrompt, awaitsApplying } = await import('../answers.mjs');
  const node = { id: 'n1', title: '#7 Login', status: 'done', url: 'https://github.com/o/r/issues/7', kind: 'feature', body: '## Behaviours\n\n- LOG-01 Given a user, when they sign in, then they land home.\n\n## Open questions\n\n- Should it remember me?\nAnswer: Yes, for 30 days.\n' };
  assert.ok(awaitsApplying({ answer: 'Yes, for 30 days.' }), 'a finished item still hands its answer on');
  const prompt = answerPrompt({ nodes: [node], question: { id: 'q1', itemKey: 'issue-7', text: 'Should it remember me?' }, answer: 'Yes, for 30 days.', answeredBy: 'Ken' });
  for (const part of [/not edited in place/, /Reopen it/, /Building on Login \(#7\)/, /new behaviour IDs/, /answers: \["q1"\]/]) assert.match(prompt, part);
});

test('COVER-03 CI saves the coverage report, marked with its commit, with the project agent token; only the latest is kept', async () => {
  const { api, rest, pid, agent } = await setup();
  const ci = await agent('CI');
  const put = (report, token = ci.token) => api({ method: 'PUT', path: '/api/coverage', body: report, headers: token ? { authorization: `Bearer ${token}` } : {} });
  const report = (commit, passed) => ({ commit, coverage: 'behaviour', behaviours: { 'ZOOM-01': { passed, tests: [{ name: 'ZOOM-01 zooms', file: 'web/test/zoom.test.mjs', passed }], files: { 'web/zoom.js': '1-4,9' } } } });

  assert.equal((await put(report('aaaaaaa', true), '')).status, 401, 'only with an agent token');
  assert.equal((await put({ commit: 'nope', coverage: 'behaviour', behaviours: {} })).status, 400, 'a report must say which commit it is');
  assert.equal((await put(report('aaaaaaa', true))).status, 200);
  assert.equal((await put(report('bbbbbbb', false))).status, 200);

  const { coverage } = await rest('GET', `/api/projects/${pid}/coverage`);
  assert.equal(coverage.commit, 'bbbbbbb', 'the newer report replaced the older one');
  assert.equal(coverage.behaviours['ZOOM-01'].passed, false);
  assert.deepEqual(coverage.behaviours['ZOOM-01'].files, { 'web/zoom.js': '1-4,9' });
  assert.ok(coverage.savedAt);
});

test('HANDOFF-11 a builder whose claim ran out still links its pull request once the item has moved on, unless someone else holds it or it is finished', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const b = await agent('Other');
  const zoom = (await rest('GET', `/api/projects/${pid}`)).nodes.find((n) => n.title === '#10 Zoom');
  await rest('PATCH', `/api/projects/${pid}/nodes/${zoom.id}`, { status: 'in_progress' }); // the pull request said it closes it
  assert.equal((await a.use('claim', { behaviours: ['ZOOM-01'], pull_request: 21 })).pull_request, 21);
  assert.match((await b.refused('claim', { behaviours: ['ZOOM-01'], pull_request: 22 })).error, /Already claimed: ZOOM-01/);
  assert.match((await b.refused('claim', { behaviours: ['ZOOM-02'] })).error, /in progress, not ready/, 'starting work still needs it ready');
  await rest('PATCH', `/api/projects/${pid}/nodes/${zoom.id}`, { status: 'done' });
  assert.match((await b.refused('claim', { behaviours: ['ZOOM-02'], pull_request: 23 })).error, /done, not ready/);
});

test('PROVEN-06 PROVEN-07 PROVEN-05 a done behaviour is done only while its proof passes: unproven with none, broken and work again when it fails; the report says which commit it is from', async () => {
  const { api, rest, pid, agent, model } = await setup();
  const a = await agent('Builder');
  const ci = (report) => api({ method: 'PUT', path: '/api/coverage', body: { commit: 'abc1234', coverage: 'behaviour', ...report }, headers: { authorization: `Bearer ${a.token}` } });
  const fin = async () => (await a.use('context', { issue: '14' })).behaviours.find((b) => b.id === 'FIN-01').state;
  const run = (passed) => ({ behaviours: { 'FIN-01': { passed, tests: [{ name: 'FIN-01 finishes', file: 'web/test/fin.test.mjs', passed }], files: { 'web/fin.js': '1-3' } } } });

  assert.equal(await fin(), 'coded', 'with no report yet, done is what its issue says');
  await ci({ behaviours: {} });
  assert.equal(await fin(), 'unproven', 'nothing viewable proves it: not done, whatever its issue says');
  assert.ok(!(await a.use('next_work')).work.some((w) => w.item === 'issue-14'));

  await ci(run(false));
  assert.equal(await fin(), 'broken');
  const [first] = (await a.use('next_work')).work;
  assert.deepEqual([first.item, first.broken, first.behaviours.map((b) => b.id)], ['issue-14', true, ['FIN-01']], 'offered as work again, ahead of the rest');
  assert.deepEqual((await a.use('claim', { behaviours: ['FIN-01'] })).claimed, ['FIN-01'], 'and it can be claimed');
  await a.use('handoff', { behaviours: ['FIN-01'], note: 'Fixed.' });

  await ci(run(true));
  assert.equal(await fin(), 'coded', 'done again once its proof passes');
  assert.ok(!(await a.use('next_work')).work.some((w) => w.item === 'issue-14'));

  await model.links.link(githubKey('octo/app'), pid);
  assert.equal((await rest('GET', `/api/projects/${pid}/coverage`)).code, null);
  await rest('POST', '/api/deploys', { repo: 'octo/app', sha: 'def5678aaa', outcome: 'success', pulls: [] });
  const { coverage, code } = await rest('GET', `/api/projects/${pid}/coverage`);
  assert.deepEqual([coverage.commit, code], ['abc1234', 'def5678aaa'], 'the report and the code each say their commit, so the map can tell the report is older');
});

test('REPORT-04 REPORT-05 REPORT-06 a bug report is a draft bug in its own refinement, and its thread goes back and forth with the agent triaging it', async () => {
  const { rest, pid, agent, item } = await setup();
  const a = await agent('Triage');
  const zoom = await item(10);
  const made = await rest('POST', `/api/projects/${pid}/reports`, { text: 'Zooming in shows the children twice.', parentId: zoom.id, behaviours: ['ZOOM-01'], items: ['issue-11'], author: 'Ken' });
  assert.equal(made.node.kind, 'bug');
  assert.equal(made.node.parentId, zoom.id);
  assert.match(made.node.body, /Kind: Bug/);
  assert.match(made.node.body, /## Why\n\nZooming in shows the children twice\.\n\nIt seems to break ZOOM-01\./);
  assert.ok(made.changeset.report && made.changeset.items.some((it) => it.key === `node-${made.node.id}` && it.new), 'its own refinement, by the reporter');
  assert.ok(!(await a.use('next_work')).work.some((w) => w.item === `node-${made.node.id}`), 'a draft is not work');

  const up = await a.use('standup');
  assert.equal(up.queue[0].item, `node-${made.node.id}`);
  const [note] = (await a.use('inbox', { item: `node-${made.node.id}` })).addressed_to_you;
  assert.equal(note.item, `node-${made.node.id}`);
  assert.match(up.first_step, /^Act on what Ken addressed to you/);
  assert.match(note.prompt, /bug report/);
  assert.match(note.prompt, /Zooming in shows the children twice/);
  assert.match(note.prompt, new RegExp(`propose\\(refinement: "${made.changeset.id}"`));

  await a.use('reply', { annotation: note.annotation, item: note.item, text: 'Which children: issues or behaviours?' });
  await rest('POST', `/api/projects/${pid}/comments`, { itemKey: note.item, replyTo: note.annotation, text: 'Behaviours, every time.', author: 'Ken' });
  const back = (await a.use('zoom')).addressed_to_you_now;
  assert.equal(back?.[0].annotation, note.annotation, 'the reply reaches the triaging agent without an @');
  assert.match(back[0].prompt, /Behaviours, every time\./);

  const fixed = await a.use('propose', { refinement: made.changeset.id, item: note.item, markdown: made.node.body.replace(/## Behaviours\n\n<!--[\s\S]*?-->/, '## Behaviours\n\n- ZOOM-01 Given a place, when zoomed, then its children show once; now each shows twice.'), ready_for_adoption: ['ZOOM-01'] });
  assert.deepEqual(fixed.ready_for_adoption, ['ZOOM-01'], 'the agent triages it in the report\'s refinement');
});

test('REPORT-07 next_work offers ready bugs before ready features, whatever their priority', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const web = (await rest('GET', `/api/projects/${pid}`)).nodes.find((n) => n.title === 'Web');
  const { nodes: [bug] } = await rest('POST', `/api/projects/${pid}/nodes`, { node: { parentId: web.id, kind: 'bug', title: 'Counts are wrong', status: 'ready', priority: 'P3', body: body({ behaviours: ['COUNT-01 Given a child, when shown, then its counts are right; now they are off by one.'] }) } });
  assert.deepEqual((await a.use('next_work')).work.map((w) => w.item).slice(0, 2), [`node-${bug.id}`, 'issue-11'], 'the P3 bug before the P0 feature');
});

test('ADOPT-20 an agent\'s proposal that is just the item as it is never takes a person\'s edit out of their refinement', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const claims = (await rest('GET', `/api/projects/${pid}`)).nodes.find((n) => n.title === '#11 Claims');
  const { changeset: cs } = await rest('POST', `/api/projects/${pid}/changesets`, { author: 'Ken' });
  const kens = editableOf(claims).markdown.replace('then it is held.', 'then it is held until done.');
  await rest('PUT', `/api/projects/${pid}/changesets/${cs.id}/items`, { key: 'issue-11', title: 'Claims', markdown: kens });
  const { error } = await a.refused('propose', { refinement: cs.id, item: 'issue-11', markdown: editableOf(claims).markdown });
  assert.match(error, /Propose only what you change/);
  const [entry] = (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((c) => c.id === cs.id).items;
  assert.equal(entry?.after.markdown, kens, "Ken's edit stays as he left it");
});

test('ADOPT-20 a person\'s own edit goes to an agent when they say Refine, with a prompt and their instruction, and the agent answers it in the same refinement: a thread on the behaviour, then a clean revision marked ready', async () => {
  const { rest, pid, agent } = await setup();
  const a = await agent('Builder');
  const b = await agent('Reviewer');
  const claims = (await rest('GET', `/api/projects/${pid}`)).nodes.find((n) => n.title === '#11 Claims');
  const { changeset: cs } = await rest('POST', `/api/projects/${pid}/changesets`, { author: 'Ken' });
  const thinking = claims.body.replace('then it is held.', 'then it is held. (Question - why not reserve a hash? Possible solution: a hash, bumped on save.)');
  await rest('PUT', `/api/projects/${pid}/changesets/${cs.id}/items`, { key: 'issue-11', title: claims.title, markdown: thinking });
  assert.ok(!(await a.use('zoom')).addressed_to_you_now, 'while he writes it is his: nothing reaches an agent mid-thought');
  await rest('POST', `/api/projects/${pid}/changesets/${cs.id}/items/issue-11/refine`, { note: 'Is a hash better than the next number?' });

  const [edit] = (await a.use('zoom')).addressed_to_you_now;
  assert.deepEqual([edit.refinement, edit.item, edit.from], [cs.id, 'issue-11', 'Ken'], 'handed to the first agent to call, like a comment to @Claude');
  for (const part of [/^Ken edited #11 Claims \(issue-11\) in their refinement/, /What they asked for: Is a hash better than the next number\?/, /CL-01, changed/, /The spec says:\n> CL-01 Given work, when claimed, then it is held\./, /Possible solution/, /take each one out of the behaviour|Take each one out of the behaviour/, new RegExp(`comment\\(item: "issue-11", behaviour: the ID, refinement: "${cs.id}"`), new RegExp(`propose\\(refinement: "${cs.id}", item: "issue-11"`), /ready_for_adoption: \["CL-01"\]/])
    assert.match(edit.prompt, part);
  assert.ok(!(await b.use('zoom')).addressed_to_you_now, 'it is the first agent\'s');
  const up = await a.use('standup');
  assert.deepEqual(up.queue.map((q) => [q.kind, q.item]), [['edit', 'issue-11']]);
  assert.equal((await a.use('inbox', { item: 'issue-11' })).addressed_to_you[0].refinement, cs.id);
  assert.match(up.first_step, /^Answer Ken's change to #11 Claims in their refinement/);
  const [open] = (await a.use('context', { issue: 'issue-11' })).open_refinements;
  assert.deepEqual([open.refinement, open.by, open.changes[0], open.waiting_on, open.proposed_markdown], [cs.id, 'Ken', 'changed CL-01', undefined, thinking], 'a person\'s refinement can be found from the item, and read whole: once shared it waits on nobody, to adopt or refine like anyone\'s');

  // The question becomes conversation, on that behaviour in Ken's refinement; his reply comes back with no @.
  const { annotation } = await a.use('comment', { item: 'issue-11', behaviour: 'CL-01', refinement: cs.id, text: 'A number is taken by the first write, so no two clients get one; a hash buys nothing on one database. Keep the next number?' });
  const [thread] = (await rest('GET', `/api/projects/${pid}/comments/issue-11`)).comments;
  assert.deepEqual([thread.id, thread.anchor.refinement, thread.anchor.behaviour], [annotation, cs.id, 'CL-01']);
  await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-11', replyTo: annotation, text: 'Yes, keep it.', author: 'Ken' });
  const back = (await a.use('zoom')).addressed_to_you_now;
  assert.equal(back?.[0].annotation, annotation, 'his reply reaches the agent that asked');

  const done = await a.use('propose', { refinement: cs.id, item: 'issue-11', markdown: claims.body.replace('then it is held.', 'then it is held under the next number.'), ready_for_adoption: ['CL-01'] });
  assert.deepEqual(done.ready_for_adoption, ['CL-01'], 'a clean revision, into his refinement');
  const after = (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((c) => c.id === cs.id).items[0];
  assert.ok(after.looked && after.readyForAdoption, 'an agent has looked, and marked it ready');
  assert.ok(!(await a.use('standup')).queue?.some((q) => q.kind === 'edit'), 'nothing left to hand over');

  await rest('PUT', `/api/projects/${pid}/changesets/${cs.id}/items`, { key: 'issue-11', title: claims.title, markdown: thinking });
  const again = (await rest('GET', `/api/projects/${pid}/changesets`)).changesets.find((c) => c.id === cs.id).items[0];
  assert.ok(!again.readyForAdoption && !again.looked && again.writing, 'his next edit is his turn again');
  assert.ok(!(await a.use('standup')).queue?.some((q) => q.kind === 'edit'), 'still his until he says Refine');
  await rest('POST', `/api/projects/${pid}/changesets/${cs.id}/items/issue-11/refine`, {});
  assert.ok((await a.use('standup')).queue?.some((q) => q.kind === 'edit'), 'then it comes back to an agent');
  assert.equal((await a.use('inbox', { item: 'issue-11' })).addressed_to_you.find((n) => n.edit).refinement, cs.id);
});

test('LIFE-11 LIFE-12 LIFE-13 an archived item marked for deletion is read by no agent, its links and the mentions of it go, and naming it says when it goes', async () => {
  const { agent, api, rest } = await setup();
  const call = async (method, path, b) => api({ method, path, body: b, headers: { 'x-projectmap-key': 'k' } });
  const pid = (await rest('POST', '/api/import/json', { nodes: [
    { id: 'root', title: 'App', kind: 'project' },
    issue(40, 'Old copy', { parentId: 'root', status: 'rejected', body: body({ behaviours: ['OLD-01 Given a copy, when retired, then it is gone.'] }) }),
    issue(41, 'Editor', { parentId: 'root', body: `${body({ why: 'What was left is in #40, now folded in.', behaviours: ['ED-01 Given text, when typed, then it is kept.'] })}\n- [ ] #40\n`, links: [{ to: 'i40', type: 'relates' }] }),
    issue(42, 'Live', { parentId: 'root', body: body({ behaviours: ['LV-01 Given a page, when open, then it is live.'] }) }),
  ] })).project.id;
  const { nodes } = await rest('GET', `/api/projects/${pid}`);
  const id = (n) => nodes.find((x) => x.title.startsWith(`#${n} `)).id;

  assert.equal((await call('POST', `/api/projects/${pid}/nodes/${id(42)}/delete`)).status, 409, 'only an archived item');
  const { status, body: marked } = await call('POST', `/api/projects/${pid}/nodes/${id(40)}/delete`);
  assert.equal(status, 200);
  assert.match(marked.node.deleteAt, /^\d{4}-\d\d-\d\d/);
  // LIFE-12: its links go at once; the mentions of it wait in one refinement, for a person to adopt.
  assert.deepEqual(marked.updated.map((n) => [n.title, n.links]), [['#41 Editor', []]]);
  assert.deepEqual(marked.changeset.items.map((it) => it.key), ['issue-41']);
  const after = marked.changeset.items[0].after.markdown;
  assert.doesNotMatch(after, /#40\b/);
  assert.match(after, /What was left is in “Old copy”, now folded in\./, 'a sentence still reads');
  assert.match(after, /ED-01 Given text/, 'nothing else changes');

  // LIFE-11: no agent tool shows it, reads it or names it.
  const a = await agent('Builder', pid);
  assert.deepEqual((await a.use('zoom')).children.map((c) => c.title).sort(), ['#41 Editor', '#42 Live']);
  // LIFE-13: named, it says when it goes.
  assert.match((await a.refused('context', { issue: 'issue-40' })).error, /Old copy: To be deleted on \d{4}-\d\d-\d\d/);
  assert.match((await a.refused('claim', { behaviours: ['OLD-01'] })).error, /To be deleted on/);
  const link = await call('PATCH', `/api/projects/${pid}/nodes/${id(42)}`, { links: [{ to: id(40), type: 'relates' }] });
  assert.equal(link.status, 409);
  assert.match(link.body.error, /To be deleted on/);
});

test('SETTLE-01 SETTLE-02 SETTLE-03 a person settles an area: agents are refused anywhere under it, people never, and pressing again reopens it', async () => {
  const { agent, rest, pid, item } = await setup();
  const a = await agent('Builder');
  const { refinement } = await a.use('refine', { place: 'issue-11' });
  const markdown = body({ behaviours: ['CL-01 Given work, when claimed, then it is held for two hours.', 'CL-02 Given a claim, when it ends, then it says so.'] });
  const { nodes } = await rest('GET', `/api/projects/${pid}`);
  const web = nodes.find((n) => n.title === 'Web');
  assert.equal((await rest('PATCH', `/api/projects/${pid}/nodes/${web.id}`, { settled: true })).node.settled, true);

  const refused = await a.tool('propose', { refinement, item: 'issue-11', markdown });
  assert.equal(refused.isError, true);
  assert.match(refused.content[0].text, /settled.*build it.*ask\(\)/s, 'the agent is told to build it, or to ask');
  const addNew = await a.tool('propose', { refinement, parent: 'issue-11', kind: 'task', title: 'Another' });
  assert.equal(addNew.isError, true, 'nor can it add an item under it');

  const mine = (await rest('POST', `/api/projects/${pid}/changesets`, { scopeId: (await item(11)).id, author: 'Ken' })).changeset;
  const person = await rest('PUT', `/api/projects/${pid}/changesets/${mine.id}/items`, { key: 'issue-11', title: (await item(11)).title, markdown });
  assert.ok(person.changeset.items.length, 'a person is never refused');

  await rest('PATCH', `/api/projects/${pid}/nodes/${web.id}`, { settled: false });
  assert.ok((await a.use('propose', { refinement, item: 'issue-11', markdown })).proposed, 'reopened: agents may propose again');
});

test('SETTLE-05 a settled item\'s unbuilt behaviours are offered as ready work, and can be claimed', async () => {
  const { agent, rest, pid, item } = await setup();
  const a = await agent('Builder');
  assert.ok(!(await a.use('next_work', {})).work.some((w) => w.item === 'issue-13'), 'planned work is not offered');
  await rest('PATCH', `/api/projects/${pid}/nodes/${(await item(13)).id}`, { settled: true });
  const offered = (await a.use('next_work', {})).work.find((w) => w.item === 'issue-13');
  assert.deepEqual(offered?.behaviours.map((b) => b.id), ['DEP-01']);
  assert.ok((await a.use('claim', { behaviours: ['DEP-01'] })).claimed);
});

test('QUEUE-01 everything people leave for agents is one queue, oldest first, each waiting or taken, and a handled one leaves it', async () => {
  const { rest, pid, agent, clock } = await setup();
  const asker = await agent('Builder');
  await asker.use('standup');
  const { question } = await asker.use('ask', { place: 'issue-11', question: 'How long should a claim last?' });
  // Ken leaves three things while no agent is running: an @Claude comment, an answer, and a revision he hands on.
  clock.now += 60_000;
  const { comment } = await annotate(rest, pid, { text: '@Claude this Why says nothing' });
  clock.now += 60_000;
  await rest('POST', `/api/projects/${pid}/questions/issue-11/${question}/answer`, { text: 'Two hours.', by: 'Ken' });
  clock.now += 60_000;
  const claims = (await rest('GET', `/api/projects/${pid}`)).nodes.find((n) => n.title === '#11 Claims');
  const { changeset: cs } = await rest('POST', `/api/projects/${pid}/changesets`, { author: 'Ken' });
  await rest('PUT', `/api/projects/${pid}/changesets/${cs.id}/items`, { key: 'issue-11', title: claims.title, markdown: claims.body.replace('then it is held.', 'then it is held for two hours.') });
  await rest('POST', `/api/projects/${pid}/changesets/${cs.id}/items/issue-11/refine`, {});

  const b = await agent('Reviewer');
  const { queue } = await b.use('standup');
  assert.deepEqual(queue.map((q) => [q.kind, q.item, q.by]), [['comment', 'issue-11', 'Ken'], ['answer', 'issue-11', 'Ken'], ['edit', 'issue-11', 'Ken']], 'one list, oldest first');
  assert.deepEqual(queue.map((q) => q.state), ['taken', 'waiting', 'taken'], 'what the standup handed over is taken; the answer waits for its asker');
  assert.equal(queue[0].taken_by, `Reviewer (${b.id})`);
  const [held] = (await b.use('inbox')).queue;
  assert.ok(held.until > held.at, 'taken for a while, then free again');

  // Handled, an action leaves the queue: a reply in the comment's thread.
  await b.use('reply', { annotation: comment.id, item: 'issue-11', text: 'Rewrote the Why.' });
  assert.deepEqual((await b.use('inbox')).queue.map((q) => q.kind), ['answer', 'edit']);
});

test('QUEUE-03 what nobody has picked up a few minutes on goes to every agent that connects, heads its standup, and shows in red with the reason', async () => {
  const { a, agent, rest, pid, clock, question } = await answered();
  const b = await agent('Reviewer');
  assert.ok(!(await b.use('standup')).queue?.some((q) => q.nobody_picked_up), 'just answered: it waits for the agent that asked');
  assert.ok(!(await rest('GET', `/api/projects/${pid}/notes`)).questions['issue-11'].unseen);
  // A comment to Claude, handed to the first agent to call, which then goes quiet.
  const { comment } = await rest('POST', `/api/projects/${pid}/comments`, { itemKey: 'issue-10', anchor: { on: 'item' }, text: '@Claude is the zoom too fast?', author: 'Ken' });
  assert.deepEqual((await a.use('inbox')).addressed_to_you_now.map((x) => x.annotation), [comment.id]);
  assert.ok(!(await b.use('inbox')).addressed_to_you_now?.length, 'it is the first agent\'s for now');

  clock.now += 6 * 60_000; // nobody has picked either up
  const r = await b.use('standup');
  assert.match(r.first_step, /^Nobody has picked up what Ken left on #11 Claims \(an answer to apply\), so it's yours now: inbox\(item: "issue-11"\)/);
  assert.ok(r.queue.find((q) => q.question_id === question).nobody_picked_up);
  assert.deepEqual((await b.use('inbox', { item: 'issue-11' })).answers_to_apply.map((x) => x.question_id), [question], 'the other agent can take it');
  assert.equal((await rest('GET', `/api/projects/${pid}/notes`)).questions['issue-11'].unseen, 1, 'its card says so, in red');
  assert.ok(r.queue.find((q) => q.item === 'issue-10').nobody_picked_up, 'the comment too');
  assert.deepEqual((await b.use('inbox')).addressed_to_you_now?.map((x) => x.annotation), [comment.id], 'and the other agent gets it');
});

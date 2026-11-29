import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../app.mjs';
import { createModel } from '../model/index.mjs';
import { createLive } from '../live.mjs';

// The live connection as API Gateway runs it: pages connect with a ticket, and what the function sends lands in `inbox`.
async function setup() {
  const dir = await mkdtemp(join(tmpdir(), 'projectmap-live-'));
  let live = null;
  const model = await createModel({ DATA_FILE: join(dir, 'db.json') }, { onBeat: (pid, pulse) => live?.notify(pid, pulse) });
  const inbox = new Map();
  const closed = new Set();
  live = createLive({
    model,
    log: { warn() {} },
    send: async (connId, message) => {
      if (closed.has(connId)) throw Object.assign(new Error('gone'), { gone: true });
      inbox.set(connId, [...(inbox.get(connId) ?? []), message]);
    },
  });
  const api = createApi({ model, accessKey: 'k', log: { error() {} }, liveUrl: 'wss://live.example/live' });
  const call = (method, path, body, key = 'k') => api({ method, path, body, headers: key ? { 'x-projectmap-key': key } : {} });
  const pid = (await call('GET', '/api/projects')).body.projects[0].id;
  const enter = async (connId, name) => {
    const { body } = await call('POST', `/api/projects/${pid}/live/ticket`, { name });
    assert.equal(body.url, 'wss://live.example/live');
    assert.equal((await live.connect(connId, { ticket: body.ticket })).status, 200);
    return body.ticket;
  };
  const take = (connId) => {
    const got = inbox.get(connId) ?? [];
    inbox.delete(connId);
    return got;
  };
  return { call, live, pid, enter, take, closed };
}

test('LIVE-16 a page on the live connection hears of each change in its project at once, and only someone let in can open one', async () => {
  const { call, live, pid, enter, take, closed } = await setup();
  assert.equal((await call('POST', `/api/projects/${pid}/live/ticket`, {}, '')).status, 401, 'a ticket needs the same sign-in as every call');
  assert.equal((await live.connect('nobody', { ticket: 'made-up' })).status, 401);
  const used = await enter('a', 'Ken');
  assert.equal((await live.connect('again', { ticket: used })).status, 401, 'a ticket opens one connection');
  await enter('b', 'Sam');

  const { nodes } = (await call('GET', `/api/projects/${pid}`)).body;
  const node = nodes.find((n) => n.parentId);
  take('a');
  take('b');
  await call('PATCH', `/api/projects/${pid}/nodes/${node.id}`, { title: 'Renamed while they watch' });
  const [heard] = take('a').filter((m) => m.type === 'pulse');
  assert.ok(heard?.pulse?.v, 'the change arrives as the project’s new pulse');
  assert.equal(heard.pulse.v, (await call('GET', `/api/projects/${pid}/pulse`)).body.pulse.v, 'the same pulse a page would read');
  assert.equal(take('b').filter((m) => m.type === 'pulse').length, 1, 'every page on the project hears it');

  closed.add('b');
  await call('PATCH', `/api/projects/${pid}/nodes/${node.id}`, { title: 'Renamed again' });
  assert.equal(take('a').filter((m) => m.type === 'pulse').length, 1);
  take('b');
  await call('PATCH', `/api/projects/${pid}/nodes/${node.id}`, { title: 'And again' });
  assert.equal(take('a').filter((m) => m.type === 'pulse').length, 1);
  assert.equal(take('b').length, 0, 'a connection found gone is dropped, not tried for ever');
});

test('LIVE-17 the people with an item open are told of each other, by name, and of each one leaving', async () => {
  const { live, enter, take } = await setup();
  await enter('a', 'Ken');
  await enter('b', 'Sam');
  await enter('c', 'Ada');
  await live.message('a', JSON.stringify({ action: 'look', item: 'issue-572' }));
  await live.message('b', JSON.stringify({ action: 'look', item: 'issue-572' }));
  await live.message('c', JSON.stringify({ action: 'look', item: 'issue-13' }));
  const latest = (connId) => take(connId).filter((m) => m.type === 'presence').at(-1);
  const on = (p, item) => p.here.filter((h) => h.item === item && h.id !== p.you).map((h) => h.name).sort();

  const ken = latest('a');
  assert.deepEqual(on(ken, 'issue-572'), ['Sam'], 'Ken sees Sam on the item, and not himself');
  assert.deepEqual(on(latest('b'), 'issue-572'), ['Ken']);
  assert.deepEqual(on(latest('c'), 'issue-13'), [], 'Ada is alone on hers');
  assert.ok(ken.here.every((h) => !['a', 'b', 'c'].includes(h.id)), 'a page never learns another connection’s own id');

  await live.message('b', JSON.stringify({ action: 'look', item: null }));
  assert.deepEqual(on(latest('a'), 'issue-572'), [], 'Sam closed the item');
  await live.message('b', JSON.stringify({ action: 'look', item: 'issue-572' }));
  take('a');
  await live.disconnect('b');
  assert.deepEqual(on(latest('a'), 'issue-572'), [], 'Sam dropped off');
});

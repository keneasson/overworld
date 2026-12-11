// Shared config (#688), tested the way it is used: through the API's routes, and through the store's own functions for what no route returns.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createApi } from '../app.mjs';
import { createConf } from '../conf.mjs';
import { modelFor } from '../model/index.mjs';
import { fileTable } from '../model/table.mjs';
import { fakeKms } from './fake-kms.mjs';

const PROJECT = { nodes: [{ id: 'root', title: 'App', kind: 'project' }] };
const SECRET = 'sk-ant-very-secret-value-123';

async function setup() {
  const file = join(await mkdtemp(join(tmpdir(), 'overworld-conf-')), 'table.json');
  const model = modelFor(fileTable(file));
  const logged = [];
  const conf = createConf({ model, kms: fakeKms() });
  const api = createApi({ model, conf, accessKey: 'k', log: { error: (e) => logged.push(String(e?.stack ?? e)) } });
  const call = (method, path, body) => api({ method, path, body, headers: { 'x-projectmap-key': 'k' } });
  const pid = async () => (await call('POST', '/api/import/json', PROJECT)).body.project.id;
  return { call, conf, model, file, logged, pid, dump: () => readFile(file, 'utf8') };
}

test('CONF-05 a saved value is encrypted before it is written, opens only in its own project and environment, and no route returns it', async () => {
  const { call, conf, model, dump, logged, pid } = await setup();
  const a = await pid();
  const b = await pid();
  const saved = await call('PUT', `/api/projects/${a}/conf/preview/AI_KEY`, { value: SECRET, by: 'Ken' });
  assert.equal(saved.status, 200);
  assert.equal(await conf.reveal(a, 'preview', 'AI_KEY'), SECRET);

  // Nothing readable holds it: not the table, not any route's answer, not the logs.
  const answers = [await call('GET', `/api/projects/${a}/conf/preview`), await call('GET', `/api/projects/${a}/conf/preview/AI_KEY`), saved];
  for (const text of [await dump(), JSON.stringify(answers), logged.join('\n')]) assert.ok(!text.includes(SECRET));
  assert.ok(!JSON.stringify(answers).includes('"blob"') && !JSON.stringify(answers).includes('ciphertext'));

  // A ciphertext copied into another environment's, or another project's, place fails to decrypt.
  const row = await model.conf.get(a, 'preview', 'AI_KEY');
  await model.conf.put(a, { ...row, env: 'staging' }, 0);
  await model.conf.put(b, { ...row, env: 'preview' }, 0);
  await assert.rejects(conf.reveal(a, 'staging', 'AI_KEY'));
  await assert.rejects(conf.reveal(b, 'preview', 'AI_KEY'));
});

test('CONF-06 replacing a value keeps only the new one, raises the version, and records who changed it and when', async () => {
  const { call, conf, dump, pid } = await setup();
  const a = await pid();
  const path = `/api/projects/${a}/conf/preview/AI_KEY`;
  const first = (await call('PUT', path, { value: 'old-value-111', by: 'Ken' })).body.entry;
  const second = (await call('PUT', path, { value: 'new-value-222', by: 'Sam', base: 1 })).body.entry;
  assert.deepEqual([first.version, second.version], [1, 2]);
  assert.notEqual(first.fingerprint, second.fingerprint);
  assert.deepEqual(second.history.map((h) => [h.version, h.by, h.fingerprint]), [[1, 'Ken', first.fingerprint], [2, 'Sam', second.fingerprint]]);
  assert.ok(second.history.every((h) => h.at));
  assert.equal(await conf.reveal(a, 'preview', 'AI_KEY'), 'new-value-222');
  const text = await dump();
  assert.ok(!text.includes('old-value-111') && !text.includes('new-value-222'));
});

test('CONF-07 a save based on an older version writes nothing and names who changed it; two saves at the same moment cannot both win; overwriting is explicit', async () => {
  const { call, conf, pid } = await setup();
  const a = await pid();
  const path = `/api/projects/${a}/conf/preview/AI_KEY`;
  await call('PUT', path, { value: 'first', by: 'Ken' });
  await call('PUT', path, { value: 'second', by: 'Sam', base: 1 });

  const stale = await call('PUT', path, { value: 'mine', by: 'Pat', base: 1 });
  assert.equal(stale.status, 409);
  assert.equal(stale.body.conflict.by, 'Sam');
  assert.ok(stale.body.conflict.at && stale.body.conflict.version === 2);
  assert.equal(await conf.reveal(a, 'preview', 'AI_KEY'), 'second');

  const raced = await Promise.all([call('PUT', `/api/projects/${a}/conf/preview/OTHER`, { value: 'x', by: 'Ken' }), call('PUT', `/api/projects/${a}/conf/preview/OTHER`, { value: 'y', by: 'Sam' })]);
  assert.deepEqual(raced.map((r) => r.status).sort(), [200, 409]);

  const forced = await call('PUT', path, { value: 'mine', by: 'Pat', base: 1, overwrite: true });
  assert.equal(forced.body.entry.version, 3);
  assert.equal(await conf.reveal(a, 'preview', 'AI_KEY'), 'mine');
});

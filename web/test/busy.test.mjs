// The server turning a request away because too many run at once (#13).
import { test } from 'node:test';
import assert from 'node:assert/strict';

test('LIVE-18 a request the server turns away as busy is tried again and succeeds, never shown as an error; a refusal with a reason still is one', async (t) => {
  const { api } = await import('../src/api.js');
  const answers = [];
  t.mock.method(globalThis, 'fetch', async () => {
    const next = answers.shift();
    return new Response(JSON.stringify(next.body), { status: next.status });
  });
  answers.push({ status: 429, body: { Message: 'Rate Exceeded.' } }, { status: 200, body: { project: { id: 'p' }, nodes: [] } });
  const got = await api.getProject('p');
  assert.equal(got.project.id, 'p', 'the second try answers');
  assert.equal(answers.length, 0);

  answers.push({ status: 429, body: { error: 'GitHub rate limit reached — add a token or try later' } }, { status: 200, body: {} });
  await assert.rejects(api.getProject('p'), /GitHub rate limit/, 'our own limit, with its reason, is said at once');
});

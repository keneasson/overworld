// What an open page asks for when the map moves (#13).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ALL_PARTS, holdings, partsFor } from '../src/model/catch-up.js';

test('LIVE-19 a page asks only for what a change could touch, everything when it can\'t tell, and says what it holds', () => {
  assert.deepEqual(partsFor(['comment']), ['notes', 'builds', 'comments'], 'a comment never fetches the map');
  assert.deepEqual(partsFor(['claim']), ['claims', 'builds']);
  assert.ok(partsFor(['node']).includes('project'));
  assert.deepEqual(partsFor(['comment', '?']), ALL_PARTS, 'a missed or unknown change asks for everything');
  const held = holdings();
  held.took({ versions: { project: 'a1', comments: 'c1' } }, 'issue-4');
  assert.equal(held.have('issue-4'), 'project:a1,comments:c1');
  assert.equal(held.have('issue-5'), 'project:a1', 'another item’s comments are never claimed as held');
});

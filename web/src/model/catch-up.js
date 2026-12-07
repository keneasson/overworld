// What an open page asks for when the map moves (#13 LIVE-19): only the parts the change could touch, and none it
// already holds unchanged. The pulse says what kind of thing was written; a beat whose kind isn't known asks for all.

export const ALL_PARTS = ['project', 'claims', 'changesets', 'notes', 'builds', 'comments'];

// Items carry their open refinements, questions and what can be built; comments carry the notes and agents' build notes.
const PARTS_OF = {
  node: ['project', 'changesets', 'notes', 'builds'],
  changeset: ['changesets', 'notes'],
  comment: ['comments', 'notes', 'builds'],
  claim: ['claims', 'builds'],
};

/** The parts to ask for after beats of these kinds (null or an unknown kind: everything). */
export function partsFor(kinds) {
  const out = new Set();
  for (const k of kinds) {
    if (!PARTS_OF[k]) return [...ALL_PARTS];
    for (const p of PARTS_OF[k]) out.add(p);
  }
  return ALL_PARTS.filter((p) => out.has(p));
}

/** What a page holds, part by part, so the server can leave out what hasn't moved. Comments are per item. */
export function holdings() {
  let versions = {};
  let item = null;
  return {
    have(forItem) {
      const v = { ...versions };
      if (forItem !== item) delete v.comments;
      return Object.entries(v).map(([p, h]) => `${p}:${h}`).join(',');
    },
    took(got, forItem) {
      versions = { ...versions, ...(got.versions ?? {}) };
      if ('comments' in (got.versions ?? {})) item = forItem;
    },
    forget() {
      versions = {};
      item = null;
    },
  };
}

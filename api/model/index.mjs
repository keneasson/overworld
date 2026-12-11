// The model: every read and write of the app's data goes through an access pattern here.
// api/app.mjs (the controller) calls them by name and never sees keys or DynamoDB.
// See README.md in this folder for the table design.

import { createTable } from './table.mjs';
import { projects } from './access-patterns/projects.mjs';
import { nodes } from './access-patterns/nodes.mjs';
import { flags } from './access-patterns/flags.mjs';
import { changesets } from './access-patterns/changesets.mjs';
import { comments, queue, questions } from './access-patterns/comments.mjs';
import { errors } from './access-patterns/errors.mjs';
import { conf } from './access-patterns/conf.mjs';
import { coverage } from './access-patterns/coverage.mjs';
import { photos, uploads } from './access-patterns/photos.mjs';
import { audits, budgets, jobs, leases, links } from './access-patterns/sync.mjs';
import { findings } from './access-patterns/coherence.mjs';
import { vectors } from './access-patterns/vectors.mjs';
import { signIn } from './access-patterns/sign-in.mjs';
import { ids } from './access-patterns/ids.mjs';
import { pulse, pulsing } from './access-patterns/pulse.mjs';
import { live } from './access-patterns/live.mjs';
import { actions, agents, builds, claims, facts, handoffs, limits, requests } from './access-patterns/agents.mjs';

/** `onBeat(projectId, pulse)` hears every move of a project's pulse, so open pages can be told at once (#572 LIVE-16). */
export async function createModel(env = process.env, { onBeat } = {}) {
  return modelFor(await createTable(env), { onBeat });
}

export function modelFor(raw, { onBeat } = {}) {
  // Every write people would see moves its project's pulse, so open pages reload it (#13 ADOPT-23).
  const table = pulsing(raw, onBeat);
  return {
    pulse: pulse(table),
    live: live(table),
    projects: projects(table), nodes: nodes(table), flags: flags(table), errors: errors(table), changesets: changesets(table), comments: comments(table), queue: queue(table), questions: questions(table),
    jobs: jobs(table), leases: leases(table), budgets: budgets(table), audits: audits(table), links: links(table),
    agents: agents(table), builds: builds(table), claims: claims(table), handoffs: handoffs(table), facts: facts(table), actions: actions(table), requests: requests(table), limits: limits(table),
    findings: findings(table), vectors: vectors(table),
    coverage: coverage(table), conf: conf(table),
    photos: photos(table), uploads: uploads(table),
    signIn: signIn(table),
    ids: ids(table),
  };
}

// Whose turn it is in a refinement (#13 ADOPT-20, ADOPT-21). A person's own edit is a turn in the conversation, not a
// decision waiting to be made: it goes to an agent, and it is offered for adoption once an agent has marked it ready.
// The API, the agents' hand-off, the panel and the Review list all read it here, so they never disagree.

/** An agent writes as "Name (a1b2c)", its name and its short id (AGENT-01); a person writes as their name. */
export const byAgent = (author) => /\s\(a[0-9a-f]{4}\)$/.test(String(author ?? ''));

/**
 * Whose turn an item's change in a refinement is: 'writing' while a person is still writing their own version (only they see
 * it until Done), and otherwise null: it is there for anyone to adopt or refine. No turn ever gates a person (Ken, 2026-11-29:
 * a conversation, not a dictatorship): an agent refines a shared change, but nobody waits for it to.
 */
export function turnOf(cs, item) {
  if (!cs || !item || item.new || cs.report || byAgent(cs.author)) return null;
  return item.writing ? 'writing' : null;
}

/** A person's shared change that no agent has looked at yet: it is handed to one to refine (ADOPT-20), and blocks nobody. */
export const awaitsAgent = (cs, item) => Boolean(cs && item && !item.new && !cs.report && !byAgent(cs.author) && !item.writing && !item.looked);

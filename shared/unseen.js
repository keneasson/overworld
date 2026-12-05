// What a person left for agents that nobody has picked up (#768 QUEUE-03): an answer, a comment to an agent or an edit
// still waiting a few minutes after it joined the queue. It goes to every agent that connects, heads their standup, and
// shows in red where the person wrote it, with the reason. Both sides read it from here, so they agree.

/** How long an action waits before it counts as nobody having picked it up. */
export const UNSEEN_MINUTES = 5;

/** Why nobody has: Overworld's own agent (#573) would take it within seconds, and it isn't set up yet. */
export const UNSEEN_REASON = "Overworld's own agent isn't set up yet (#573), and no connected agent has taken it";

/** Has something that joined the queue at `at` waited long enough that nobody has picked it up? */
export const isUnseen = (at, now = Date.now()) => Boolean(at) && now - Date.parse(at) > UNSEEN_MINUTES * 60_000;

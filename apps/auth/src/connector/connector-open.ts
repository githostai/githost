// What a person's connection (an app they connected, acting as them) may ask an Account for today.
// Its tools make these calls and no others, so anything that isn't named here, a read as much as a
// change, is refused before the act's own checks, and a route added later stays closed until
// somebody opens it here (ConnectorOps.requireOpen).
//
// Some of it is open to every connection. The rest its person approved by name on the Connect page
// (`ACTS`): the connection's row keeps the names, its seal carries them, and a connection made before
// an act was there doesn't have it, so it's refused until they connect the app again.
//
// It says what's open now, not what a person should be able to do from a chat: that is worked out
// in githost#583, and what it opens is added here in the same change as the tool that asks for it.

/** A route by its method and path, as ACCOUNT_ROUTES names it. */
interface RouteName {
  readonly method: string;
  readonly path: string;
}

/**
 * What a person approves by name, each for what it does and never for a route: `goals`, give their
 * agents goals and answer whether one is done; `stop`, stop their agents.
 */
const ACTS = ["goals", "stop"] as const;
type Act = (typeof ACTS)[number];

const isAct = (value: unknown): value is Act => ACTS.some((a) => a === value);

/** The reads open to a connection: how its person's agents stand (agents, agent, timeline). */
const OPEN_READS: ReadonlySet<string> = new Set([
  "GET /agents",
  "GET /tree",
  "GET /grant",
  "GET /goal",
  "GET /session/list",
  // One it proposed: what it says, and how far its start got (propose_program).
  "GET /proposals/:id",
]);

/** The changes open to a connection. */
const OPEN_CHANGES: ReadonlySet<string> = new Set([
  // start_agent, for an agent that exists: the act's own checks say whose.
  "POST /session",
  // What each of its requests costs, charged by mcp on its seal.
  "POST /rate/charge",
  // A program for its person to look at and press themselves (propose_program). Pressing stays theirs.
  "POST /proposals",
  "PUT /proposals/:id",
]);

/** The changes open to a connection whose person approved the act. Lifting a stop is in none. */
const OPEN_FOR: ReadonlyMap<string, Act> = new Map([
  ["PUT /goal", "goals"],
  ["POST /goal/calls", "goals"],
  ["PUT /stop", "stop"],
]);

/**
 * How `route` stands for a connection its person approved `acts` for: `open`, `closed` to every
 * connection, or `unapproved`, open to one approved for an act this one doesn't have.
 */
function standsFor(
  route: RouteName,
  acts: readonly string[],
): "open" | "closed" | "unapproved" {
  const key = route.method + " " + route.path;
  if (OPEN_READS.has(key) || OPEN_CHANGES.has(key)) return "open";
  const act = OPEN_FOR.get(key);
  if (act === undefined) return "closed";
  return acts.includes(act) ? "open" : "unapproved";
}

export { ACTS, OPEN_CHANGES, OPEN_FOR, OPEN_READS, isAct, standsFor };
export type { Act, RouteName as Route };

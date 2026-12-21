// What a person's connection (an app they connected, acting as them) may ask an Account for today.
// Its tools make these calls and no others, so anything that isn't named here, a read as much as a
// change, is refused before the act's own checks, and a route added later stays closed until
// somebody opens it here (ConnectorOps.requireOpen).
//
// It says what's open now, not what a person should be able to do from a chat: that is worked out
// in githost#583, and what it opens is added here in the same change as the tool that asks for it.

/** A route by its method and path, as ACCOUNT_ROUTES names it. */
interface RouteName {
  readonly method: string;
  readonly path: string;
}

/** The reads open to a connection: how its person's agents stand (agents, agent, timeline). */
const OPEN_READS: ReadonlySet<string> = new Set([
  "GET /agents",
  "GET /tree",
  "GET /grant",
  "GET /session/list",
  // A program its person means to start, as it wrote it down (githost/program#314): they press, on the page.
  "GET /proposals/:id",
]);

/** The changes open to a connection. */
const OPEN_CHANGES: ReadonlySet<string> = new Set([
  // start_agent, for an agent that exists: the act's own checks say whose.
  "POST /session",
  // What each of its requests costs, charged by mcp on its seal.
  "POST /rate/charge",
  // Writing one down, and changing one nobody has pressed. Pressing it takes the person, signed in.
  "POST /proposals",
  "PUT /proposals/:id",
]);

/** Whether a connection may ask for `route` today. */
function isOpen(route: RouteName): boolean {
  const key = route.method + " " + route.path;
  return OPEN_READS.has(key) || OPEN_CHANGES.has(key);
}

export { OPEN_CHANGES, OPEN_READS, isOpen };
export type { RouteName as Route };

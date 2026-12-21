// What a person's connection (an app they connected, acting as them) may ask an Account for today.
// Its tools make these calls and no others, so a change that isn't named here is refused before the
// act's own checks, and a route added later stays closed until somebody opens it here.
//
// It says what's open now, not what a person should be able to do from a chat: that is worked out
// in githost#583, and what it opens is added here in the same change as the tool that asks for it. connector-ops.ts
// requireOpen holds the Account to it.

/** A route by its method and path, as ACCOUNT_ROUTES names it. */
interface RouteName {
  readonly method: string;
  readonly path: string;
}

/** The changes open to a connection, by method and path: any other is not open yet. */
const OPEN_CHANGES: ReadonlySet<string> = new Set([
  // start_agent, for an agent that exists: the act's own checks say whose.
  "POST /session",
  // What each of its requests costs, charged by mcp on its seal.
  "POST /rate/charge",
]);

/** The reads not open to a connection yet; its tools ask for none of them. Every other read is. */
const CLOSED_READS: ReadonlySet<string> = new Set([
  "GET /tokens",
  "GET /tokens/ending",
  "GET /tokens/:tokenId/agents",
  // An agent's page, which reads its tokens too when asked.
  "GET /page",
  "GET /runners",
  "GET /runners/:id",
  "GET /runners/:id/allowed",
  "GET /billing",
]);

/** Whether a connection may ask for `route` today. */
function isOpen(route: RouteName): boolean {
  const key = route.method + " " + route.path;
  return route.method === "GET"
    ? !CLOSED_READS.has(key)
    : OPEN_CHANGES.has(key);
}

export { CLOSED_READS, OPEN_CHANGES, isOpen };
export type { RouteName as Route };

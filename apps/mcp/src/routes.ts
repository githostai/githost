// Every route the mcp Worker serves, with what it accepts and its subrequest bound (lib's
// route-table). Two tables:
// - **MCP_ROUTES**, the public ones on mcp's host. They take a raw bearer (or nothing): mcp is the
//   front that turns it into a seal at auth.
// - **SESSION_ROUTES**, inside a SessionDomain object. mcp's own Domain, so they accept mcp's own
//   service claims only, `on` the seal of the request they serve.
// config's `limits.subrequests` for mcp is the most of these (resources.ts).
import {
  anonymous,
  maxSubrequests,
  raw,
  service,
  type Route,
} from "@githost/lib/route-table";
import { REQUEST_RETRIES } from "@githost/directory/read";

/**
 * The most subrequests one tool may make (each tool declares a fixed bound). 13: `open_issue` into a
 * Project it asks first, below another issue, blocked by others and with four images, each an upload. Next, 9: `agent`, which answers
 * "How is it getting on?" whole (progress-kit.ts), so that a chat needn't ask four to six times. Next, 8:
 * whoami for an agent on a fine-grained token: its Account, what those around it said, what its words
 * name and which of it the agent reads, the names, the token's repositories, and a goal issue's
 * repository and issue.
 * (send: five recipients and the directory batch that resolves them, 6.)
 */
const MAX_TOOL_BOUND = 13;

/** What every session route accepts: mcp's service claims for the session, on the caller's seal. */
const SESSION_ACCEPT = { iss: ["mcp"], purpose: "session" } as const;

/**
 * `POST /mcp`'s fixed calls besides the tool's own: the limiter (one, the anonymous or the
 * credential's), auth's POST /rate/charge on a cached seal, its verify on a miss or when that charge says the
 * agent changed since, the session read, on a Domain's `grant-stale` one re-verify and the one
 * retried call, on a `grant-pending` the one call retried after its wait, and on a tool's error the
 * one read that says whether the caller reads the repository it's about, and one of its owner's Tenant where
 * that isn't answering. And what its one Reads of
 * the directory may add: found()'s one primary retry, and one late read asked again (d1.ts REQUEST_RETRIES).
 */
const MCP_FIXED_CALLS = 1 + 2 + 1 + 2 + 1 + 2 + REQUEST_RETRIES;

const MCP_ROUTES: readonly Route[] = [
  {
    aspect: "transport",
    method: "POST",
    path: "/mcp",
    accepts: [raw, anonymous],
    subrequests: MCP_FIXED_CALLS + MAX_TOOL_BOUND,
    summary:
      "JSON-RPC (initialize, server/discover, subscriptions/listen (a stream, at no call past the caller's own check), ping, tools/list, tools/call, resources/list, resources/read): the limiter, auth's charge on a cached seal (≤), its verify (≤), the session (≤), the tool's bound, one re-verify and retry on grant-stale, one retry after waiting on grant-pending, and on a tool's error one read of the repository it's about, and one of its owner's Tenant where that doesn't answer.",
  },
  {
    aspect: "transport",
    method: "GET",
    path: "/mcp",
    accepts: [raw, anonymous],
    subrequests: 0,
    summary:
      "405, Allow: POST: no SSE stream by GET (subscriptions/listen has one).",
  },
  {
    aspect: "transport",
    method: "DELETE",
    path: "/mcp",
    accepts: [raw, anonymous],
    subrequests: 0,
    summary:
      "405, Allow: POST: a session isn't deleted by its client; it expires.",
  },
  {
    aspect: "metadata",
    method: "GET",
    path: "/.well-known/oauth-protected-resource",
    accepts: [anonymous],
    subrequests: 0,
    summary:
      "The protected resource's metadata (RFC 9728), naming auth's authorization server.",
  },
  {
    aspect: "metadata",
    method: "GET",
    path: "/.well-known/oauth-protected-resource/mcp",
    accepts: [anonymous],
    subrequests: 0,
    summary: "The same, at the path /mcp's 401 names.",
  },
];

const SESSION_ROUTES: readonly Route[] = [
  {
    aspect: "session",
    method: "POST",
    path: "/",
    accepts: [service(SESSION_ACCEPT.iss, SESSION_ACCEPT.purpose)],
    subrequests: 0,
    // Measured in mcp's own tests (rows-from-units.ts): at most 1 read and 0 written past the floor.
    rows: { read: 20, written: 0 },
    summary:
      "Open the session at initialize: the seal's subject and kind, the client's name and whether it draws views. 201, or 409 once open.",
  },
  {
    aspect: "session",
    method: "POST",
    path: "/seen",
    accepts: [service(SESSION_ACCEPT.iss, SESSION_ACCEPT.purpose)],
    subrequests: 0,
    // Measured in mcp's own tests (rows-from-units.ts): at most 1 read and 0 written past the floor.
    rows: { read: 20, written: 0 },
    summary:
      "A request's read of its session, marking it used. 404 when it isn't open, or the seal's subject didn't open it.",
  },
];

/** The most calls one alarm of each class makes: a session's end only deletes its own storage. */
const ALARM_BUDGETS = {
  SessionDomain: 0,
} as const satisfies Readonly<Record<string, number>>;

/** mcp's `limits.subrequests`: its worst route. */
function mcpMaxSubrequests(): number {
  return Math.max(
    maxSubrequests([...MCP_ROUTES, ...SESSION_ROUTES], []),
    ...Object.values(ALARM_BUDGETS),
  );
}

export {
  ALARM_BUDGETS,
  MAX_TOOL_BOUND,
  MCP_FIXED_CALLS,
  MCP_ROUTES,
  SESSION_ACCEPT,
  SESSION_ROUTES,
  mcpMaxSubrequests,
};

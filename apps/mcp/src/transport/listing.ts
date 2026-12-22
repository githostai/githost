// What tells a 2025 client its list of tools is older than the one it would be served now (githost#710).
// The session id handed back at initialize begins with a short hash of that list. A later request
// whose id names another list is answered 404, as a session githost no longer knows: the client
// initializes again and reads the list again, then makes its call once more (Claude Code 2.1.353 does
// all three, checked on #710). A 2026 client has no session, and hears by listen.ts. Nothing is stored for it, and only a change to what that caller can
// call moves the hash, never a deploy by itself.

import * as Session from "../session/session.ts";
import { CLIENT_KINDS, describe, toolsFor } from "../tools/tools.ts";

/** Hex characters of the list's hash a session id begins with. */
const HASH_CHARS = 16;

/** A session id: the list's hash, a dot, then the stored session's id or, for an agent, a random one. */
const SESSION_ID = new RegExp(
  "^([0-9a-f]{" + String(HASH_CHARS) + "})\\.(.+)$",
);

/** The hash of each caller kind's list, worked out once in this isolate. */
const hashes = new Map<boolean, Promise<string>>();

/**
 * The hash of what a connector, or an agent, is offered: a connector's list for every kind of client,
 * since it's checked before the session that says which is read. The list doesn't depend on
 * a grant (a tool the grant doesn't cover is refused when called); if it comes to, the grant belongs
 * in this hash.
 */
function listHash(connector: boolean): Promise<string> {
  const known = hashes.get(connector);
  if (known !== undefined) return known;
  const lists = (connector ? CLIENT_KINDS : [undefined]).map((client) =>
    toolsFor(client).map((t) => describe(t, client?.views ?? false)),
  );
  const hashed = crypto.subtle
    .digest("SHA-256", new TextEncoder().encode(JSON.stringify(lists)))
    .then((digest) =>
      [...new Uint8Array(digest)]
        .map((b) => b.toString(16).padStart(2, "0"))
        .join("")
        .slice(0, HASH_CHARS),
    );
  hashes.set(connector, hashed);
  return hashed;
}

/** The session id a client is handed: `stored` for a connector's session, else one nothing keeps. */
async function sessionIdFor(
  connector: boolean,
  stored: string | undefined,
): Promise<string> {
  return (await listHash(connector)) + "." + (stored ?? Session.newSessionId());
}

/**
 * What a session id names: the stored session's id after the hash, for a connector (undefined for an
 * agent's, which nothing keeps); "stale" for one of another list, or of no form githost hands out.
 */
async function storedOf(
  connector: boolean,
  id: string,
): Promise<{ readonly stored: string | undefined } | "stale"> {
  const m = SESSION_ID.exec(id);
  const [, hash, rest] = m ?? [];
  if (hash === undefined || rest === undefined) return "stale";
  if (hash !== (await listHash(connector))) return "stale";
  if (!connector) return { stored: undefined };
  return Session.isSessionId(rest) ? { stored: rest } : "stale";
}

export { listHash, sessionIdFor, storedOf };

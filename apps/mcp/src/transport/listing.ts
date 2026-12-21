// What tells a client its list of tools is older than the one it would be served now (githost#710).
// The session id handed back at initialize begins with a short hash of that list. Only a change to
// what that caller can call moves the hash, never a deploy by itself, and nothing is stored for it.
//
// A connector's request whose id names another list is answered 404, as a session githost no longer
// knows: its client initializes again and reads the list again (Claude Code 2.1.353 does, checked on
// #710). An agent's is answered, and told so: under the Agent SDK, as the program's sessions run,
// Claude Code takes a changed list only over a GET stream githost doesn't hold, and even then keeps
// a tool it already had as it first read it (probed on #710). So a 404 would only start a session that
// still can't see the change, and what does reach the model is the call's answer. Arguments aren't
// checked against the client's list, so a parameter it doesn't show still works once it's named.

import * as Session from "../session/session.ts";
import { describe, toolsFor } from "../tools/tools.ts";

/** Hex characters of the list's hash a session id begins with. */
const HASH_CHARS = 16;

/** A session id: the list's hash, a dot, then the stored session's id or, for an agent, a random one. */
const SESSION_ID = new RegExp(
  "^([0-9a-f]{" + String(HASH_CHARS) + "})\\.(.+)$",
);

/** The hash of each caller kind's list, worked out once in this isolate. */
const hashes = new Map<boolean, Promise<string>>();

/**
 * The hash of what a connector, or an agent, is offered: both of a connector's lists, with views and
 * without, since it's checked before the session that says which is read. The list doesn't depend on
 * a grant (a tool the grant doesn't cover is refused when called); if it comes to, the grant belongs
 * in this hash.
 */
function listHash(connector: boolean): Promise<string> {
  const known = hashes.get(connector);
  if (known !== undefined) return known;
  const lists = (connector ? [false, true] : [false]).map((views) =>
    toolsFor(connector, views).map((t) => describe(t, views)),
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

/** What a request's session id names. */
type Named =
  /** A connector's stored session, of the list it's served now. */
  | { readonly kind: "stored"; readonly stored: string }
  /** An agent's, which nothing keeps: `olderList` when it read another list than it's served now. */
  | { readonly kind: "agent"; readonly olderList: boolean }
  /** A connector's of another list, or of no form githost hands out: answered 404. */
  | { readonly kind: "stale" };

/** What a session id names, for a connector or an agent. */
async function storedOf(connector: boolean, id: string): Promise<Named> {
  const m = SESSION_ID.exec(id);
  const [, hash, rest] = m ?? [];
  const current =
    hash !== undefined &&
    rest !== undefined &&
    hash === (await listHash(connector));
  if (!connector) return { kind: "agent", olderList: !current };
  return current && Session.isSessionId(rest)
    ? { kind: "stored", stored: rest }
    : { kind: "stale" };
}

export type { Named };
export { listHash, sessionIdFor, storedOf };

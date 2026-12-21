// What the caller's own credential may do, on every /api/v3 answer to it (docs/api/auth.md, "What a
// token may do"), so a program learns it from any call rather than by being refused:
// - `X-OAuth-Scopes`, GitHub's for a classic token: a person's full credential (a session or a
//   full-access token) reaches whatever the person does, so it names every classic scope githost
//   has an equivalent of. gh reads it to say what's missing. A fine-grained token has none, as on
//   GitHub; nor has an agent, which has the next one instead.
//   Beside it, `X-Accepted-OAuth-Scopes`, empty: GitHub sends both together (its /user answers an
//   empty one), and no githost route asks a full credential for a scope.
// - `X-Githost-Token-Permissions`, ours: a fine-grained token's permissions, in the syntax of
//   GitHub's `X-Accepted-GitHub-Permissions` (`contents=write,issues=read`), so a refusal's header
//   and this one compare directly. GitHub tells a fine-grained token nothing about itself. An agent's is
//   what its token and its grant both allow, its full token's too; left out where neither limits it. The
//   grant's part is what auth said beside the seal (at most a minute old, and gone at once when the grant
//   changes), so nothing may decide by it: the agent's home and each repository read the grant itself.
// - `GitHub-Authentication-Token-Expiration`, GitHub's: when the token ends, for one that does.
// A refusal's `X-Accepted-GitHub-Permissions` comes from whoever refused (repo's can.ts).
//
// Kept per request, keyed by the Request, as the rate headers are (rate-http.ts): recorded where the
// caller is authenticated, stamped once in handleApiRequest, on success and error alike. No call.
import {
  permissionsOfToken,
  permissionsWithin,
  type Principal,
} from "@githost/lib/claims";
import { acceptedPermissions } from "@githost/lib/http-error";
import type { Caller } from "../caller/caller.ts";

/**
 * GitHub's classic scopes that a person's full credential holds in full here: each names something
 * githost has, which the credential reaches as the person does. Sorted, as one list.
 */
const FULL_SCOPES: readonly string[] = [
  "admin:org",
  "admin:repo_hook",
  "delete_repo",
  "notifications",
  "repo",
  "user",
  "workflow",
];

/** Who a request was authenticated as, and what auth said of its grant. */
type Described = Pick<Caller, "principal" | "grantScopes">;

const described = new WeakMap<Request, Described>();

/** Record who `request` was authenticated as, for its headers. */
function recordCredential(request: Request, caller: Described): void {
  described.set(request, caller);
}

/** `ms` as GitHub writes a token's end: `2026-12-31 23:59:59 UTC`. */
function expirationOf(ms: number): string {
  return new Date(ms)
    .toISOString()
    .replace("T", " ")
    .replace(/\.\d+Z$/, " UTC");
}

/** What limits a caller's credential: its token, its grant, or both; undefined where neither does. */
function permissionsOf(
  principal: Principal,
  grantScopes: Described["grantScopes"],
): ReturnType<typeof permissionsOfToken> | undefined {
  if (grantScopes !== undefined)
    return permissionsWithin(principal.token, grantScopes);
  return principal.token === null
    ? undefined
    : permissionsOfToken(principal.token);
}

/** The credential headers for a caller, by name. */
function credentialHeaders({
  principal,
  grantScopes,
}: Described): Record<string, string> {
  const out: Record<string, string> = {};
  const permissions = permissionsOf(principal, grantScopes);
  if (permissions !== undefined) {
    const value = acceptedPermissions([permissions]);
    if (value !== undefined) out["X-Githost-Token-Permissions"] = value;
  } else if (principal.kind === "user") {
    out["X-OAuth-Scopes"] = FULL_SCOPES.join(", ");
    out["X-Accepted-OAuth-Scopes"] = "";
  }
  const credential = principal.credential;
  if (credential.kind === "token" && credential.expiresAt !== null)
    out["GitHub-Authentication-Token-Expiration"] = expirationOf(
      credential.expiresAt,
    );
  return out;
}

/** Stamp `request`'s credential headers on `headers`, if it was authenticated as an account. */
function stampCredential(request: Request, headers: Headers): void {
  const caller = described.get(request);
  if (caller === undefined) return;
  for (const [name, value] of Object.entries(credentialHeaders(caller)))
    headers.set(name, value);
}

export {
  FULL_SCOPES,
  credentialHeaders,
  expirationOf,
  recordCredential,
  stampCredential,
};

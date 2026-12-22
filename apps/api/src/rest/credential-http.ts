// What the caller's own credential may do, on every /api/v3 answer to it (docs/api/auth.md, "What a
// token may do"), so a program learns it from any call rather than by being refused:
// - `X-OAuth-Scopes`, GitHub's for a classic token: a credential with no limits of its own (a
//   person's session or full-access token, an agent's token) reaches whatever its account does, so
//   it names every classic scope githost has an equivalent of. Programs read it to decide what to
//   offer: gh says what's missing, and GitHub's MCP server hides the tools a scope it needs is
//   missing for. It describes the token and grants nothing: an agent's roles still decide each call. A
//   fine-grained token has none, as on GitHub, and nor has an agent that's stopped.
//   Beside it, `X-Accepted-OAuth-Scopes`, empty: GitHub sends both together (its /user answers an
//   empty one), and no githost route asks a full credential for a scope.
// - `X-Githost-Token-Permissions`, ours: a fine-grained token's permissions, in the syntax of
//   GitHub's `X-Accepted-GitHub-Permissions` (`contents=write,issues=read`), so a refusal's header
//   and this one compare directly. GitHub tells a fine-grained token nothing about itself.
//   Left out for a full token, an agent's too: its role in each repository says what it may do there.
// - `GitHub-Authentication-Token-Expiration`, GitHub's: when the token ends, for one that does.
// A refusal's `X-Accepted-GitHub-Permissions` comes from whoever refused (repo's can.ts).
//
// Kept per request, keyed by the Request, as the rate headers are (rate-http.ts): recorded where the
// caller is authenticated, stamped once in handleApiRequest, on success and error alike. No call.
import { permissionsOfToken } from "@githost/lib/claims";
import { acceptedPermissions } from "@githost/lib/http-error";
import type { Caller } from "../caller/caller.ts";

/**
 * GitHub's classic scopes that a person's full credential holds in full here: each names something
 * githost has, which the credential reaches as the person does. Sorted, as one list.
 */
const FULL_SCOPES: readonly string[] = [
  "admin:org",
  "admin:repo_hook",
  "codespace",
  "delete_repo",
  "notifications",
  "project",
  "repo",
  "user",
  "workflow",
];

/** An agent's own: codespaces are a person's. */
const AGENT_SCOPES: readonly string[] = FULL_SCOPES.filter(
  (s) => s !== "codespace",
);

/** Who a request was authenticated as. */
type Described = Pick<Caller, "principal">;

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

/** The credential headers for a caller, by name. */
function credentialHeaders({ principal }: Described): Record<string, string> {
  const out: Record<string, string> = {};
  if (principal.token !== null) {
    const value = acceptedPermissions([permissionsOfToken(principal.token)]);
    if (value !== undefined) out["X-Githost-Token-Permissions"] = value;
  } else if (principal.stopped === undefined) {
    out["X-OAuth-Scopes"] = (
      principal.kind === "agent" ? AGENT_SCOPES : FULL_SCOPES
    ).join(", ");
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

// The credential aspect: an account's tokens and sessions, the token format, and the wire types of
// verify, sign-in and the token routes.
//
// The format: `gh<k>_` + 43 base64url characters (256 random bits) +
// `.<v>.<accountId>`. The id tail routes a token straight to its account's object with no lookup;
// `v` is the format's version, so a later change is told apart without guessing. The secret is
// never stored: a token is found by the SHA-256 of its whole text, tail included, hex (256-bit
// secrets need no KDF). The tail picks the object, so the object checks it too: verify compares the
// parsed id with its own before the lookup, and the hash covers the tail, so a token whose tail was
// changed to another account's id matches nothing there.
//
// Shapes verify refuses on sight, before any lookup, with the one 401 (`refusalOf`): anything
// not in this format, a job token (`ghs_`, repo's; it never reaches auth), a runner credential
// (`ghn_`, which /runner/verify takes), and the connector's refresh tokens and codes (which only
// /connector/token takes).

import type * as Account from "../account/account.ts";
import type * as Claims from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import type * as Rate from "@githost/lib/ratelimit";
import type * as Routes from "../routes.ts";
import type * as Service from "../service/service.ts";

/**
 * p: a personal access token; s: a web session (`gho_`, GitHub's OAuth user-token prefix); u, r and
 * c: the connector's access token, refresh token and authorization code; a: an agent's session
 * token, minted for its runner; n: a runner's credential, whose tail is its owner's id (a Runner
 * row's hash, src/runner/); w: an agent's session in its browser, the page cookie (`ghw_`); b: the
 * one-time code a session's token gets to sign a browser in with (`ghb_`, only /signin/session takes
 * it); m: a codespace's terminal's, its person's (src/codespace/). Only p and s are
 * Token rows; a, w and b are kept beside their session (credential/0002, 0009), and m beside its codespace.
 */
type TokenKind = "p" | "s" | "u" | "r" | "c" | "a" | "n" | "w" | "b" | "m";

/** The kinds kept in the Token table. */
type StoredTokenKind = "p" | "s";

/**
 * The kinds POST /verify takes as its bearer: personal tokens, web sessions, the connector's access
 * tokens (mcp's OAuth clients), agents' session tokens (an agent working on its runner), and an
 * agent's browser session (only for web's pages: verify refuses it to any other caller).
 */
type VerifiedTokenKind = "p" | "s" | "u" | "a" | "w" | "m";

const VERIFIED_KINDS: ReadonlySet<TokenKind> = new Set([
  "p",
  "s",
  "u",
  "a",
  "w",
  "m",
]);

/** The format version this release mints. */
const TOKEN_VERSION = 1;

const SECRET_LENGTH = 43;
const PREFIX_OF_KIND: Readonly<Record<TokenKind, string>> = {
  p: "ghp_",
  s: "gho_",
  u: "ghu_",
  r: "ghr_",
  c: "ghc_",
  a: "gha_",
  n: "ghn_",
  w: "ghw_",
  b: "ghb_",
  m: "ghm_",
};
const KIND_OF_LETTER: Readonly<Record<string, TokenKind>> = {
  p: "p",
  o: "s",
  u: "u",
  r: "r",
  c: "c",
  a: "a",
  n: "n",
  w: "w",
  b: "b",
  m: "m",
};
/**
 * A fine-grained personal token's start, as on GitHub, whose tools read what a token is from it and look for a
 * classic token's scopes in one that starts `ghp_` (githost#789). One made before still starts `ghp_`, so what a
 * token may do is always its row's to say.
 */
const FINE_PREFIX = "github_pat_";
const TOKEN_FORMAT =
  /^(?:gh([pourcanwbm])_|github_pat_)([A-Za-z0-9_-]{43})\.([1-9][0-9]{0,5})\.([1-9][0-9]{0,15})$/;

/** What a token names, read from its text alone. */
interface ParsedToken {
  readonly kind: TokenKind;
  readonly version: number;
  readonly accountId: number;
}

/** A token's address in its account. */
interface TokenRef {
  readonly accountId: number;
  readonly tokenId: string;
}

/** A fine-grained token's narrowing; a full token has none. */
interface TokenLimits {
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  /** Repository ids (the front resolves names before it asks). */
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
}

/**
 * What a way into a person's machine was opened with, where the call names it: a browser's session by its
 * hash, or a token by its id (credential/opened-with-ops.ts).
 */
type OpenedWith = { readonly session: string } | { readonly token: string };

/** POST /tokens/stands: the id of what was named, while it stands; else null. */
interface CredentialStanding {
  readonly token: string | null;
}

/** The header a page's call into a machine names its browser's session in, by its hash (hashToken). */
const SESSION_HEADER = "x-githost-session";

/** The kind of credential a token's maker presented. */
type MadeWith = Claims.Credential["kind"];

/** What defines a token. Its id is minted with it, so Def extends Ref. */
interface TokenDef extends TokenRef, TokenLimits {
  /** The organization whose agents it manages ("agents: write"); null: none. Never a full token's. */
  readonly agentsOrg: number | null;
  readonly kind: StoredTokenKind;
  readonly name: string;
  /** SHA-256 of the token, hex. */
  readonly hash: string;
  readonly full: boolean;
  readonly expiresAt: number | null;
  /** A session's: the personal token whose sign-in opened it; null otherwise. */
  readonly openedBy: string | null;
  /** Who made it: null for a session, or with no principal. */
  readonly madeBy: number | null;
  /** What its maker presented: null with no maker, or where it isn't known. */
  readonly madeWith: MadeWith | null;
  /**
   * Its person's own hands (gh's device flow): what they do with it is shown as theirs alone. Any
   * other personal token's acts are shown as its name's, for its person (githost#112).
   */
  readonly ownHands: boolean;
}

interface TokenVal extends TokenDef {
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  /**
   * A personal token's program's app id, random (lib's newTokenAppId): what its acts carry as
   * GitHub's performed_via_github_app, and what GET /apps/:appId finds it by. A rotation keeps it.
   * null for a session (githost#112).
   */
  readonly appId: number | null;
  /**
   * Who made the first token in the line this one came from, and when: an agent's, made with another
   * token. Both null where its own maker is where it began.
   */
  readonly originBy: number | null;
  readonly originAt: number | null;
  /** The token that made it, by id in its maker's account, when a token did; null otherwise. */
  readonly madeWithId: string | null;
}

/** Whose token another came from, and when they made it: what ends with their standing. */
interface TokenOrigin {
  readonly by: number;
  readonly at: number;
}

/** The SQL row: booleans as 0 or 1, the narrowing as JSON. */
type TokenRow = {
  readonly accountId: number;
  readonly tokenId: string;
  readonly kind: StoredTokenKind;
  readonly name: string;
  readonly hash: string;
  readonly full: number;
  readonly permissions: string;
  readonly repositories: string;
  readonly refs: string | null;
  readonly paths: string | null;
  readonly expiresAt: number | null;
  readonly lastUsedAt: number | null;
  readonly revokedAt: number | null;
  readonly createdAt: number;
  readonly openedBy: string | null;
  readonly agentsOrg: number | null;
  readonly madeBy: number | null;
  readonly madeWith: string | null;
  readonly ownHands: number;
  readonly appId: number | null;
  readonly originBy: number | null;
  readonly originAt: number | null;
  readonly madeWithId: string | null;
};

/** A stored row that doesn't decode: the row is damaged, never the caller's error. */
function malformed(column: string): Error {
  return new Error("token row: malformed " + column);
}

function decodePermissions(text: string): TokenLimits["permissions"] {
  const value: unknown = JSON.parse(text);
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw malformed("permissions");
  const entries: [string, unknown][] = Object.entries(value);
  const permissions: Record<string, "read" | "write"> = {};
  for (const [name, level] of entries) {
    if (level !== "read" && level !== "write") throw malformed("permissions");
    permissions[name] = level;
  }
  return permissions;
}

function decodeRepositories(text: string): TokenLimits["repositories"] {
  const value: unknown = JSON.parse(text);
  if (value === "all") return "all";
  if (!Array.isArray(value)) throw malformed("repositories");
  const items: unknown[] = value;
  const ids: number[] = [];
  for (const id of items) {
    if (typeof id !== "number" || !Number.isSafeInteger(id))
      throw malformed("repositories");
    ids.push(id);
  }
  return ids;
}

function decodeStrings(column: string, text: string | null): string[] | null {
  if (text === null) return null;
  const value: unknown = JSON.parse(text);
  if (!Array.isArray(value)) throw malformed(column);
  const items: unknown[] = value;
  const strings: string[] = [];
  for (const item of items) {
    if (typeof item !== "string") throw malformed(column);
    strings.push(item);
  }
  return strings;
}

function decodeMadeWith(text: string | null): MadeWith | null {
  switch (text) {
    case null:
    case "signed-in":
    case "token":
    case "session":
    case "browser":
    case "connector":
      return text;
    default:
      throw malformed("madeWith");
  }
}

/** A row as a token; a row that doesn't decode throws rather than pass for one. */
function fromTokenRow(row: TokenRow): TokenVal {
  return {
    ...row,
    full: row.full !== 0,
    ownHands: row.ownHands !== 0,
    permissions: decodePermissions(row.permissions),
    repositories: decodeRepositories(row.repositories),
    refs: decodeStrings("refs", row.refs),
    paths: decodeStrings("paths", row.paths),
    madeWith: decodeMadeWith(row.madeWith),
  };
}

/** SHA-256 of the token's whole text, tail included, hex: how a token is found. */
async function hashToken(token: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(token),
  );
  return Array.from(new Uint8Array(digest), (b) =>
    b.toString(16).padStart(2, "0"),
  ).join("");
}

/** A new token's text for account `accountId`; a personal one that isn't `full` starts as a fine-grained one. */
function mintToken(kind: TokenKind, accountId: number, full = true): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  const secret = btoa(String.fromCharCode(...bytes))
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");
  if (secret.length !== SECRET_LENGTH) throw new Error("token: secret length");
  const prefix = kind === "p" && !full ? FINE_PREFIX : PREFIX_OF_KIND[kind];
  return prefix + secret + "." + TOKEN_VERSION + "." + accountId;
}

/** What `token` names, or undefined when it isn't one of this format's. */
function parseToken(token: string): ParsedToken | undefined {
  const match = TOKEN_FORMAT.exec(token);
  if (match === null) return undefined;
  // With no letter it's a fine-grained personal token's.
  const kind = KIND_OF_LETTER[match[1] ?? "p"];
  const version = Number(match[3]);
  const accountId = Number(match[4]);
  if (kind === undefined || !Number.isSafeInteger(accountId)) return undefined;
  return { kind, version, accountId };
}

/**
 * The refusal of a credential: the same body whatever was wrong with it, but for an ended agent's
 * own token (endedAgent).
 */
const BAD_CREDENTIALS = {
  type: "bad_credentials",
  message: "Bad credentials",
} as const;

/** The types of endedAgent's refusals. */
const AGENT_REVOKED = "agent-revoked";
const AGENT_RETIRED = "agent-retired";

/**
 * The 401 for a token an ended agent really held, found by its hash: that the agent was revoked or
 * retired, and when, so it can tell that from a broken token. Never who did it or why, nor that it
 * followed an agent above it: whoever holds a leaked token reads this too.
 */
function endedAgent(entity: {
  readonly revokedAt: number | null;
  readonly retiredAt: number | null;
}): HttpError {
  const { revokedAt, retiredAt } = entity;
  const at = new Date(retiredAt ?? revokedAt ?? 0)
    .toISOString()
    .replace(/\.\d+Z$/, "Z");
  return new HttpError({
    status: 401,
    type: retiredAt === null ? AGENT_REVOKED : AGENT_RETIRED,
    message:
      "This agent was " +
      (retiredAt === null ? "revoked" : "retired") +
      " at " +
      at,
  });
}

/** What endedAgent's refusal says, for a front to answer in place of its "bad credentials"; undefined for any other error. */
function endedAgentMessage(error: unknown): string | undefined {
  return error instanceof HttpError &&
    error.status === 401 &&
    (error.type === AGENT_REVOKED || error.type === AGENT_RETIRED)
    ? error.message
    : undefined;
}

/**
 * What a bearer for POST /verify names, or null when its shape alone refuses it: not this format
 * (a job token, a runner credential, anything else), a version this release doesn't mint, or a kind
 * verify doesn't take.
 * Refused with BAD_CREDENTIALS before any lookup, so a refusal looks the same however it came.
 * The client calls it before choosing the object; the object calls it again, and then checks that
 * the id is its own.
 */
function verifiable(token: string): ParsedToken | null {
  const parsed = parseToken(token);
  if (
    parsed === undefined ||
    parsed.version !== TOKEN_VERSION ||
    !VERIFIED_KINDS.has(parsed.kind)
  )
    return null;
  return parsed;
}

/** Is `token` live at `now`: not revoked and not expired? */
function isTokenLive(token: TokenVal, now: number): boolean {
  return (
    token.revokedAt === null &&
    (token.expiresAt === null || now < token.expiresAt)
  );
}

/** Most a token may live: a year. People's default: 90 days. */
const MAX_TOKEN_MS = 366 * 24 * 3600 * 1000;
const DEFAULT_TOKEN_MS = 90 * 24 * 3600 * 1000;
/**
 * A web session a person opened by signing in ends after this long unused: each use slides its end
 * forward (SLIDE_MS), so someone who keeps using githost stays signed in, as on GitHub. Sign-out and
 * every revocation still delete the row at once. A session a token opened ends with that token, and
 * never later than this after it opened; one a token's link opened, within 12 hours (openSession).
 */
const SESSION_MS = 30 * 24 * 3600 * 1000;
/**
 * However it's used, a sliding session ends this long after its sign-in: a stolen cookie in daily
 * use still dies, and a person signs in afresh once a quarter.
 */
const SESSION_MAX_MS = 90 * 24 * 3600 * 1000;
/** A sliding session's end is written forward at most this often (once a day of use). */
const SLIDE_MS = 24 * 3600 * 1000;
/**
 * A sliding session's cookie lasts as long as the session can: its hard end. The row is what ends the
 * session sooner; a cookie that outlives it is refused and dropped on its next use.
 */
const SESSION_COOKIE_S = SESSION_MAX_MS / 1000;
/**
 * A token's lastUsedAt is written at most this often (docs/contributing/access.md): a credential's use writes
 * nothing, and its last use to the hour is what anyone reads (a token's page, a warning that an
 * agent's tokens are ending).
 */
const TOUCH_MS = 3_600_000;

/**
 * A token as its account and those over it see it: never its hash, opener, app id, origin or the token
 * that made it (the audit log's entry for its making names that, as the credential it was made with).
 */
type TokenView = Omit<
  TokenVal,
  "hash" | "openedBy" | "appId" | "originBy" | "originAt" | "madeWithId"
>;

/**
 * POST /verify's body; the raw credential is the request's bearer. `aud` names the Workers the seal
 * is for, the ones the front will call (git's is `["repo"]`): 1 to 7, each once, or 422. A seal is never bound
 * to an object; a fine-grained token's reach is its limits in the seal, which each Domain checks
 * against its own id. `meter` is what the request costs; null charges nothing.
 */
interface CredentialVerifyBody {
  readonly aud: readonly Routes.Issuer[];
  readonly rid: string;
  readonly meter: Rate.Meter | null;
  /**
   * True from web's page identity alone (the session cookie of a page or a form): the only verify an
   * agent's browser session (`ghw_`) passes. Absent everywhere else: git, the API, MCP and a
   * download's Authorization never take it.
   */
  readonly page?: true | undefined;
}

/**
 * POST /service/credentials/verify, a front's one call for who is asking (git has no Account
 * binding; the others use it too). The caller's service claim (purpose `verify`) is the bearer, and
 * the raw credential rides in the body: a token, a session cookie's token, or an OAuth bearer. auth
 * reads the account from the credential's tail and verifies it there (1 subrequest).
 */
interface CredentialServiceVerifyBody extends CredentialVerifyBody {
  readonly credential: string;
}

/**
 * POST /verify/front at the Account: auth's service scope verifying for a front. Its own service
 * claim is the bearer, so no other Worker can call it, and `via` is the front's iss, read from the
 * front's opened claim. A connector token verifies only via mcp: who may verify it is what limits
 * it to mcp, so its seal carries the aud mcp asks for, as any other does.
 */
interface CredentialFrontVerifyBody extends CredentialServiceVerifyBody {
  readonly via: Routes.Issuer;
}

/** Who a credential is: identity only, never authority (no site-admin; that's asked per call). */
interface CredentialPrincipal {
  readonly accountId: number;
  readonly login: string;
  readonly type: Account.Type;
  /** An owned agent's owner; null for people and organizations. */
  readonly ownerId: number | null;
}

/**
 * What a web session's row says of it, read from what verify already holds, at no subrequest. It
 * isn't in the seal, and no front acts on it.
 */
interface CredentialViewer {
  /** Display-only: whether a link shows. Every administrator's route asks the caller's Account. */
  readonly siteAdmin: boolean;
  /** The token that opened it; null where they signed in. A way to sign in added here keeps it. */
  readonly openedBy: string | null;
  /**
   * The time zone kept for the person (Account.zone), "" for none yet: a page they open says the browser's when it's
   * another. Null where a page says nothing: an agent's, and one in a browser that a token opened, which is as often
   * a program's, on a machine they aren't at. A stand-in's page says it, since a token is its only way in.
   */
  readonly zone: string | null;
}

/**
 * POST /verify's answer. `seal` is null when the rate limit refused (`rate.refused` says which).
 * `limits` is a fine-grained personal token's narrowing, `scopes` a connector token's; both null
 * otherwise. The seal carries the same to the Workers it's for.
 */
interface CredentialVerified {
  readonly seal: string | null;
  readonly principal: CredentialPrincipal;
  readonly kind: VerifiedTokenKind;
  readonly limits: TokenLimits | null;
  readonly scopes: readonly string[] | null;
  /** When the credential stops working; null: never (a token with no expiry). */
  readonly expiresAt: number | null;
  readonly rate: Rate.State | null;
  /** What a web session's row says of it; null for every other kind. */
  readonly viewer: CredentialViewer | null;
}

/**
 * The browser a web session signs in, as its sign-in saw it: its user-agent, and the city and country's
 * code it came from, as Cloudflare says ("Portland, US"). Kept to show its person, never its address.
 * Either is null where it isn't known.
 */
interface CredentialSignInFrom {
  readonly agent: string | null;
  readonly near: string | null;
}

/** How a person signed in with a provider: the identity by its digest, and whether by an administrator's link. */
interface CredentialSignInMethod {
  readonly provider: Service.Provider;
  readonly identity: string;
  readonly link: boolean;
  /** What the way to sign in was added from, by id, where that's in this account (signin-d1.ts made_with); empty for nothing. */
  readonly line: readonly string[];
  /** The same where that's in another account, an administrator's whose link added it: kept with what's made here, and judged there. */
  readonly elsewhere: readonly string[];
}

/** Whether a way to sign in may be used: it, and what the person's others were added from. */
interface CredentialMethodAsked {
  readonly method: CredentialSignInMethod;
  /** Something it was added from leaked at another account: an administrator's, whose link they followed. */
  readonly leaked: boolean;
  /** Each other way in they could use: empty where nothing was used to add it. One added from another account's isn't here. */
  readonly others: readonly (readonly string[])[];
}

/** POST /sessions/oidc's body: the browser, and the way in that let it. */
interface CredentialOidcBody extends CredentialMethodAsked {
  readonly from: CredentialSignInFrom;
}

/** What a web session keeps of its sign-in; `method` null where a token opened it, or it isn't known. */
interface CredentialSignedInAs {
  readonly from: CredentialSignInFrom;
  readonly method: CredentialSignInMethod | null;
}

/** A browser signed in as a person, as they see it: by its row's id, never its hash. */
interface CredentialWebSession {
  readonly id: string;
  /** The browser that asked. */
  readonly current: boolean;
  readonly agent: string | null;
  readonly near: string | null;
  readonly signedInAt: number;
  /** To the hour (TOUCH_MS). */
  readonly lastUsedAt: number;
  readonly expiresAt: number;
  /** The provider they signed in with; null where a token opened it, or it isn't known. */
  readonly provider: Service.Provider | null;
  /** They followed an administrator's sign-in link. */
  readonly link: boolean;
  /** The token that opened it; null where they signed in. */
  readonly openedBy: { readonly id: string; readonly name: string } | null;
}

/** A token with browsers open: how many, and when one was last used. */
interface CredentialOpener {
  readonly id: string;
  readonly name: string;
  /** Its browsers signed in now; at least this many where `more`. */
  readonly browsers: number;
  readonly more: boolean;
  /** To the hour (TOUCH_MS); of those counted, the newest. */
  readonly lastUsedAt: number;
  /** The browser that asked is one of them. */
  readonly current: boolean;
}

/** The tokens with browsers open, a page, by id; `next`, the token the next page starts after. */
interface CredentialOpeners {
  readonly by: null;
  readonly tokens: readonly CredentialOpener[];
  readonly next: string | null;
}

/** One token's browsers, a page, newest first; `next`, what the next page starts after. */
interface CredentialOpenedBy {
  readonly by: { readonly id: string; readonly name: string };
  readonly browsers: readonly CredentialWebSession[];
  readonly next: string | null;
}

/**
 * GET /web-sessions: the browsers signed in as this person. `signedIn`, those they signed in to, the
 * newest 100; `opened`, those their tokens opened: the tokens, or with `?by=` one token's browsers.
 */
interface CredentialWebSessionList {
  readonly signedIn: readonly CredentialWebSession[];
  readonly opened: CredentialOpeners | CredentialOpenedBy;
}

/** POST /sessions and POST /sessions/oidc: a new web session. Its text is shown once. */
interface CredentialSessionOpened {
  readonly session: string;
  readonly expiresAt: number;
  /** A person's own sign-in: its end slides forward with use, so its cookie is kept long. */
  readonly slides: boolean;
  readonly account: Account.PublicView;
}

/**
 * When a new token stops working: auth's default (DEFAULT_TOKEN_MS, 90 days, for a person's; never
 * for an agent's, or with the token that gives it), a time within a
 * year (MAX_TOKEN_MS), or never, which an agent's token may be (an agent supervisor runs for months
 * on one token) and a person's fine-grained one (as GitHub's), but never a person's full token.
 * `in` is a length from now, as a form offers: where what gives the token ends sooner, it ends then.
 * `at` names a time, so one past that is refused, never moved.
 */
type TokenExpiry =
  | { readonly kind: "default" }
  | { readonly kind: "in"; readonly ms: number }
  | { readonly kind: "at"; readonly at: number }
  | { readonly kind: "never" };

/** POST /tokens: a new token. */
interface CredentialTokenCreateBody {
  readonly name: string;
  readonly full: boolean;
  readonly permissions: Readonly<Record<string, "read" | "write">>;
  readonly repositories: "all" | readonly number[];
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  /**
   * The organization whose agents it manages ("agents: write"); null: none. A person's
   * fine-grained token only (422 otherwise); whether they own the organization is checked live at
   * each use, not here.
   */
  readonly agentsOrg: number | null;
  readonly expires: TokenExpiry;
}

/**
 * PATCH /tokens/:tokenId (githost#548): what changes, each field absent where it stays. Permissions
 * and repositories, a person's token's only (an agent's reach is its role in each repository,
 * access-4), each replace the old where given. Refs and paths aren't changed: they're going
 * (rulesets and CODEOWNERS hold them). `expiresAt` only brings the end earlier, since a later one
 * comes by rotating (a new value), which keeps an end a leaked copy's bound.
 */
interface CredentialTokenChangeBody {
  readonly name?: string | undefined;
  readonly permissions?: Readonly<Record<string, "read" | "write">> | undefined;
  readonly repositories?: "all" | readonly number[] | undefined;
  readonly expiresAt?: number | undefined;
}

/** A token's name, limits and end as a change leaves them: what the row is set to. */
interface CredentialChanged extends TokenLimits {
  readonly name: string;
  readonly expiresAt: number | null;
}

/** POST /tokens/:tokenId/rotate's body: a new end, or none to keep its lifetime as it was. */
interface CredentialRotateBody {
  readonly expires: TokenExpiry | null;
}

/** POST /tokens/full: a person's full-access token; `never` is refused (422). */
interface CredentialFullTokenBody {
  readonly name: string;
  readonly expires: TokenExpiry;
}

/**
 * POST /tokens' body from auth itself, for a new agent's creator: with what they presented, and where
 * an agent's own token came from.
 */
interface CredentialIssueBody extends CredentialTokenCreateBody {
  readonly madeWith: MadeWith | null;
  /** The token the creator presented, by id, when it's a token (TokenVal's madeWithId). */
  readonly madeWithId: string | null;
  readonly origin: TokenOrigin | null;
}

/** An agent a token, or a connected app, made or issued a token for, and when it first did. A type, so it is a row. */
type CredentialTokenAgent = {
  readonly agentId: number;
  readonly at: number;
};

/** GET /tokens/:tokenId/agents: a page by agent id; `next` is the `after` of the next, null: last. */
interface CredentialTokenAgents {
  readonly agents: readonly CredentialTokenAgent[];
  readonly next: number | null;
}

/**
 * GET /apps/:appId: a person's named token as GitHub's app (githost#112): its app id and its name,
 * which the record's acts already carry.
 */
interface CredentialApp {
  readonly appId: number;
  readonly name: string;
}

/**
 * GET /line and POST /session/line: the token, what made it, and so on up to one made signed in, for what's kept
 * outside this account to name what made it for good.
 */
interface CredentialTokenLine {
  readonly tokens: readonly string[];
  /** The browsers it was made in, and what else is above it that only a leak follows (lineage-ops.ts). */
  readonly from: readonly string[];
}

/** POST /leaked/asked: which of `ids` leaked at this account. */
interface CredentialLeakedAsked {
  readonly ids: readonly string[];
}

/** POST /line/link: what an administrator is making a sign-in link on, as GET /line's query, and whose it is. */
interface CredentialLinkFor {
  readonly tokenId: string | null;
  readonly webSession: string | null;
  readonly accountId: number;
}

/** POST /leaked/link: what leaked, by its id at the account whose sign-in link let somebody in to this one. */
interface CredentialLinkLeaked {
  readonly id: string;
}

/** POST /tokens/link-stands, at the administrator who made a sign-in link: when, and the line of the token it was made with. */
interface CredentialLinkMadeBody {
  readonly madeAt: number;
  /** Empty where they were signed in themselves. */
  readonly tokens: readonly string[];
  readonly from: readonly string[];
}

/** Its answer: whether the link still works. */
interface CredentialLinkStands {
  readonly stands: boolean;
}

/** POST /tokens/:tokenId/agents: the agent the token made or issued a token for. */
/** The warnings before an agent's tokens run out: a week before, and the day before. */
type CredentialEndingWarning = "week" | "day";

/** An agent whose last token ends, or ended, at `endsAt`, as it said of itself. */
interface CredentialEndingAgent {
  readonly agentId: number;
  readonly login: string;
  readonly endsAt: number;
  readonly madeAt: number;
  /** When its tokens were last used, as of the warning; null: never. */
  readonly usedAt: number | null;
}

/** POST /tokens/ending, at the person an agent answers to: the last of its tokens ends at `endsAt`. */
interface CredentialEndingBody extends CredentialEndingAgent {
  /** The agents above it, up to the person, who isn't in it. */
  readonly chain: readonly number[];
  /** Whoever else's tokens its own came from (ending-sql's selectGivers), at most MAX_GIVERS + 1. */
  readonly givers: readonly number[];
  readonly warning: CredentialEndingWarning;
}

/** Whether a token that made an agent, or gave one a token, still stands: revoked since, or gone. */
type CredentialMadeWithEnded = "revoked" | "gone";

/** An agent in the list: being carried on until `until`, or refused, and what its Account said. */
interface CredentialEndingListed extends CredentialEndingAgent {
  readonly until: number | null;
  readonly refused: string | null;
  /**
   * A token of this person's that made it, or one above it, or gave one a token, was revoked since, or
   * is gone: it may be what a stolen token left. Null: none was.
   */
  readonly madeWith: CredentialMadeWithEnded | null;
  /** The same of another owner's token; `unknown` when their Account didn't say. */
  readonly givenWith: CredentialMadeWithEnded | "unknown" | null;
}

/** POST /tokens/made-with, at an owner: each an agent's id and those above it. */
interface CredentialMadeWithBody {
  readonly agents: readonly (readonly number[])[];
}

/** Its answer, in the same order: whether a token of this account's that made one of them ended. */
interface CredentialMadeWithAnswer {
  readonly madeWith: readonly (CredentialMadeWithEnded | null)[];
}

/** GET /tokens/ending: the agents whose tokens end within a week or have, soonest first. */
interface CredentialEndingList {
  readonly agents: readonly CredentialEndingListed[];
  /** More than the list holds. */
  readonly more: boolean;
}

/** Most agents one PUT /tokens/ending carries on, and the list names. */
const MAX_ENDING = 200;

/** Other owners one GET /tokens/ending asks of their tokens. An agent given one by any past these is `unknown`. */
const MAX_GIVERS = 10;

/** Ids one agent's list holds in POST /tokens/made-with: itself and those above it (lib's MAX_CLAIMS_CHAIN). */
const MAX_MADE_WITH_IDS = 9;

/** PUT /tokens/ending: the person carries these agents of their list on until `expiresAt`. */
interface CredentialCarryBody {
  readonly agents: readonly number[];
  readonly expiresAt: number;
}

/** PUT /tokens/end, at an agent, by its owner signed in: its tokens go on until `expiresAt`. */
interface CredentialEndBody {
  readonly expiresAt: number;
}

interface CredentialTokenAgentBody {
  readonly agentId: number;
}

/** POST /tokens/:tokenId/agents's answer: when the token ends, as it stands now; null: never. */
interface CredentialTokenAgentAdded {
  readonly endsAt: number | null;
}

/**
 * POST /tokens/:tokenId/runners's body (githost#549): the computer collecting its credential on a yes
 * said with this token, by its owner, its id and its name.
 */
interface CredentialTokenRunnerBody {
  readonly ownerId: number;
  readonly runnerId: string;
  readonly name: string;
}

/** POST /tokens/:tokenId/runners's answer: when the token ends, which the computer ends by. */
interface CredentialTokenRunnerHeld {
  readonly endsAt: number;
}

/** A TokenRunner row: a computer a token of this person's added. */
type CredentialTokenRunner = {
  readonly tokenId: string;
  readonly ownerId: number;
  readonly runnerId: string;
};

/** POST /tokens' answer: the token's text, shown once, and the token. */
interface CredentialTokenCreated {
  readonly token: string;
  readonly view: TokenView;
}

/** POST /tokens/:tokenId/rotate's answer: the new token, shown once, and what ended. */
/** DELETE /credentials' answer: how many tokens and sessions ended. */
interface CredentialEnded {
  readonly ended: number;
}

interface CredentialTokenRotated {
  readonly token: string;
  readonly view: TokenView;
  /** The old token's id, and how many sessions it had opened that ended with it. */
  readonly ended: { readonly tokenId: string; readonly sessions: number };
}

/** GET /tokens: the live tokens, newest first; `more` when there are past the page. */
interface CredentialTokenList {
  readonly tokens: readonly TokenView[];
  readonly more: boolean;
}

/**
 * An agent's session token as kept (credential/0002): its hash, the session it stands for, and its
 * hour. A type, so it is a row.
 */
type CredentialSessionTokenVal = {
  readonly accountId: number;
  readonly hash: string;
  readonly session: string;
  readonly createdAt: number;
  readonly expiresAt: number;
};

/**
 * An agent's browser session or sign-in code as kept (credential/0009): its hash and the session it
 * stands for. A code's `next` is the page its sign-in goes on to; a browser session's is null.
 */
type CredentialBrowserVal = {
  readonly accountId: number;
  readonly hash: string;
  /**
   * The agent's session it signs in for; a person's code: the full personal token that made it; an
   * agent's own link: its token, as `token`.
   */
  readonly session: string;
  readonly next: string | null;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** The agent's own token that made it, for a browser no session made; else null. */
  readonly token: string | null;
  /** With `token`: the agent's version when the code was made, which its browser keeps. */
  readonly grantVersion: number | null;
};

/** POST /browser/code's body: the caller's own session, and where its browser goes once signed in. */
interface CredentialBrowserCodeBody {
  /** The agent's own session; undefined for a person's link, made with their full personal token. */
  readonly session: string | undefined;
  readonly next: string;
}

/** A browser sign-in code minted (once, to the session that asked) and when it stops. */
interface CredentialBrowserCode {
  readonly code: string;
  readonly expiresAt: number;
}

/** POST /browser/sessions's body: the one-time code, at its account. */
interface CredentialBrowserSignInBody {
  readonly code: string;
  readonly from: CredentialSignInFrom;
}

/** A browser signed in: the cookie's token, when it ends, and the page to go on to. */
interface CredentialBrowserOpened {
  readonly token: string;
  readonly expiresAt: number;
  readonly next: string;
}

/** A session token minted: its text, shown once to the runner, and when it stops. */
interface CredentialSessionTokenMinted {
  readonly token: string;
  readonly expiresAt: number;
}

/** POST /credential/leaked's body: what to end, and where it was found, in words for its holder. */
interface CredentialLeakedBody {
  readonly hashes: readonly string[];
  /** Where they were found, after "was": "in a push by scout to acme/atlas". */
  readonly where: string;
  /** Whether what held them may still be there to read, for a computer's key, which isn't ended. */
  readonly kept: boolean;
}

/** What ended: the ids of tokens and sessions, how many hashes named nothing live there, and the computers whose key was found (told, not ended). */
interface CredentialLeakedResult {
  readonly revoked: readonly string[];
  readonly unknown: number;
  readonly computers: readonly string[];
}

/** POST /tokens/owner-demoted's answer while there may be more tokens to end: ask again. */
interface CredentialMadeByMore {
  readonly more: true;
}

export type {
  CredentialMadeByMore as MadeByMore,
  CredentialBrowserVal as BrowserVal,
  CredentialBrowserCodeBody as BrowserCodeBody,
  CredentialBrowserCode as BrowserCode,
  CredentialBrowserSignInBody as BrowserSignInBody,
  CredentialBrowserOpened as BrowserOpened,
  CredentialLeakedBody as LeakedBody,
  CredentialLeakedResult as LeakedResult,
  CredentialSessionTokenVal as SessionTokenVal,
  CredentialSessionTokenMinted as SessionTokenMinted,
  TokenView as View,
  CredentialVerifyBody as VerifyBody,
  CredentialFrontVerifyBody as FrontVerifyBody,
  CredentialServiceVerifyBody as ServiceVerifyBody,
  CredentialPrincipal as Principal,
  CredentialViewer as Viewer,
  CredentialVerified as Verified,
  CredentialSessionOpened as SessionOpened,
  CredentialSignInFrom as SignInFrom,
  CredentialSignInMethod as SignInMethod,
  CredentialMethodAsked as MethodAsked,
  CredentialLeakedAsked as LeakedAsked,
  CredentialLinkFor as LinkFor,
  CredentialLinkLeaked as LinkLeaked,
  CredentialOidcBody as OidcBody,
  CredentialSignedInAs as SignedInAs,
  CredentialWebSession as WebSession,
  CredentialWebSessionList as WebSessionList,
  CredentialOpener as Opener,
  CredentialFullTokenBody as FullTokenBody,
  CredentialTokenCreateBody as TokenCreateBody,
  CredentialTokenChangeBody as TokenChangeBody,
  CredentialChanged as Changed,
  CredentialRotateBody as RotateBody,
  CredentialIssueBody as IssueBody,
  TokenOrigin as Origin,
  MadeWith,
  CredentialTokenAgent as TokenAgent,
  CredentialTokenRunner as TokenRunner,
  CredentialTokenRunnerBody as TokenRunnerBody,
  CredentialTokenRunnerHeld as TokenRunnerHeld,
  CredentialTokenAgents as TokenAgents,
  CredentialLinkMadeBody as LinkMadeBody,
  CredentialLinkStands as LinkStands,
  CredentialTokenLine as TokenLine,
  CredentialApp as App,
  CredentialTokenAgentAdded as TokenAgentAdded,
  CredentialTokenAgentBody as TokenAgentBody,
  CredentialMadeWithEnded as MadeWithEnded,
  CredentialMadeWithBody as MadeWithBody,
  CredentialMadeWithAnswer as MadeWithAnswer,
  CredentialCarryBody as CarryBody,
  CredentialEndBody as EndBody,
  CredentialEndingAgent as EndingAgent,
  CredentialEndingBody as EndingBody,
  CredentialEndingList as EndingList,
  CredentialEndingListed as EndingListed,
  CredentialEndingWarning as EndingWarning,
  TokenExpiry as Expiry,
  CredentialTokenCreated as TokenCreated,
  CredentialTokenRotated as TokenRotated,
  CredentialEnded as Ended,
  CredentialTokenList as TokenList,
};
export type {
  TokenKind as Kind,
  StoredTokenKind as StoredKind,
  VerifiedTokenKind as VerifiedKind,
  ParsedToken as Parsed,
  TokenRef as Ref,
  OpenedWith,
  CredentialStanding as Standing,
  TokenLimits as Limits,
  TokenDef as Def,
  TokenVal as Val,
  TokenRow as Row,
};
export {
  SESSION_HEADER,
  fromTokenRow as fromRow,
  hashToken as hash,
  verifiable,
  BAD_CREDENTIALS,
  endedAgent,
  endedAgentMessage,
  mintToken as mint,
  parseToken as parse,
  isTokenLive as isLive,
  TOKEN_VERSION as VERSION,
  MAX_ENDING,
  MAX_GIVERS,
  MAX_MADE_WITH_IDS,
  MAX_TOKEN_MS,
  DEFAULT_TOKEN_MS,
  SESSION_MS,
  SLIDE_MS,
  SESSION_MAX_MS,
  SESSION_COOKIE_S,
  TOUCH_MS,
};

// An agent's grant, read: from the Account stream's account/grant, and back from this Tenant's own
// row. Held to the caps a token's limits are (lib's claims), so a grant can't be wider in what it
// lists than a token could be. Anything off its shape is undefined: the stream event is refused,
// and a stored row that doesn't parse reads as no grant row (fail closed); a permission a stored row names
// that this release doesn't know is only dropped (scopesOf).
import { utf8Length } from "@githost/lib/bytes";
import {
  GRANT_PERMISSIONS,
  MAX_GRANT_PATHS,
  MAX_GRANT_REFS,
  MAX_GRANT_REPOS,
  MAX_NORMALIZED_PATTERN,
  MAX_PATH,
} from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import { isInt, isObject, isStr } from "../tenant-parse.ts";
import type * as Tenant from "../tenant.ts";
import type * as Reach from "./reach.ts";

const PERMISSIONS: readonly string[] = GRANT_PERMISSIONS;

/**
 * A grant's permissions. Off auth's stream, a name this release doesn't know refuses the event, so a bad
 * shape is loud. In a stored row it's dropped: a grant is a ceiling, so losing one only narrows, and a copy
 * kept from before a permission was taken out (githost#530's `agents`), or written by a newer release
 * during a deploy, isn't read as no grant at all.
 */
function scopesOf(
  v: unknown,
  stored: boolean,
): Readonly<Record<string, "read" | "write">> | undefined {
  if (!isObject(v)) return undefined;
  const out: Record<string, "read" | "write"> = {};
  for (const [name, level] of Object.entries(v)) {
    if (level !== "read" && level !== "write") return undefined;
    if (PERMISSIONS.includes(name)) out[name] = level;
    else if (!stored) return undefined;
  }
  return out;
}

function reposOf(
  v: unknown,
  most: number,
): readonly number[] | "all" | undefined {
  if (v === "all") return "all";
  return Array.isArray(v) &&
    v.length <= most &&
    v.every((id) => isInt(id) && id > 0)
    ? v
    : undefined;
}

/** A list of strings of at most `count` entries, each 1 to `bytes` UTF-8 bytes; null passes. */
function listOf(
  v: unknown,
  count: number,
  bytes: number,
): readonly string[] | null | undefined {
  if (v === null) return null;
  return Array.isArray(v) &&
    v.length <= count &&
    v.every((s) => isStr(s) && s !== "" && utf8Length(s) <= bytes)
    ? v
    : undefined;
}

/**
 * A grant from JSON: the grant, null for an unrestricted agent, or undefined when `v` is neither.
 * `stored`: this home's own row, whose list holds the repositories the agent made besides what
 * auth sent, so it isn't held to MAX_GRANT_REPOS.
 */
function grantOf(
  v: unknown,
  stored = false,
): Reach.AgentGrant | null | undefined {
  if (v === null) return null;
  if (!isObject(v)) return undefined;
  const scopes = scopesOf(v.scopes, stored);
  const repos = reposOf(
    v.repos,
    stored ? Number.MAX_SAFE_INTEGER : MAX_GRANT_REPOS,
  );
  const refs = listOf(v.refs, MAX_GRANT_REFS, MAX_NORMALIZED_PATTERN);
  const paths = listOf(v.paths, MAX_GRANT_PATHS, MAX_PATH);
  const expiresAt =
    v.expiresAt === null || isInt(v.expiresAt) ? v.expiresAt : undefined;
  const makesRepos =
    typeof v.makesRepos === "boolean" ? v.makesRepos : undefined;
  if (
    scopes === undefined ||
    repos === undefined ||
    refs === undefined ||
    paths === undefined ||
    expiresAt === undefined ||
    makesRepos === undefined
  )
    return undefined;
  return { scopes, repos, refs, paths, expiresAt, makesRepos };
}

/** Most characters of a stop's why (auth's Stop.MAX_WHY). */
const MAX_STOP_WHY = 500;

/** An agent's stop from JSON: null for none, undefined when `v` is neither. */
function stopOf(v: unknown): Reach.AgentStop | null | undefined {
  if (v === null) return null;
  if (!(isObject(v) && isInt(v.at) && isStr(v.by) && v.by !== ""))
    return undefined;
  // A why past MAX_STOP_WHY is cut, never the grant's refusal: it's words for the page alone.
  return {
    at: v.at,
    by: v.by,
    ...(isStr(v.why) ? { why: v.why.slice(0, MAX_STOP_WHY) } : {}),
    ...(isStr(v.top) && v.top !== "" ? { top: v.top } : {}),
  };
}

/** What auth tells the home of an agent revoked or retired: a grant of nothing. */
const isNoGrant = (grant: Reach.ServedGrant): boolean =>
  Array.isArray(grant.repos) &&
  grant.repos.length === 0 &&
  Object.keys(grant.scopes).length === 0;

/**
 * A stored grant as its home answers it (Reach.ServedGrant): an organization's own agent works where it holds a
 * role, whatever its list says. One that names nothing stays so: it's what a revoked or retired agent has
 * (isCutOff), and its roles wait for a restore. One heard before its turn (`early`) keeps its list, a cap
 * until its rows follow it (ReachOps.narrowTo).
 */
function served(
  kind: Tenant.Kind,
  grant: Reach.AgentGrant | null,
  early: boolean,
): Reach.ServedGrant | null {
  if (grant === null || kind !== "Organization") return grant;
  if (grant.repos !== "all" && (early || grant.repos.length === 0))
    return grant;
  return { ...grant, repos: "roles" };
}

/** The patterns both lists allow for sure: those named in both, or none where one excludes. */
function patternsInBoth(
  a: readonly string[] | null,
  b: readonly string[] | null,
): readonly string[] | null {
  if (a === null) return b;
  if (b === null) return a;
  const same = a.length === b.length && a.every((p, i) => p === b[i]);
  if (same) return a;
  // Dropping an exclusion would allow more.
  if ([...a, ...b].some((p) => p.startsWith("!"))) return [];
  return a.filter((p) => b.includes(p));
}

/**
 * What both grants allow, and never more than either, null being no limit (an organization's agent's
 * isn't: ReachOps.narrowTo); "unreadable", which allows nothing, where they
 * share no repository. Where `b`, the newer, itself allows nothing, it stays that (isNoGrant: the agent
 * ended); two that only don't meet aren't read as its end. Pattern lists that overlap without naming the same
 * pattern come out narrower than they are.
 */
function narrowerOf(
  a: Reach.AgentGrant | null,
  b: Reach.AgentGrant | null,
): Reach.AgentGrant | null | "unreadable" {
  if (a === null) return b;
  if (b !== null && isNoGrant(b)) return b;
  if (b === null) return isNoGrant(a) ? "unreadable" : a;
  const scopes: Record<string, "read" | "write"> = {};
  for (const [name, level] of Object.entries(a.scopes)) {
    const other = b.scopes[name];
    if (other !== undefined) scopes[name] = other === "read" ? "read" : level;
  }
  const { repos } = b;
  const shared =
    a.repos === "all"
      ? repos
      : repos === "all"
        ? a.repos
        : a.repos.filter((id) => repos.includes(id));
  if (shared !== "all" && shared.length === 0) return "unreadable";
  return {
    scopes,
    repos: shared,
    refs: patternsInBoth(a.refs, b.refs),
    paths: patternsInBoth(a.paths, b.paths),
    expiresAt:
      a.expiresAt === null
        ? b.expiresAt
        : b.expiresAt === null
          ? a.expiresAt
          : Math.min(a.expiresAt, b.expiresAt),
    makesRepos: a.makesRepos && b.makesRepos,
  };
}

/** The last grant in turn (ReachSql.selectInTurn), read as a stored one is; null for no grant. */
const lastInTurn = (text: string): Reach.AgentGrant | null | undefined =>
  text === "null" ? null : storedGrant(text);

/**
 * What a home keeps of the last grant that allowed something, as its agent is told of `next`, one that
 * allows nothing (ended, or unreadable): what comes after takes away only what that one named and it doesn't
 * (AccessSetOps.regranted), so a restore keeps a role a person gave beyond the list. The first of a run of
 * them keeps it, with what the agent made until then, and one that allows something ends the run, in its
 * turn (`early`: it isn't yet).
 */
function beforeOf(
  old:
    | { readonly limits: string | null; readonly before: string | null }
    | undefined,
  inTurn: string | undefined,
  next: Reach.AgentGrant | null | "unreadable",
  early: boolean,
): string | null {
  const kept = old?.before ?? null;
  if (next !== "unreadable" && (next === null || !isNoGrant(next)))
    return early ? kept : null;
  // Its first, as a restore makes an agent: no grant has given it anything yet.
  if (old === undefined)
    return next === "unreadable" ? null : JSON.stringify(next);
  if (kept !== null) return kept;
  const was =
    inTurn === undefined ? storedGrant(old.limits) : lastInTurn(inTurn);
  return was === undefined || (was !== null && isNoGrant(was))
    ? null
    : JSON.stringify(was);
}

/** A stored row's `limits` column: its JSON, or NULL for unrestricted. */
function storedGrant(
  limits: string | null,
): Reach.AgentGrant | null | undefined {
  if (limits === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(limits);
  } catch {
    return undefined;
  }
  return v === null ? undefined : grantOf(v, true);
}

/**
 * May the agent do nothing but save its work: stopped, or with a grant that allows nothing, which is
 * what its home is told while it's revoked or retired. One that doesn't read allows nothing either.
 */
function isCutOff(held: {
  readonly grant: Reach.ServedGrant | null | undefined;
  readonly stopped: Reach.AgentStop | null;
}): boolean {
  const { grant, stopped } = held;
  return (
    stopped !== null ||
    grant === undefined ||
    (grant !== null && Array.isArray(grant.repos) && grant.repos.length === 0)
  );
}

/**
 * 403 `no-grant`: the agent's home holds no grant for it. auth delivers every agent's grant at its
 * construction, so a missing one is refused, never read as unrestricted (fail closed). Every Domain
 * that acts for an agent refuses with this one error.
 */
function noGrant(): never {
  throw new HttpError({
    status: 403,
    type: "no-grant",
    message:
      "This agent's grant hasn't reached its home yet, so it may do nothing: retry shortly, or ask its owner to save its grant again",
  });
}

export {
  beforeOf,
  grantOf,
  isCutOff,
  isNoGrant,
  lastInTurn,
  narrowerOf,
  noGrant,
  served,
  stopOf,
  storedGrant,
};

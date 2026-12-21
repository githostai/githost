// What REST and MCP bodies say of limits, in one shape. A fine-grained token's: {permissions, repositories,
// refs?, paths?, expires_at?}. What an agent is given as it's made: {repositories?, role?, budget_usd?}, and
// what it may start agents on, {models?, max_effort?}. Repositories are named; auth takes ids, so each is read as
// the caller reads it (repo's readable, one call): one it can't see is refused as one that isn't there. auth
// checks the rest. Shared by api and mcp, which each pass `readable`, repo's read on their own claim.
import type * as Agents from "@githost/auth/agents";
import { MAX_AMOUNT } from "@githost/auth/budget";
import { MAX_GRANT_REPOS } from "@githost/lib/claims";
import {
  type Given,
  type Role,
  ROLES,
  isRole,
} from "@githost/lib/agent-roles";
import { HttpError } from "@githost/lib/http-error";
import type * as Reads from "@githost/repo/reads";

/** Which of `names` the caller reads: repo's `POST /reads/readable` on the Worker's claim, 1 call. */
type Readable = (
  names: Reads.ReadableBody["names"],
) => Promise<Reads.ReadableAnswer>;

const fail = (status: number, message: string): HttpError =>
  new HttpError({ status, type: "invalid", message });

/** `repositories`: "all" when left out, else at most MAX_GRANT_REPOS `owner/name`s (422). */
function repositoriesOf(v: unknown): readonly string[] | "all" {
  if (v === undefined || v === "all") return "all";
  if (
    Array.isArray(v) &&
    v.length <= MAX_GRANT_REPOS &&
    v.every((x) => typeof x === "string" && /^[^/\s]+\/[^/\s]+$/.test(x))
  )
    return [...new Set(v.map(String))];
  throw fail(
    422,
    `repositories must be "all" or a list of at most ${String(MAX_GRANT_REPOS)} "owner/name"`,
  );
}

/** A list field auth checks itself (refs, paths): null when left out. */
function listOf(v: unknown, key: string): readonly string[] | null {
  if (v === undefined || v === null) return null;
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return v.map(String);
  throw fail(422, `${key} must be a list of strings`);
}

/** `permissions`: an object of read or write (auth checks the names). */
function permissionsOf(v: unknown): Record<string, "read" | "write"> {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    throw fail(
      422,
      'permissions must be an object, e.g. {"contents": "write"}',
    );
  const out: Record<string, "read" | "write"> = {};
  for (const k of Object.keys(v)) {
    const level: unknown = Reflect.get(v, k);
    if (level !== "read" && level !== "write")
      throw fail(422, `permission ${k} must be read or write`);
    out[k] = level;
  }
  return out;
}

/** `expires_at`: an ISO 8601 time (or ms) in the future; null: never; undefined: left out. */
function expiresOf(v: unknown, now: number): number | null | undefined {
  if (v === undefined || v === null) return v;
  const at =
    typeof v === "number"
      ? v
      : typeof v === "string"
        ? Date.parse(v)
        : Number.NaN;
  if (!Number.isFinite(at) || at <= now)
    throw fail(422, "expires_at must be an ISO 8601 time in the future");
  return at;
}

/**
 * A token changed in place (PATCH): only the fields given. `expires_at` only brings its end earlier,
 * so null ("never") is refused here: a later end comes by renewing it, which gives a new secret.
 */
interface ChangeBody {
  readonly name?: string | undefined;
  readonly permissions?: Record<string, "read" | "write"> | undefined;
  readonly repositories?: readonly string[] | "all" | undefined;
  readonly expiresAt?: number | undefined;
}

function parseChange(b: Record<string, unknown>, now: number): ChangeBody {
  const name = b["name"];
  if (name !== undefined && typeof name !== "string")
    throw fail(422, "name must be text");
  const expiresAt = expiresOf(b["expires_at"], now);
  if (expiresAt === null)
    throw fail(
      422,
      "expires_at: a token's end only comes earlier in place. Renew it for a later one",
    );
  return {
    ...(name === undefined ? {} : { name }),
    ...(b["permissions"] === undefined
      ? {}
      : { permissions: permissionsOf(b["permissions"]) }),
    ...(b["repositories"] === undefined
      ? {}
      : { repositories: repositoriesOf(b["repositories"]) }),
    ...(expiresAt === undefined ? {} : { expiresAt }),
  };
}

/** The repositories' ids, as the caller reads them: one it can't see is one that isn't there. */
async function idsOf(
  names: readonly string[],
  readable: Readable,
): Promise<number[]> {
  const found = await readable(
    names.map((n) => {
      const [owner = "", name = ""] = n.split("/");
      return { owner, name };
    }),
  );
  const byAsked = new Map(
    found.found.map((f) => [f.asked.toLowerCase(), f.repo.repoId]),
  );
  const missing = names.filter((n) => !byAsked.has(n.toLowerCase()));
  if (missing.length > 0)
    throw fail(422, `No repository named ${missing.join(", ")}`);
  return names.flatMap((n) => {
    const id = byAsked.get(n.toLowerCase());
    return id === undefined ? [] : [id];
  });
}

/** A body's limits before its repositories are ids: everything that's refused without a call. */
interface LimitsBody {
  readonly permissions: Record<string, "read" | "write">;
  readonly repositories: readonly string[] | "all";
  readonly refs: readonly string[] | null;
  readonly paths: readonly string[] | null;
  readonly expiresAt: number | null | undefined;
}

function parseLimits(b: Record<string, unknown>, now: number): LimitsBody {
  return {
    permissions: permissionsOf(b["permissions"]),
    repositories: repositoriesOf(b["repositories"]),
    refs: listOf(b["refs"], "refs"),
    paths: listOf(b["paths"], "paths"),
    expiresAt: expiresOf(b["expires_at"], now),
  };
}

/**
 * 422 for a field of `body` outside `known`: what a caller asked for and wouldn't get is refused,
 * never dropped. `where`: the object it's in, as a path prefix ("new.").
 */
function requireKnown(
  body: Record<string, unknown>,
  known: readonly string[],
  where: string,
): void {
  for (const field of Object.keys(body)) {
    if (known.includes(field)) continue;
    throw fail(
      422,
      where + field + " isn't a field here: " + known.join(", ") + " are",
    );
  }
}

/** What an agent is given as it's made, as a body says it, before its repositories are ids. */
interface GivingBody {
  /** Where it works from the start; null: nowhere by a person's making, everywhere its maker does by an agent's. */
  readonly repositories: readonly string[] | "all" | null;
  readonly role: Role;
  /** Micro-dollars (auth's unit); null: no budget of its own. */
  readonly budget: number | null;
  /** The models it may start agents on, by name (auth checks them); null: any. */
  readonly models: readonly string[] | null;
  /** The most effort it may start agents at (auth checks it); null: any. */
  readonly effort: string | null;
}

/** GivingBody's fields, for whoever refuses the others (requireKnown). */
const GIVING_FIELDS: readonly string[] = [
  "repositories",
  "role",
  "budget_usd",
  "models",
  "max_effort",
];

/** `budget_usd`: US dollars, more than 0, in micro-dollars; null when left out. */
function budgetOf(v: unknown): number | null {
  if (v === undefined || v === null) return null;
  const micro = typeof v === "number" ? Math.round(v * 1_000_000) : Number.NaN;
  if (!(micro >= 1 && micro <= MAX_AMOUNT))
    throw fail(
      422,
      "budget_usd is US dollars, more than 0, at most " +
        String(MAX_AMOUNT / 1_000_000),
    );
  return micro;
}

/** `max_effort`: undefined when left out, null for any. auth checks which. */
function effortOf(v: unknown): string | null | undefined {
  if (v !== undefined && v !== null && typeof v !== "string")
    throw fail(
      422,
      'max_effort is an effort, such as "high", or null for any',
    );
  return v;
}

/** `role`: write when left out, since an agent is given a repository to work in it. */
function roleOf(v: unknown): Role {
  if (v === undefined) return "write";
  if (!isRole(v)) throw fail(422, "role is one of " + ROLES.join(", "));
  return v;
}

/** What a new agent is given: `b`'s GIVING_FIELDS. */
function parseGiving(b: Readonly<Record<string, unknown>>): GivingBody {
  const asked = b["repositories"];
  if ((asked === undefined || asked === null) && b["role"] !== undefined)
    throw fail(
      422,
      'role goes with repositories: "all", or a list of "owner/name"',
    );
  return {
    repositories:
      asked === undefined || asked === null ? null : repositoriesOf(asked),
    role: roleOf(b["role"]),
    budget: budgetOf(b["budget_usd"]),
    models: listOf(b["models"], "models"),
    effort: effortOf(b["max_effort"]) ?? null,
  };
}

/** Whether an agent starts agents and on what, changed: what's left out stays (PUT /starts). */
function parseStarts(b: Readonly<Record<string, unknown>>): Agents.StartsBody {
  const mayStart = b["may_start"];
  if (mayStart !== undefined && typeof mayStart !== "boolean")
    throw fail(422, "may_start is true or false");
  return {
    mayStart,
    models: b["models"] === undefined ? undefined : listOf(b["models"], "models"),
    effort: effortOf(b["max_effort"]),
  };
}

/** The same as an answer gives it. */
const startsOut = (starts: Agents.Starts) => ({
  may_start: starts.mayStart,
  models: starts.models,
  max_effort: starts.effort,
});

/**
 * Give an agent a role on repositories as auth takes it: `give`, with them as ids (1 call when it names any).
 * auth knows repositories by id alone, so where its refusal names one (an `errors` entry, or "repositories:
 * 502"), the name the caller gave goes back in its place.
 */
async function withGiven<T>(
  {
    role,
    repositories,
  }: Pick<GivingBody, "role"> & {
    readonly repositories: readonly string[] | "all";
  },
  readable: Readable,
  give: (given: Given) => Promise<T>,
): Promise<T> {
  if (repositories === "all") return await give({ role, repos: "all" });
  const ids =
    repositories.length === 0 ? [] : await idsOf(repositories, readable);
  try {
    return await give({ role, repos: ids });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status !== 422) throw error;
    const named = (id: string): string | undefined =>
      repositories[ids.indexOf(Number(id))];
    const said = (text: string): string =>
      text.replace(
        /\b(repository |repositories: )(\d+)\b/g,
        (whole, before: string, id: string) => {
          const name = named(id);
          return name === undefined ? whole : before + name;
        },
      );
    throw new HttpError({
      status: error.status,
      type: error.type,
      message: said(error.message),
      errors: error.errors?.map((e) =>
        e.resource === "Repository"
          ? {
              ...e,
              field: named(e.field) ?? e.field,
              message: e.message === undefined ? undefined : said(e.message),
            }
          : e,
      ),
    });
  }
}

export {
  GIVING_FIELDS,
  idsOf,
  parseChange,
  parseGiving,
  parseLimits,
  parseStarts,
  requireKnown,
  startsOut,
  withGiven,
};
export type { ChangeBody, GivingBody, LimitsBody, Readable };

// What a narrowed credential sees of an Inbox, as one SQL term every read and write of its lines
// takes, so a list, a count, a take and an acknowledgment can't disagree. A fine-grained token narrows,
// by its repositories and permissions; an agent's roles are asked as each line is read (readable-ops.ts). A
// line asks for the permission its subject's own page asks for (events/event-permissions.ts, shared
// with the event feed). On a public repository permissions don't matter,
// as any visitor reads it.
import { needed } from "../events/event-permissions.ts";
import type { Principal } from "@githost/lib/claims";
import { isInt, isObject, isStrs } from "../tenant/tenant-parse.ts";
import type * as Inbox from "./inbox.ts";

/**
 * The event area whose permission a line about each subject asks for; null where the subject isn't
 * anything of a repository's. A new subject type doesn't compile until it's placed.
 */
const AREAS: Readonly<Record<Inbox.SubjectType, string | null>> = {
  Issue: "issues.opened",
  Discussion: "issues.opened",
  PullRequest: "pulls.opened",
  Commit: "refs.updated",
  Hook: "refs.updated",
  Release: "releases.published",
  CheckSuite: "suites.completed",
  AccountNotice: null,
  Session: null,
  Message: null,
  RepositoryInvitation: null,
  OrganizationInvitation: null,
  // Addressed to the one person who may give it, or to the agent that asked: no event area covers keys, and the line
  // carries a name and hosts, never a value.
  KeyAsk: null,
  // The one person whose computer it is: a computer's name and nothing of a repository.
  TranscriptAsk: null,
};

const NEEDS: readonly (readonly [string, readonly string[]])[] = Object.entries(
  AREAS,
).map(([type, kind]) => [type, kind === null ? [] : needed(kind, {})]);

/** Every permission a line may ask for. */
const PERMISSIONS: readonly string[] = [
  ...new Set(NEEDS.flatMap(([, needs]) => needs)),
].toSorted();

/** What an answer calls the lines with no repository (notices and messages), when it leaves them out. */
const ACCOUNT = "account";

/** Nothing at all: what a channel whose own scope can't be read is given. */
const NOTHING: Inbox.Scope = {
  repos: [],
  lacks: PERMISSIONS,
  own: false,
};

/**
 * What `principal`'s credential may see; null when nothing narrows it. A token that narrows holds back an
 * agent's own mail as a person's (a helper's isn't the agent). An agent's session and full token carry no `token`.
 */
function scopeOf(principal: Principal | undefined): Inbox.Scope | null {
  const token = principal?.token ?? null;
  if (token === null) return null;
  return {
    repos: token.repos === "all" ? null : token.repos,
    lacks: PERMISSIONS.filter((p) => token.scopes[p] === undefined),
    own: false,
  };
}

/** A scope as it was kept (a channel's); undefined when it doesn't read as one. */
function parseScope(v: unknown): Inbox.Scope | null | undefined {
  if (v === null) return null;
  if (!isObject(v)) return undefined;
  const ids = (x: unknown): readonly number[] | null | undefined =>
    x === null
      ? null
      : Array.isArray(x) && x.every((n) => isInt(n))
        ? x.filter((n) => isInt(n))
        : undefined;
  const repos = ids(v.repos);
  return repos === undefined || !isStrs(v.lacks) || typeof v.own !== "boolean"
    ? undefined
    : { repos, lacks: v.lacks, own: v.own };
}

/** A SQL term and its arguments. */
interface ScopeTerm {
  readonly sql: string;
  readonly args: readonly string[];
}

/** The subject types whose lines the scope's missing permissions hold back. */
const hiddenTypes = (scope: Inbox.Scope): string[] =>
  NEEDS.filter(([, needs]) => needs.some((p) => scope.lacks.includes(p))).map(
    ([type]) => type,
  );

/**
 * The scope as a term on a row with `repo_id`, `repo` and `subject` columns (`alias` names its
 * table). Its visibility is the one the line was told with. `repoId`: the one repository every row is
 * of, where the caller knows it, so the term reads nothing of a list as long as the token's.
 */
function scopeTerm(
  scope: Inbox.Scope | null,
  alias = "",
  repoId?: number | null,
): ScopeTerm {
  if (scope === null) return { sql: "1", args: [] };
  const c = alias === "" ? "" : alias + ".";
  const args: string[] = [];
  const isOneOf = (ids: readonly number[]): string => {
    if (repoId !== undefined)
      return repoId !== null && ids.includes(repoId) ? "1" : "0";
    args.push(JSON.stringify(ids));
    return c + "repo_id IN (SELECT value FROM json_each(?))";
  };
  const and: string[] = [];
  if (scope.repos !== null) and.push(isOneOf(scope.repos));
  const hidden = hiddenTypes(scope);
  // Names of this file's own (AREAS), at most a dozen: written out, they're no rows to read.
  if (hidden.length > 0)
    and.push(
      "(json_extract(" +
        c +
        "repo, '$.visibility') = 'public' OR json_extract(" +
        c +
        "subject, '$.type') NOT IN (" +
        hidden.map((type) => "'" + type + "'").join(", ") +
        "))",
    );
  return {
    sql:
      "CASE WHEN " +
      c +
      "repo_id IS NULL THEN " +
      (scope.own ? "1" : "0") +
      " ELSE " +
      (and.length === 0 ? "1" : "(" + and.join(" AND ") + ")") +
      " END",
    args,
  };
}

/** Whether the scope reaches a repository at all, where a row says no more than its id. */
function reaches(scope: Inbox.Scope | null, repoId: number | null): boolean {
  if (scope === null) return true;
  if (repoId === null) return scope.own;
  return scope.repos === null || scope.repos.includes(repoId);
}

/**
 * Whether a slot key (`<repoId>|<type>|…`, `0|…`, `account|…`) is within the scope. A key doesn't
 * say the repository is public, so it's held to the permission either way.
 */
function keyInScope(scope: Inbox.Scope | null, key: string): boolean {
  if (scope === null) return true;
  const [repo = "", type = ""] = key.split("|", 2);
  const repoId = Number(repo);
  if (!Number.isSafeInteger(repoId) || repoId <= 0) return scope.own;
  return (
    reaches(scope, repoId) &&
    !hiddenTypes(scope).includes(type === "Watch" ? "Commit" : type)
  );
}

/** What the scope holds back, for an answer to say; absent when that's nothing. */
function withheldBy(scope: Inbox.Scope | null): Inbox.Withheld {
  if (scope === null) return {};
  const out = [...scope.lacks, ...(scope.own ? [] : [ACCOUNT])];
  return out.length === 0 ? {} : { withheld: out };
}

export type { ScopeTerm };
export {
  NOTHING,
  keyInScope,
  parseScope,
  reaches,
  scopeOf,
  scopeTerm,
  withheldBy,
};

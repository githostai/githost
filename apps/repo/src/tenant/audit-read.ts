// `GET /audit`: the Tenant's audit log, the latest to happen first, whenever it got here: its own entries (who may reach what here) and
// the copies the objects it owns sent it (a repository's making, rules and bypasses, an account's
// tokens and agents; audit-copies.ts). Who reads it: the person whose Tenant it is, an org's owners,
// and a site administrator (api's S(api, admin)); nobody else, since it names everyone's access
// (githost's wiki, How-the-audit-log-works).
//
// Each entry comes with the names it needs, so no reader shows a number where GitHub shows a name:
// the names audit_names kept as they were then, and for what it never heard a name for (an agent,
// someone who was never a member here, a team) the name as now: accounts and agents in one directory
// read for the page (≤ 3 ids an entry, under MAX_NAMED), teams from this Tenant's own table, and a
// Project by its title as now, in the same directory read (≤ 1 an entry, under MAX_PROJECTS_PAGE). The same read says
// which of those accounts were deleted, since this log has no kept name to mark for somebody it only ever mentioned.
//
// Bounds, in subrequests: 1 (the directory, once a page, only when a name is missing).
import { failureLine } from "@githost/lib/failure-line";
import type * as Audit from "@githost/lib/audit";
import * as AuditSql from "@githost/lib/audit-sql";
import {
  isAgentId,
  isBuiltinBot,
  namedByIdsWithProjects,
} from "@githost/directory/read";
import { parseKeyId } from "@githost/lib/key-place";
import type { Migration } from "@githost/lib/migrate";
import * as SecretPlace from "@githost/lib/secret-place";
import migration0001 from "../../migrations/audit-read/0001-by-when.sql";
import migration0002 from "../../migrations/audit-read/0002-by-whom.sql";
import migration0003 from "../../migrations/audit-read/0003-of-secrets.sql";
import * as ReachSql from "./reach/reach-sql.ts";
import * as TenantAuth from "./tenant-auth.ts";
import type * as Tenant from "./tenant.ts";
import { contract, intParam, requiredIntParam } from "./tenant-parse.ts";

/** The log's indexes on when, on who and when, and on which secret, which its pages are read by. */
const readMigrations: readonly Migration[] = [
  { aspect: "audit-read", version: 1, name: "by-when", sql: migration0001 },
  { aspect: "audit-read", version: 2, name: "by-whom", sql: migration0002 },
  { aspect: "audit-read", version: 3, name: "of-secrets", sql: migration0003 },
];

/** A filter's word: a `what` or a `why`, which are short fixed words. */
const WORD = /^[a-z][a-z-]{0,39}$/;

/** How long an account may be missing from the copy of the directory that's read only because it's new. */
const NEW_ACCOUNT_MS = 3600_000;

/** The most ids one statement binds: Durable Object SQL's limit on parameters. */
const BIND_LIMIT = 100;

function wordParam(url: URL, name: string): string | undefined {
  const v = url.searchParams.get(name);
  if (v === null || v === "") return undefined;
  return WORD.test(v) ? v : contract(name + " is a short word, as role");
}

/** One saved key's id, as `r12.3` or `a5.1`. */
function keyParam(url: URL): string | undefined {
  const v = url.searchParams.get("key");
  if (v === null || v === "") return undefined;
  return parseKeyId(v) === undefined
    ? contract("key is a saved key's id, as r12.3")
    : v;
}

/** One secret, as `r12/codespaces/NPM_TOKEN`. */
function secretParam(url: URL): SecretPlace.Place | undefined {
  const v = url.searchParams.get("secret");
  if (v === null || v === "") return undefined;
  return (
    SecretPlace.parse(v) ??
    contract("secret is one secret, as r12/codespaces/NPM_TOKEN")
  );
}

/** `?before=&limit=&by=&what=&why=&key=&secret=`: an owner's read, or a site administrator's. */
async function list(
  access: Tenant.ContextAccess,
  url: URL,
): Promise<Audit.Page> {
  if (!TenantAuth.isSiteAdmin(access)) TenantAuth.requireOwner(access, "read");
  // Absent: from the newest.
  const before = url.searchParams.has("before")
    ? requiredIntParam(url, "before")
    : undefined;
  const limit = intParam(url, "limit", AuditSql.MAX_PAGE);
  if (limit < 1) return contract("limit is at least 1");
  const page = AuditSql.selectPage(access.context.sql, {
    before,
    limit,
    by: url.searchParams.has("by") ? requiredIntParam(url, "by") : undefined,
    what: wordParam(url, "what"),
    why: wordParam(url, "why"),
    key: keyParam(url),
    secret: secretParam(url),
  });
  if (page === null) return contract("before is the seq of an entry here");
  return { ...page, entries: await named(access.context, page.entries) };
}

/** `entries` with every account, agent, team and Project they name given a name, as far as one exists. */
async function named(
  context: Tenant.Context,
  entries: readonly Audit.Listed[],
): Promise<Audit.Listed[]> {
  const unnamed = new Set<number>();
  const teams = new Set<number>();
  const projects = new Set<number>();
  for (const l of entries) {
    const p = projectOf(l.entry);
    if (p !== undefined) projects.add(p);
    for (const id of AuditSql.accountIds(l.entry))
      // A deleted one's name stays gone, though the directory may still have it for a moment.
      if (!l.names.some((n) => n.id === id) && !l.deleted.includes(id))
        unnamed.add(id);
    for (const id of AuditSql.teamIds(l.entry))
      if (!l.teams.some((n) => n.id === id)) teams.add(id);
  }
  const now = new Map<number, string>();
  /** Those the directory was asked about and no longer has, and those it keeps as deleted. */
  const missing = new Set<number>();
  const deleted = new Set<number>();
  let titles = new Map<number, string>();
  if (unnamed.size > 0 || projects.size > 0) {
    try {
      const found = await namedByIdsWithProjects(
        context.directory,
        [...unnamed],
        [...projects],
      );
      for (const [id, a] of found.accounts)
        if (a.retiredAt === undefined) now.set(id, a.login);
        else deleted.add(id);
      // An agent's row is never taken out, and an id is never given to anyone else.
      for (const id of unnamed)
        if (
          id > 0 &&
          !isAgentId(id) &&
          !isBuiltinBot(id) &&
          !found.accounts.has(id)
        )
          missing.add(id);
      for (const [id, a] of found.agents) now.set(id, a.login);
      titles = found.projects;
    } catch (e) {
      // A page without some names beats no page: those read as their numbers.
      console.error(
        failureLine("audit: the directory read for names failed", e),
      );
    }
  }
  const slugs = new Map<number, string>();
  const ids = [...teams];
  for (let i = 0; i < ids.length; i += BIND_LIMIT)
    for (const t of ReachSql.teamsByIds(
      context.sql,
      ids.slice(i, i + BIND_LIMIT),
    ))
      slugs.set(t.teamId, t.slug);
  const settled = Date.now() - NEW_ACCOUNT_MS;
  return entries.map((l) => ({
    ...l,
    deleted: [
      ...new Set([
        ...l.deleted,
        ...AuditSql.accountIds(l.entry).filter(
          (id) => deleted.has(id) || (missing.has(id) && l.entry.at < settled),
        ),
      ]),
    ],
    names: [
      ...l.names,
      ...AuditSql.accountIds(l.entry).flatMap((id) => {
        const name = now.get(id);
        return name === undefined || l.names.some((n) => n.id === id)
          ? []
          : [{ id, name }];
      }),
    ].filter((n, i, all) => all.findIndex((m) => m.id === n.id) === i),
    teams: [
      ...l.teams,
      ...AuditSql.teamIds(l.entry).flatMap((id) => {
        const name = slugs.get(id);
        return name === undefined || l.teams.some((n) => n.id === id)
          ? []
          : [{ id, name }];
      }),
    ].filter((n, i, all) => all.findIndex((m) => m.id === n.id) === i),
    projects: ((id) => {
      const title = id === undefined ? undefined : titles.get(id);
      return id === undefined || title === undefined
        ? []
        : [{ id, name: title }];
    })(projectOf(l.entry)),
  }));
}

/** The Project an entry is on, by id. */
function projectOf(entry: Audit.Entry): number | undefined {
  const id = entry.on.kind === "project" ? Number(entry.on.id) : NaN;
  return Number.isSafeInteger(id) ? id : undefined;
}

export { list, readMigrations as migrations };

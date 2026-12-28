// The reach aspect's tables (backend-sql), and the one rule as SQL over them, keyed by account id. One object is one
// Tenant, so no tenant column; site administrators ride in auth's seal, so no siteAdmin term.
//
// A row exists only while its fact holds, with two exceptions that keep a request's rows fixed
// (githost#220): a team deleted leaves its memberships and grants for the queue to delete a page at a
// time (reach/team-gone), and a person leaving leaves their team places for their leaving mark's
// cascade (AccessSetOps.step). Every reader of team_members reads a place through placeStands, which
// refuses both from the act on. Otherwise: a team membership is written only for a member, and
// removing a repository removes its grants (directory-sql.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import migration0022 from "../../../migrations/reach/0022-tables.sql";
import migration0023 from "../../../migrations/reach/0023-grant-in-turn.sql";
import accessSet0001 from "../../../migrations/access-set/0001-access-set.sql";
import accessSet0002 from "../../../migrations/access-set/0002-mark-clock.sql";
import migration0025 from "../../../migrations/reach/0025-makers-by-repository.sql";
import migration0024 from "../../../migrations/reach/0024-invitations-live.sql";
import migration0026 from "../../../migrations/reach/0026-own-logins-apart.sql";
import accessSet0003 from "../../../migrations/access-set/0003-places-stand.sql";
import accessSet0004 from "../../../migrations/access-set/0004-audit-quiet.sql";
import migration0027 from "../../../migrations/reach/0027-team-places-paged.sql";
import migration0028 from "../../../migrations/reach/0028-agent-keys-above.sql";
import migration0029 from "../../../migrations/reach/0029-members-public.sql";
import migration0030 from "../../../migrations/reach/0030-invitations-by-repo.sql";
import migration0031 from "../../../migrations/reach/0031-keys-by.sql";
import migration0032 from "../../../migrations/reach/0032-grant-before-end.sql";
import migration0033 from "../../../migrations/reach/0033-team-ranks.sql";
import migration0034 from "../../../migrations/reach/0034-brought-by.sql";
import migration0035 from "../../../migrations/reach/0035-writers-bring.sql";
import migration0036 from "../../../migrations/reach/0036-team-ranks-refreshing.sql";
import { AGENT_IDS, isAgentId } from "@githost/directory/read";
import { parseCause, type Cause as AuditCause } from "@githost/lib/audit";
import { idsOf, MAX_PATH_DEPTH, SEGMENT } from "@githost/lib/creator-path";
import migration0037 from "../../../migrations/reach/0037-agent-standing.sql";
import migration0038 from "../../../migrations/reach/0038-agent-key-accounts.sql";
import migration0039 from "../../../migrations/reach/0039-left-members.sql";
import migration0040 from "../../../migrations/reach/0040-agents-own-repositories.sql";
import migration0041 from "../../../migrations/reach/0041-taken-off-by.sql";
import migration0042 from "../../../migrations/reach/0042-repo-keys.sql";
import accessSet0005 from "../../../migrations/access-set/0005-audit-taken-off.sql";
import type { Migration } from "@githost/lib/migrate";
import type * as Reach from "./reach.ts";

const reachMigrations: readonly Migration[] = [
  { aspect: "reach", version: 22, name: "tables", sql: migration0022 },
  { aspect: "reach", version: 23, name: "grant-in-turn", sql: migration0023 },
  {
    aspect: "reach",
    version: 24,
    name: "invitations-live",
    sql: migration0024,
  },
  {
    aspect: "reach",
    version: 25,
    name: "makers-by-repository",
    sql: migration0025,
  },
  {
    aspect: "reach",
    version: 26,
    name: "own-logins-apart",
    sql: migration0026,
  },
  {
    aspect: "reach",
    version: 27,
    name: "team-places-paged",
    sql: migration0027,
  },
  {
    aspect: "reach",
    version: 28,
    name: "agent-keys-above",
    sql: migration0028,
  },
  {
    aspect: "reach",
    version: 29,
    name: "members-public",
    sql: migration0029,
  },
  {
    aspect: "reach",
    version: 30,
    name: "invitations-by-repo",
    sql: migration0030,
  },
  // It indexes the audit log, whose table comes before reach's own.
  {
    aspect: "reach",
    version: 31,
    name: "keys-by",
    sql: migration0031,
  },
  {
    aspect: "reach",
    version: 32,
    name: "grant-before-end",
    sql: migration0032,
  },
  // After reach's own and the audit log's: it adds to `access` and reads the log.
  {
    aspect: "access-set",
    version: 1,
    name: "access-set",
    sql: accessSet0001,
  },
  { aspect: "access-set", version: 2, name: "mark-clock", sql: accessSet0002 },
  {
    aspect: "access-set",
    version: 3,
    name: "places-stand",
    sql: accessSet0003,
  },
  // After access-set's: its fill reads places as they stand once those migrations have run.
  { aspect: "reach", version: 33, name: "team-ranks", sql: migration0033 },
  { aspect: "reach", version: 34, name: "brought-by", sql: migration0034 },
  { aspect: "reach", version: 35, name: "writers-bring", sql: migration0035 },
  {
    aspect: "reach",
    version: 36,
    name: "team-ranks-refreshing",
    sql: migration0036,
  },
  {
    aspect: "reach",
    version: 37,
    name: "agent-standing",
    sql: migration0037,
  },
  // After reach 0034's: it redefines the audit triggers that one made last.
  {
    aspect: "access-set",
    version: 4,
    name: "audit-quiet",
    sql: accessSet0004,
  },
  {
    aspect: "reach",
    version: 38,
    name: "agent-key-accounts",
    sql: migration0038,
  },
  {
    aspect: "reach",
    version: 39,
    name: "left-members",
    sql: migration0039,
  },
  {
    aspect: "reach",
    version: 40,
    name: "agents-own-repositories",
    sql: migration0040,
  },
  {
    aspect: "reach",
    version: 41,
    name: "taken-off-by",
    sql: migration0041,
  },
  { aspect: "reach", version: 42, name: "repo-keys", sql: migration0042 },
  {
    aspect: "access-set",
    version: 5,
    name: "audit-taken-off",
    sql: accessSet0005,
  },
];

const RANKED: readonly Reach.Role[] = [
  "read",
  "triage",
  "write",
  "maintain",
  "admin",
];

/** A role's rank: 0 none, 1 read … 5 admin. */
function rankOf(role: Reach.Role | null): number {
  return role === null ? 0 : RANKED.indexOf(role) + 1;
}

/** The role a rank stands for, or null for 0. */
function roleAt(rank: number): Reach.Role | null {
  return rank <= 0 ? null : (RANKED[Math.min(rank, 5) - 1] ?? null);
}

// ---- the rule as SQL ----

/** A role column's rank, as rankOf counts it. `column` is always a constant in this file. */
function roleRank(column: string): string {
  return (
    "CASE " +
    column +
    " WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3" +
    " WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END"
  );
}

/**
 * Whether a collaborator row `x` (of `access`) still stands after a person left the organization: no mark
 * of their leaving takes it (docs/contributing/access.md). Such a mark is at the person's own path, on every
 * repository, and takes their own rows given by then (`excepts`); one that leaves those only reaches
 * their agents'. An agent's path is longer, so this is always true of its rows, which withdrawnCap caps.
 * One point read, and the marks live only while the rows go.
 */
/**
 * The time at or before which a brought row on a repository that isn't public stands no more (githost#648):
 * while the organization's no stands, every one, whenever given (one brought to a public repository that's
 * made private since included); after a yes, those given by the no; never, -1, where it never said no.
 */
const BROUGHT_ENDED_BY =
  "COALESCE((SELECT CASE WHEN allowed = 0 THEN " +
  String(Number.MAX_SAFE_INTEGER) +
  " ELSE no_at END FROM writers_bring WHERE one = 1), -1)";

function stands(x: string): string {
  // An agent's row (its id past AGENT_IDS) is never a person's leaving's. One its person brought stands no more
  // on a repository that isn't public as BROUGHT_ENDED_BY says.
  return (
    "(CASE WHEN " +
    x +
    ".account_id >= " +
    String(AGENT_IDS) +
    " THEN (CASE WHEN " +
    x +
    ".brought_by IS NOT NULL AND " +
    x +
    ".given_at <= " +
    BROUGHT_ENDED_BY +
    " AND EXISTS (SELECT 1 FROM repos bv WHERE bv.repo_id = " +
    x +
    ".repo_id AND bv.visibility <> 'public') THEN 0 ELSE 1 END) WHEN EXISTS (SELECT 1 FROM withdrawals pw WHERE pw.repo_id = 0 AND pw.path = " +
    "printf('%016x', " +
    x +
    ".account_id) AND pw.excepts = 1 AND pw.at >= " +
    x +
    ".given_at) THEN 0 ELSE 1 END) = 1"
  );
}

/**
 * Whether a place on a team `tm` (of `team_members`) still stands after its person left the
 * organization: no mark of their leaving, made since the place was given, takes it. Such a mark is at
 * the person's own path on every repository, as stands() reads, whatever its `excepts`: someone kept on
 * as an outside collaborator still leaves their teams. An agent's place has no such mark (its leaving
 * deletes its places in the act). For a reader that knows the team exists; any other reads placeStands.
 *
 * Only AccessSetOps.left may write a mark on every repository (repo 0), with no cap, at a person's own
 * path: any other such mark would take that person's team places too.
 *
 * What it costs: while nobody's leaving is still going (no live mark at a person's path, the usual
 * case), nothing a place: that look doesn't name the place, so SQLite makes it once a statement. Only
 * then is each place a point read of the marks' key.
 */
function placeKept(tm: string): string {
  return (
    "(CASE WHEN " +
    tm +
    ".account_id >= " +
    String(AGENT_IDS) +
    " THEN 1 WHEN NOT EXISTS (SELECT 1 FROM withdrawals la WHERE la.repo_id = 0 AND la.role IS NULL" +
    " AND length(la.path) = " +
    String(SEGMENT) +
    ") THEN 1 WHEN EXISTS (SELECT 1 FROM withdrawals lw WHERE lw.repo_id = 0 AND lw.path = " +
    "printf('%016x', " +
    tm +
    ".account_id) AND lw.role IS NULL AND lw.at >= " +
    tm +
    ".added_at) THEN 0 ELSE 1 END) = 1"
  );
}

/**
 * Whether a place on a team `tm` (of `team_members`) gives anything: its team exists, and no leaving
 * mark took it (placeKept). A team deleted leaves its places and grants for the queue (reach/team-gone),
 * and its id is never handed out again, so a row whose team is gone is one still going. Every reader of
 * team_members for access reads a place through this. A team grant is read through the place it joins
 * (the same team), so a grant left of a deleted team counts for nobody.
 *
 * What it costs: a place's team is looked up (a primary-key read) only while some deleted team's rows
 * are still going, which teams_gone says, as it's written in the act that deletes a team and cleared once
 * that team's rows are gone; it doesn't name the place, so SQLite reads it once a statement, through
 * its key (`team_id > 0`: every team id is, and it keeps the read a search, not a scan). Then placeKept.
 */
function placeStands(tm: string): string {
  return (
    "((CASE WHEN NOT EXISTS (SELECT 1 FROM teams_gone WHERE team_id > 0) THEN 1 WHEN EXISTS (SELECT 1 FROM teams lt " +
    "WHERE lt.team_id = " +
    tm +
    ".team_id) THEN 1 ELSE 0 END) = 1 AND " +
    placeKept(tm) +
    ")"
  );
}

/** One fact's term: its SQL rank where `r` is a `repos` row, and how many times it binds the account. */
interface ReachTerm {
  readonly sql: string;
  readonly binds: number;
}

type Fact = "owner" | "member" | "direct" | "public";

const TERMS: Readonly<Record<Fact, ReachTerm>> = {
  owner: {
    // The owner itself, or the person whose agent owns the repository, as main's can() has it. An
    // owner's agent holds no role from ownership: it holds what it's granted
    // (docs/using/agents.md).
    sql:
      "(CASE WHEN r.owner_id = ? THEN 5" +
      " WHEN EXISTS (SELECT 1 FROM accounts bo" +
      " JOIN accounts bu ON bu.account_id = bo.owner_id AND bu.kind = 'User'" +
      " WHERE bo.account_id = r.owner_id AND bo.kind = 'Bot' AND bo.owner_id = ?)" +
      " THEN 5 ELSE 0 END)",
    binds: 2,
  },
  member: {
    // For a repository the organization owns: an owner is admin, a member holds the base role,
    // and each of the member's teams its grant.
    sql:
      "MAX(" +
      "COALESCE((SELECT CASE m.role WHEN 'owner' THEN 5 ELSE COALESCE((SELECT " +
      roleRank("b.role") +
      " FROM base b WHERE b.id = 1), 0) END" +
      " FROM members m" +
      " JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization'" +
      " WHERE m.account_id = ?), 0), " +
      // Their teams' best, stored (team_ranks, githost#629): one row, taken while the place and the
      // grant it names stand and still give that much. One that a removal or a lower grant has
      // overtaken is worked out from their places instead, until the queue writes it again
      // (TeamRanksOps), so a removal takes what its team gave and nothing another team gives. SQLite
      // runs that branch only for such a row.
      "COALESCE((SELECT CASE WHEN EXISTS (SELECT 1 FROM team_grants g" +
      " JOIN team_members tm ON tm.team_id = g.team_id AND tm.account_id = tr.account_id" +
      " WHERE g.repo_id = tr.repo_id AND g.team_id = tr.team_id AND " +
      roleRank("g.role") +
      " >= tr.rank AND " +
      placeStands("tm") +
      ") THEN tr.rank ELSE (SELECT MAX(" +
      roleRank("g.role") +
      ") FROM team_members tm" +
      " JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = tr.repo_id" +
      " WHERE tm.account_id = tr.account_id AND " +
      placeStands("tm") +
      ") END FROM team_ranks tr" +
      " JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization'" +
      " WHERE tr.account_id = ? AND tr.repo_id = r.repo_id), 0))",
    binds: 2,
  },
  direct: {
    sql:
      "COALESCE((SELECT " +
      roleRank("a.role") +
      " FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ? AND " +
      stands("a") +
      "), 0)",
    binds: 1,
  },
  public: {
    sql: "(CASE WHEN r.visibility = 'public' THEN 1 ELSE 0 END)",
    binds: 0,
  },
};

/** Which facts a rank counts. */
interface RankOptions {
  /**
   * Count a public repository as read. False for what an account reaches by its own standing, as
   * feeds and repository lists count it (a public repository isn't everyone's).
   */
  readonly public: boolean;
  /** Count a direct grant. False for "the other sources", which decide whether a grant narrows. */
  readonly direct: boolean;
}

/** The rule's rank as SQL, and the arguments it binds for one account. */
interface Rank {
  readonly sql: string;
  readonly args: (accountId: number) => number[];
}

function reachRank(options: RankOptions): Rank {
  const facts = (["owner", "member", "direct", "public"] as const).filter(
    (k) =>
      (options.public || k !== "public") && (options.direct || k !== "direct"),
  );
  const binds = facts.reduce((n, k) => n + TERMS[k].binds, 0);
  return {
    sql: "MAX(" + facts.map((k) => TERMS[k].sql).join(", ") + ")",
    args: (accountId) => Array.from({ length: binds }, () => accountId),
  };
}

/** A rank as SQL over a `repos` row `r`, bound: what a list selects per row. */
interface RankSql {
  readonly sql: string;
  /** Ids, and a list of them as JSON where one bind stands for several. */
  readonly args: readonly (number | string)[];
}

/** A rank above every role's: what no withdrawal mark caps. */
const NO_LIMIT = 6;

/**
 * The prefixes of a creator path column that a withdrawal mark can name, as SQL: the agent itself, each
 * agent above it (MAX_PATH_DEPTH at most), and the owner, as a person leaves. A null path has none.
 */
function pathPrefixes(column: string): string {
  return Array.from(
    { length: MAX_PATH_DEPTH + 2 },
    (_, i) => "substr(" + column + ", 1, " + String((i + 1) * SEGMENT) + ")",
  ).join(", ");
}

/**
 * What withdrawal marks leave of an agent's row `x` on `r` (docs/contributing/access.md cascade): a mark on
 * this repository (`repoMarks`: a collaborator row's, never an "all of" row's, which one repository
 * taken away leaves standing), or on every one here (0), at a prefix of the row's path and made since the row
 * was given, caps it at its role (null: nothing). One on every repository takes an "all of" row, so it
 * leaves the collaborator rows of the agent it names (its own path) and takes those below, unless that
 * agent left the organization (`excepts`), which takes its own too. Where the agent it names had a row of its own,
 * "all of" gave it nothing, so it takes nothing from those below there either (githost#906;
 * AccessSetSql.sparedByOwn is the same rule for the cascade). NO_LIMIT where none does. Each prefix is a point
 * read of the marks' key, and marks live only while their cascade runs.
 */
function withdrawnCap(x: string, repoMarks: boolean): string {
  return (
    "COALESCE((SELECT MIN(" +
    roleRank("w.role") +
    ") FROM withdrawals w WHERE " +
    (repoMarks
      ? "(w.repo_id = r.repo_id OR (w.repo_id = 0 AND (w.excepts = 1 OR (w.path <> " +
        x +
        ".creator_path AND NOT EXISTS (SELECT 1 FROM access wo WHERE wo.creator_path = w.path AND " +
        "wo.repo_id = r.repo_id AND wo.given_at <= w.at)))))"
      : "(w.repo_id = 0 OR (w.repo_id = r.repo_id AND w.excepts = 1))") +
    " AND w.at >= " +
    x +
    ".given_at AND w.path IN (" +
    pathPrefixes(x + ".creator_path") +
    ")), " +
    String(NO_LIMIT) +
    ")"
  );
}

/**
 * The rank a collaborator row `x` (of `access`) holds on `r` as withdrawal marks leave it: the one rule
 * agentRank counts and an export carries. A person's row has no path: it stands whole, or not at all.
 */
function accessRank(x: string): string {
  return (
    "(CASE WHEN " +
    stands(x) +
    " THEN MIN(" +
    roleRank(x + ".role") +
    ", " +
    withdrawnCap(x, true) +
    ") ELSE 0 END)"
  );
}

/**
 * The rank an "all of" row `x` (of `agent_all`) holds on `r` as withdrawal marks leave it. Where `r` is
 * no repository (repo_id 0), only the marks on every repository here count.
 */
function allRank(x: string): string {
  return "MIN(" + roleRank(x + ".role") + ", " + withdrawnCap(x, false) + ")";
}

/**
 * An agent's rank where `r` is a `repos` row (docs/contributing/access.md): a repository it owns; else its own
 * collaborator row, which decides alone, above or below "all of"; else nothing where it's kept out
 * (shut_out); else its "all of <owner>'s repositories" row. Each as withdrawal marks leave it.
 * Never a team, the base role, membership or the agents above it. It binds the account four times
 * (once without direct rows).
 */
function agentRank(accountId: number, options: RankOptions): RankSql {
  const owner = "(CASE WHEN r.owner_id = ? THEN 5 ELSE 0 END)";
  const own =
    "(SELECT " +
    accessRank("a") +
    " FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ? GROUP BY a.account_id)";
  const keptOut =
    "(SELECT 0 FROM shut_out so WHERE so.repo_id = r.repo_id AND so.account_id = ?)";
  const all =
    "(SELECT " +
    allRank("al") +
    " FROM agent_all al WHERE al.account_id = ? GROUP BY al.account_id)";
  const terms = [
    owner,
    ...(options.direct
      ? ["COALESCE(" + own + ", " + keptOut + ", " + all + ", 0)"]
      : []),
  ];
  if (options.public) terms.push(TERMS.public.sql);
  return {
    sql: "MAX(" + terms.join(", ") + ", 0)",
    args: Array.from({ length: options.direct ? 4 : 1 }, () => accountId),
  };
}

/**
 * The rank of a principal (`accounts`: it, then its chain), as SQL over a `repos` row `r` (a list
 * computes it per row): anyone's but an agent's by the rule's facts; an agent's by its own rows
 * (agentRank), at most what the person at the root of its chain holds there now. A withdrawal from
 * an agent reaches those below by path, but a person's reach ends in ways that delete no row of
 * theirs (they leave the organization or a team, the base role drops), so it's read here: one
 * account, however deep the chain. The agents between cap nothing. A chain with no person in it
 * (none is made so) reaches nothing; an agent named with no chain at all ranks by its own rows.
 */
function lowestRank(
  accounts: readonly number[],
  options: RankOptions,
): RankSql {
  const id = accounts[0] ?? 0;
  if (!isAgentId(id)) {
    const rank = reachRank(options);
    return { sql: rank.sql, args: rank.args(id) };
  }
  const own = agentRank(id, options);
  if (accounts.length === 1) return own;
  const person = accounts.find((x) => !isAgentId(x));
  if (person === undefined)
    return options.public ? PUBLIC_RANK : { sql: "0", args: [] };
  const cap = reachRank({ public: options.public, direct: true });
  return {
    sql: "MIN(" + own.sql + ", " + cap.sql + ")",
    args: [...own.args, ...cap.args(person)],
  };
}

/** Repositories, as SQL that selects their ids: a list a rank is then asked about, never one that decides. */
interface Among {
  readonly sql: string;
  readonly args: readonly (number | string)[];
}

/** These, by id. */
const these = (repoIds: readonly number[]): Among => ({
  sql: "SELECT value FROM json_each(?)",
  args: [JSON.stringify(repoIds)],
});

/**
 * Every repository `accountId` may hold a role on where it isn't given them all, by its own rows: those it's
 * given itself or through a team, and those it or an agent of its owns. More may be here than it reads (a
 * withdrawal, a team that's gone), and none it reads by a role is missing. What it reads grows with
 * what the account is given.
 */
function givenTo(accountId: number): Among {
  const parts = ["SELECT repo_id FROM access WHERE account_id = ?"];
  if (!isAgentId(accountId))
    parts.push(
      "SELECT g.repo_id FROM team_members tm CROSS JOIN team_grants g ON g.team_id = tm.team_id WHERE tm.account_id = ?",
      "SELECT o.repo_id FROM accounts bo CROSS JOIN repos o ON o.owner_id = bo.account_id WHERE bo.owner_id = ?",
    );
  parts.push("SELECT repo_id FROM repos WHERE owner_id = ?");
  return { sql: parts.join(" UNION ALL "), args: parts.map(() => accountId) };
}

/** Whether an agent is given "all of" the repositories here, whatever is kept from it. */
function givenAll(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec("SELECT 1 FROM agent_all WHERE account_id = ?", accountId)
      .toArray().length > 0
  );
}

/** A signed-out reader's rank: read on a public repository, nothing else. */
const PUBLIC_RANK: RankSql = { sql: TERMS.public.sql, args: [] };

/**
 * The one `repos` row `r` a rank is read over: `repoId`'s own, or, for one that's deleted (its row left
 * with the listing, its grants kept for a restore), what a rank reads of that row, from its owner.
 */
function rankedRow(
  repoId: number,
  deletedOwner: number | undefined,
): { readonly from: string; readonly args: readonly number[] } {
  return deletedOwner === undefined
    ? { from: "repos r WHERE r.repo_id = ?", args: [repoId] }
    : {
        from: "(SELECT ? AS repo_id, ? AS owner_id, 'private' AS visibility) r",
        args: [repoId, deletedOwner],
      };
}

/** An account's own rank on one repository (0 when the repository isn't here). */
function rankOn(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  options: RankOptions,
  deletedOwner?: number,
): number {
  return chainRankOn(sql, repoId, [accountId], options, deletedOwner);
}

/** A signed-out reader's rank on one repository: read when it's public, else 0 (0 when it isn't here). */
function publicRankOn(sql: SqlStorage, repoId: number): number {
  const row = sql
    .exec<{ readonly rank: number }>(
      "SELECT " + PUBLIC_RANK.sql + " AS rank FROM repos r WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
  return row?.rank ?? 0;
}

/** The lowest rank over a principal and its chain on one repository (0 when it isn't here). */
function chainRankOn(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  options: RankOptions,
  deletedOwner?: number,
): number {
  const rank = lowestRank(accounts, options);
  const on = rankedRow(repoId, deletedOwner);
  const row = sql
    .exec<{ readonly rank: number }>(
      "SELECT " + rank.sql + " AS rank FROM " + on.from,
      ...rank.args,
      ...on.args,
    )
    .toArray()[0];
  return row?.rank ?? 0;
}

/** A principal's rank on a repository over its chain, and what its own rows alone give it. */
interface Judged {
  readonly lowest: number;
  readonly own: number;
}

/**
 * chainRankOn by granted roles only (a public repository's read left out), and an agent's own rank
 * beside it, read in the one statement: they differ where its person holds less. 0 and 0 when the
 * repository isn't here.
 */
function judgedOn(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  deletedOwner?: number,
): Judged {
  const options = { public: false, direct: true } as const;
  const id = accounts[0] ?? 0;
  const person = accounts.find((x) => !isAgentId(x));
  if (!isAgentId(id) || person === undefined) {
    const lowest = chainRankOn(sql, repoId, accounts, options, deletedOwner);
    return { lowest, own: lowest };
  }
  const own = agentRank(id, options);
  const cap = reachRank(options);
  const on = rankedRow(repoId, deletedOwner);
  const row = sql
    .exec<{ readonly own: number; readonly cap: number }>(
      "SELECT " + own.sql + " AS own, " + cap.sql + " AS cap FROM " + on.from,
      ...own.args,
      ...cap.args(person),
      ...on.args,
    )
    .toArray()[0];
  return row === undefined
    ? { lowest: 0, own: 0 }
    : { lowest: Math.min(row.own, row.cap), own: row.own };
}

export { type Judged, judgedOn };

/**
 * Shut an agent out of a repository, whatever its maker's role there; whether that changed anything. `byOwn`: its
 * own side took off what its person had brought, so its person may bring it back (githost#898). An administrator's
 * replaces that one, and is never replaced by it.
 */
function shutOut(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  byOwn = false,
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO shut_out (repo_id, account_id, by_own) VALUES (?, ?, ?) ON CONFLICT DO UPDATE " +
          "SET by_own = 0 WHERE by_own = 1 AND excluded.by_own = 0 RETURNING repo_id",
        repoId,
        accountId,
        byOwn ? 1 : 0,
      )
      .toArray().length > 0
  );
}

/** Who keeps an agent off a repository: an administrator, or its own side (githost#898); null for nobody. */
function shutOutBy(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): "administrator" | "own" | null {
  const row = sql
    .exec<{ readonly byOwn: number }>(
      "SELECT by_own AS byOwn FROM shut_out WHERE repo_id = ? AND account_id = ?",
      repoId,
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return null;
  return row.byOwn === 1 ? "own" : "administrator";
}

function isShutOut(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM shut_out WHERE repo_id = ? AND account_id = ?",
        repoId,
        accountId,
      )
      .toArray().length > 0
  );
}

/** A page of who is shut out of a repository, by account id. */
function listShutOut(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM shut_out WHERE repo_id = ? AND account_id > ? " +
        "ORDER BY account_id LIMIT ?",
      repoId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Whether an agent is shut out of any repository here. */
function isShutOutAnywhere(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM shut_out WHERE account_id = ? LIMIT 1",
        accountId,
      )
      .toArray().length > 0
  );
}

/**
 * Whether an agent's own rows reach every repository here: "all of" them, with none kept from it, none
 * where a row of its own decides instead, and no withdrawal under way.
 */
function agentReachesAll(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM agent_all al WHERE al.account_id = ?1 " +
          "AND NOT EXISTS (SELECT 1 FROM shut_out WHERE account_id = ?1) " +
          "AND NOT EXISTS (SELECT 1 FROM access WHERE account_id = ?1) " +
          "AND NOT EXISTS (SELECT 1 FROM withdrawals)",
        accountId,
      )
      .toArray().length > 0
  );
}

// ---- members and base ----

type MemberRow = {
  readonly accountId: number;
  readonly role: Reach.MemberRole;
};

function putMember(
  sql: SqlStorage,
  accountId: number,
  role: Reach.MemberRole,
): MemberRow {
  return sql
    .exec<MemberRow>(
      "INSERT INTO members (account_id, role) VALUES (?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET role = excluded.role " +
        "RETURNING account_id AS accountId, role",
      accountId,
      role,
    )
    .one();
}

/**
 * Remove a member. `places` says how their team places go: `"now"`, every one in this statement (an
 * agent's, which no leaving mark refuses, or a retired account's); `"marked"`, none here, as the caller
 * writes the mark of a person's leaving in the same act (AccessSetOps.left), which refuses them from
 * then on (placeKept) and whose cascade deletes them a page at a time, so the request's rows don't grow
 * with the teams they're on.
 */
function removeMember(
  sql: SqlStorage,
  accountId: number,
  places: "now" | "marked",
): MemberRow | undefined {
  if (places === "now")
    sql
      .exec(
        "DELETE FROM team_members WHERE account_id = ? RETURNING team_id",
        accountId,
      )
      .toArray();
  return sql
    .exec<MemberRow>(
      "DELETE FROM members WHERE account_id = ? RETURNING account_id AS accountId, role",
      accountId,
    )
    .toArray()[0];
}

/** `accountId` left at `at`, with nothing kept: the latest stands (reach 0039). */
function noteLeft(sql: SqlStorage, accountId: number, at: number): void {
  sql.exec(
    "INSERT INTO left_members (account_id, at) VALUES (?, ?) ON CONFLICT (account_id) DO UPDATE SET at = MAX(at, excluded.at)",
    accountId,
    at,
  );
}

/** When the last of these accounts to leave did, or 0 where none has: one row an account, by its key. */
function lastLeft(sql: SqlStorage, accountIds: readonly number[]): number {
  let last = 0;
  for (const id of accountIds)
    for (const { at } of sql.exec<{ readonly at: number }>(
      "SELECT at FROM left_members WHERE account_id = ?",
      id,
    ))
      last = Math.max(last, at);
  return last;
}

/** A person's own agents that are members here: they leave when the person does. */
function memberAgentsOf(sql: SqlStorage, ownerId: number): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT m.account_id AS accountId FROM members m " +
        "JOIN agent_homes h ON h.account_id = m.account_id WHERE h.home_id = ?",
      ownerId,
    )
    .toArray()
    .map((r) => r.accountId);
}

function selectMember(
  sql: SqlStorage,
  accountId: number,
): MemberRow | undefined {
  return sql
    .exec<MemberRow>(
      "SELECT account_id AS accountId, role FROM members WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** A member as the members list reads it: with whether its membership is public (reach 0029). */
type ListedRow = MemberRow & { readonly public: 0 | 1 };

/** Which members a members read answers: with a role, only those holding it; `publicOnly`, only the public. */
interface MembersRead {
  readonly limit: number;
  readonly role: Reach.MemberRole | null;
  readonly publicOnly: boolean;
}

/**
 * Members by account id after `after`, passing over `skip` first. With a role, only those holding it
 * (members_by_role); public only, through members_public or, with a role, members_public_by_role, so
 * the private ones are never read.
 */
function listMembers(
  sql: SqlStorage,
  after: number,
  q: MembersRead & { readonly skip: number },
): ListedRow[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (q.publicOnly) where.push("public = 1");
  if (q.role !== null) {
    where.push("role = ?");
    args.push(q.role);
  }
  where.push("account_id > ?");
  args.push(after);
  return sql
    .exec<ListedRow>(
      "SELECT account_id AS accountId, role, " +
        (q.publicOnly ? "1" : "public") +
        " AS public FROM members WHERE " +
        where.join(" AND ") +
        " ORDER BY account_id LIMIT ? OFFSET ?",
      ...args,
      q.limit,
      q.skip,
    )
    .toArray();
}

/**
 * Members by login, case-insensitive, after `after` (the lowered login and account id of the last
 * one read, null from the start): logins' own index, joined to members for the role and whether
 * it's public, which filter it as they ask: a filter that keeps few reads past those it doesn't.
 */
function listMembersByLogin(
  sql: SqlStorage,
  after: { readonly login: string; readonly accountId: number } | null,
  q: MembersRead,
): (ListedRow & { readonly loginLc: string })[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (after !== null) {
    where.push("(ifnull(l.login_lc, ''), l.account_id) > (?, ?)");
    args.push(after.login, after.accountId);
  }
  if (q.role !== null) {
    where.push("m.role = ?");
    args.push(q.role);
  }
  if (q.publicOnly) where.push("m.public = 1");
  return sql
    .exec<ListedRow & { readonly loginLc: string }>(
      "SELECT m.account_id AS accountId, m.role, m.public, ifnull(l.login_lc, '') AS loginLc " +
        // CROSS JOIN keeps logins outside, in its index's order: a filter's own index on members
        // (members_by_role, members_public) would otherwise lead, and the page be sorted.
        "FROM logins AS l CROSS JOIN members AS m ON m.account_id = l.account_id" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY ifnull(l.login_lc, ''), l.account_id LIMIT ?",
      ...args,
      q.limit,
    )
    .toArray();
}

/** Whether `accountId` is a member here whose membership is public: its row, by its key. */
function isPublicMember(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM members WHERE account_id = ? AND public = 1",
        accountId,
      )
      .toArray().length > 0
  );
}

/**
 * Make a member's membership public or private; false when `accountId` isn't a member, so nothing
 * changed. A role's write (putMember) leaves it as it was, and a member who leaves takes it with them.
 */
function setMemberPublic(
  sql: SqlStorage,
  accountId: number,
  shown: boolean,
): boolean {
  return (
    sql
      .exec(
        "UPDATE members SET public = ? WHERE account_id = ? RETURNING account_id",
        shown ? 1 : 0,
        accountId,
      )
      .toArray().length > 0
  );
}

/**
 * The Tenant's own accounts (its person, or its agents) keep their logins from the directory
 * aspect's copy (reach 0026's triggers): the fill never reads them, and the directory, which
 * leaves owned agents out of a lookup by id, never blanks them. The triggers set their
 * refreshed_at to OWN_REFRESHED, past any fill's reach, so the walk of logins_refreshed never
 * passes them; this says so at the read besides, a probe for each login the walk takes.
 */
const OWN_REFRESHED = Number.MAX_SAFE_INTEGER;

const OWN_LOGINS_APART =
  "AND NOT EXISTS (SELECT 1 FROM accounts o WHERE o.account_id = logins.account_id AND o.kind <> 'Organization')";

/** The people (members and direct grantees) whose login is oldest (unfilled first), at most `limit`, refreshed before `before`. */
function staleMemberLogins(
  sql: SqlStorage,
  before: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT account_id AS accountId FROM logins WHERE refreshed_at < ? " +
        OWN_LOGINS_APART +
        " ORDER BY refreshed_at, account_id LIMIT ?",
      before,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** A person's login as the directory has it now (null: the directory doesn't know it). */
function setMemberLogin(
  sql: SqlStorage,
  accountId: number,
  login: string | null,
  now: number,
): void {
  sql
    .exec(
      "UPDATE logins SET login_lc = ?, refreshed_at = ? WHERE account_id = ? RETURNING account_id",
      login === null ? null : login.toLowerCase(),
      now,
      accountId,
    )
    .toArray();
}

/** The oldest refresh among the logins kept (null: none). */
function oldestMemberLogin(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly at: number }>(
        "SELECT refreshed_at AS at FROM logins WHERE refreshed_at < " +
          String(OWN_REFRESHED) +
          " " +
          OWN_LOGINS_APART +
          " ORDER BY refreshed_at LIMIT 1",
      )
      .toArray()[0]?.at ?? null
  );
}

function selectLoginsDue(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly dueAt: number | null }>(
      "SELECT due_at AS dueAt FROM member_logins_state WHERE id = 1",
    )
    .one().dueAt;
}

function setLoginsDue(sql: SqlStorage, at: number | null): void {
  sql
    .exec(
      "UPDATE member_logins_state SET due_at = ? WHERE id = 1 RETURNING id",
      at,
    )
    .toArray();
}

/** The org's totals, kept by triggers (reach 0004): one read, never a count over the rows. */
type CountsRow = {
  readonly owner: number;
  readonly member: number;
  readonly teams: number;
};

function selectCounts(sql: SqlStorage): CountsRow {
  return sql
    .exec<CountsRow>(
      "SELECT COALESCE(MAX(CASE name WHEN 'owner' THEN n END), 0) AS owner, " +
        "COALESCE(MAX(CASE name WHEN 'member' THEN n END), 0) AS member, " +
        "COALESCE(MAX(CASE name WHEN 'teams' THEN n END), 0) AS teams FROM reach_counts",
    )
    .one();
}

/** The public members by role, kept by triggers (reach 0029): its one row. */
function selectPublicCounts(
  sql: SqlStorage,
): Pick<CountsRow, "owner" | "member"> {
  return sql
    .exec<Pick<CountsRow, "owner" | "member">>(
      "SELECT owner, member FROM public_counts WHERE id = 1",
    )
    .one();
}

/** The org's base role (null: none, and always for a person's Tenant). */
function selectBase(sql: SqlStorage): Reach.Role | null {
  return (
    sql
      .exec<{ readonly role: Reach.Role | null }>(
        "SELECT role FROM base WHERE id = 1",
      )
      .toArray()[0]?.role ?? null
  );
}

/** Of `ids` (≤ 100; the caller bounds them), the members and their roles. */
function whichMembers(sql: SqlStorage, ids: readonly number[]): MemberRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<MemberRow>(
      "SELECT account_id AS accountId, role FROM members WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY account_id",
      ...ids,
    )
    .toArray();
}

/**
 * Of the first `bound` members by id, those who have nothing but the base role: no collaborator row of theirs stands,
 * and no team they're in gives any repository. One on a deleted repository, kept for its restore, is nothing now.
 * Owners reach everything and agents get nothing from the base role, so neither is asked about. `keep`: the others
 * looked at. `more`: there are members past `bound`. A few index lookups a member, however many repositories there are.
 */
function selectBaseOnly(
  sql: SqlStorage,
  bound: number,
): {
  readonly accountIds: readonly number[];
  readonly keep: readonly number[];
  readonly more: boolean;
} {
  const rows = sql
    .exec<{ readonly accountId: number; readonly kept: number }>(
      // Which teams give anything is worked out once, not once a member: a team whose repositories were all deleted has
      // every grant of its read to know it gives nothing. The + keeps a member's teams read by their own index.
      "WITH giving AS MATERIALIZED (SELECT t.team_id FROM teams t WHERE EXISTS (SELECT 1 FROM team_grants g " +
        "JOIN repos r ON r.repo_id = g.repo_id WHERE g.team_id = t.team_id)) " +
        "SELECT m.account_id AS accountId, (EXISTS (SELECT 1 FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = m.account_id AND " +
        stands("a") +
        ") OR EXISTS (SELECT 1 FROM team_members tm WHERE tm.account_id = m.account_id AND " +
        placeStands("tm") +
        " AND +tm.team_id IN (SELECT team_id FROM giving))) AS kept " +
        "FROM members m INDEXED BY members_by_role WHERE m.role = 'member' AND m.account_id < ? ORDER BY m.account_id LIMIT ?",
      AGENT_IDS,
      bound + 1,
    )
    .toArray();
  return {
    accountIds: rows
      .slice(0, bound)
      .filter((r) => r.kept === 0)
      .map((r) => r.accountId),
    keep: rows
      .slice(0, bound)
      .filter((r) => r.kept !== 0)
      .map((r) => r.accountId),
    more: rows.length > bound,
  };
}

/** A repository that isn't public. */
type Closed = { readonly repoId: number; readonly name: string };

/**
 * The repositories of `ownerId`'s that aren't public (`closed`), by name, and which of them each of `accountIds` has
 * without the base role, from a collaborator row of theirs or a team. Undefined where there are more than `bound` repositories,
 * since it's each person against each of them, or more than `roles` rows to read of what these people and their teams
 * were given: those that stand no more, or are kept for a deleted repository, are read too, so they count.
 */
function selectBaseLosses(
  sql: SqlStorage,
  ownerId: number,
  accountIds: readonly number[],
  bound: number,
  roles: number,
):
  | {
      readonly closed: readonly Closed[];
      readonly kept: ReadonlyMap<number, ReadonlySet<number>>;
    }
  | undefined {
  const repos = sql
    .exec<Closed & { readonly visibility: string }>(
      "SELECT repo_id AS repoId, name, visibility FROM repos WHERE owner_id = ? ORDER BY name_lc, repo_id LIMIT ?",
      ownerId,
      bound + 1,
    )
    .toArray();
  if (repos.length > bound) return undefined;
  const closed = repos.filter((r) => r.visibility !== "public");
  const kept = new Map(accountIds.map((id) => [id, new Set<number>()]));
  if (closed.length > 0) {
    const people = JSON.stringify(accountIds);
    // Whether a row stands is asked of each in turn, not in a WHERE, so that LIMIT counts every one read.
    const direct = sql
      .exec<{
        readonly accountId: number;
        readonly repoId: number;
        readonly holds: number;
      }>(
        "SELECT a.account_id AS accountId, a.repo_id AS repoId, " +
          stands("a") +
          " AS holds FROM json_each(?) p CROSS JOIN access a INDEXED BY access_account ON a.account_id = p.value LIMIT ?",
        people,
        roles + 1,
      )
      .toArray();
    let left = roles - direct.length;
    if (left < 0) return undefined;
    for (const { accountId, repoId, holds } of direct)
      if (holds !== 0) kept.get(accountId)?.add(repoId);
    const everyPlace = sql
      .exec<{
        readonly accountId: number;
        readonly teamId: number;
        readonly holds: number;
      }>(
        "SELECT tm.account_id AS accountId, tm.team_id AS teamId, " +
          placeStands("tm") +
          " AS holds FROM json_each(?) p CROSS JOIN team_members tm INDEXED BY team_members_account " +
          "ON tm.account_id = p.value LIMIT ?",
        people,
        left + 1,
      )
      .toArray();
    left -= everyPlace.length;
    if (left < 0) return undefined;
    const places = everyPlace.filter((x) => x.holds !== 0);
    // Each team's grants once, however many of these people are in it.
    const grants = sql
      .exec<{ readonly teamId: number; readonly repoId: number }>(
        "SELECT g.team_id AS teamId, g.repo_id AS repoId FROM json_each(?) t CROSS JOIN team_grants g ON g.team_id = t.value LIMIT ?",
        JSON.stringify([...new Set(places.map((x) => x.teamId))]),
        left + 1,
      )
      .toArray();
    if (grants.length > left) return undefined;
    const given = new Map<number, number[]>();
    for (const { teamId, repoId } of grants) {
      const theirs = given.get(teamId);
      if (theirs === undefined) given.set(teamId, [repoId]);
      else theirs.push(repoId);
    }
    for (const { accountId, teamId } of places)
      for (const repoId of given.get(teamId) ?? [])
        kept.get(accountId)?.add(repoId);
  }
  return { closed, kept };
}

/**
 * The agents with a role of their own on any of `repoIds`, and on which: a collaborator row or "all of" (agentRank says
 * which decides). Not who each acts for, which isn't always kept here. The retired and the revoked are left out, as far
 * as this Tenant has heard. Undefined where there are more than `bound` rows to read.
 */
function selectAgentsOn(
  sql: SqlStorage,
  repoIds: readonly number[],
  bound: number,
): ReadonlyMap<number, ReadonlySet<number>> | undefined {
  // A person's own agent may have no account row here, and is then taken to be at work.
  const live = "(c.retired_at IS NULL AND c.revoked_at IS NULL) AS live";
  const direct = sql
    .exec<{
      readonly agentId: number;
      readonly repoId: number;
      readonly rank: number;
      readonly live: number;
    }>(
      "SELECT a.account_id AS agentId, a.repo_id AS repoId, " +
        accessRank("a") +
        " AS rank, " +
        live +
        " FROM json_each(?) l CROSS JOIN repos r ON r.repo_id = l.value CROSS JOIN access a ON a.repo_id = r.repo_id " +
        "AND a.account_id >= ? LEFT JOIN accounts c ON c.account_id = a.account_id LIMIT ?",
      JSON.stringify(repoIds),
      AGENT_IDS,
      bound + 1,
    )
    .toArray();
  let left = bound - direct.length;
  if (left < 0) return undefined;
  const on = new Map<number, Set<number>>();
  // Where a row of its own, or being kept out, decides in place of "all of".
  const decided = new Map<number, Set<number>>();
  const add = (
    to: Map<number, Set<number>>,
    agentId: number,
    repoId: number,
  ): void => {
    const theirs = to.get(agentId);
    if (theirs === undefined) to.set(agentId, new Set([repoId]));
    else theirs.add(repoId);
  };
  for (const { agentId, repoId, rank, live: works } of direct) {
    add(decided, agentId, repoId);
    if (works !== 0 && rank > 0) add(on, agentId, repoId);
  }
  // `r` as no repository: only the marks on every one count (allRank).
  const everywhere = sql
    .exec<{
      readonly agentId: number;
      readonly rank: number;
      readonly live: number;
    }>(
      "SELECT al.account_id AS agentId, " +
        allRank("al") +
        " AS rank, " +
        live +
        " FROM (SELECT 0 AS repo_id) r CROSS JOIN agent_all al LEFT JOIN accounts c ON c.account_id = al.account_id LIMIT ?",
      left + 1,
    )
    .toArray();
  left -= everywhere.length;
  if (left < 0) return undefined;
  const out = sql
    .exec<{ readonly agentId: number; readonly repoId: number }>(
      "SELECT so.account_id AS agentId, so.repo_id AS repoId FROM json_each(?) l CROSS JOIN shut_out so ON so.repo_id = l.value LIMIT ?",
      JSON.stringify(repoIds),
      left + 1,
    )
    .toArray();
  if (out.length > left) return undefined;
  for (const { agentId, repoId } of out) add(decided, agentId, repoId);
  for (const { agentId, rank, live: works } of everywhere) {
    if (works === 0 || rank === 0) continue;
    for (const repoId of repoIds)
      if (decided.get(agentId)?.has(repoId) !== true) add(on, agentId, repoId);
  }
  return on;
}

function putBase(sql: SqlStorage, role: Reach.Role | null): Reach.Role | null {
  return sql
    .exec<{ readonly role: Reach.Role | null }>(
      "INSERT INTO base (id, role) VALUES (1, ?) " +
        "ON CONFLICT (id) DO UPDATE SET role = excluded.role RETURNING role",
      role,
    )
    .one().role;
}

// ---- teams ----

type TeamRow = {
  readonly teamId: number;
  readonly slug: string;
  readonly name: string;
  /** Its members, kept by triggers on team_members (reach 0003). */
  readonly members: number;
};

const TEAM_COLUMNS = "team_id AS teamId, slug, name, members";

/** Ids each organization has for its teams. */
const TEAM_IDS = 1_000_000;

/**
 * A new team of organization `orgId`'s. Its id is the organization's own range and the next number
 * team_ids hands out, so it's never used twice, here or by any other organization. Repositories keep
 * these ids (who may skip a rule, whom an approval counts for), and a repository can move to another
 * owner: a number every organization counted from 1 would then name a team nobody chose. It's the
 * id the API shows.
 */
function insertTeam(
  sql: SqlStorage,
  orgId: number,
  slug: string,
  name: string,
): TeamRow {
  const { last } = sql
    .exec<{ readonly last: number }>(
      "UPDATE team_ids SET last = last + 1 WHERE k = 0 RETURNING last",
    )
    .one();
  return sql
    .exec<TeamRow>(
      "INSERT INTO teams (team_id, slug, name) VALUES (?, ?, ?) RETURNING " +
        TEAM_COLUMNS,
      orgId * TEAM_IDS + last,
      slug,
      name,
    )
    .one();
}

/** A team's slug and name changed; undefined when there's no such team. */
function putTeam(
  sql: SqlStorage,
  teamId: number,
  slug: string,
  name: string,
): TeamRow | undefined {
  return sql
    .exec<TeamRow>(
      "UPDATE teams SET slug = ?, name = ? WHERE team_id = ? RETURNING " +
        TEAM_COLUMNS,
      slug,
      name,
      teamId,
    )
    .toArray()[0];
}

function selectTeam(sql: SqlStorage, teamId: number): TeamRow | undefined {
  return sql
    .exec<TeamRow>(
      "SELECT " + TEAM_COLUMNS + " FROM teams WHERE team_id = ?",
      teamId,
    )
    .toArray()[0];
}

function selectTeamBySlug(sql: SqlStorage, slug: string): TeamRow | undefined {
  return sql
    .exec<TeamRow>(
      "SELECT " + TEAM_COLUMNS + " FROM teams WHERE slug = ?",
      slug,
    )
    .toArray()[0];
}

/** Of `slugs` (≤ 100; the caller bounds them), the teams this org has, by slug. */
type TeamNamed = {
  readonly slug: string;
  readonly teamId: number;
  readonly name: string;
};

function teamsBySlugs(sql: SqlStorage, slugs: readonly string[]): TeamNamed[] {
  if (slugs.length === 0) return [];
  return sql
    .exec<TeamNamed>(
      "SELECT slug, team_id AS teamId, name FROM teams WHERE slug IN (" +
        slugs.map(() => "?").join(", ") +
        ") ORDER BY slug",
      ...slugs,
    )
    .toArray();
}

/** The teams among `ids` this org has, by the primary key. */
function teamsByIds(sql: SqlStorage, ids: readonly number[]): TeamNamed[] {
  if (ids.length === 0) return [];
  return sql
    .exec<TeamNamed>(
      "SELECT slug, team_id AS teamId, name FROM teams WHERE team_id IN (" +
        ids.map(() => "?").join(", ") +
        ") ORDER BY slug",
      ...ids,
    )
    .toArray();
}

/**
 * Remove a team: its row, and a note in teams_gone that its memberships and grants are still to go
 * (reach/team-gone), with the act that removed it (`cause`). Every reader refuses them from here on
 * (placeStands), so this costs the same however many it has. Undefined when there's no such team.
 */
function removeTeam(
  sql: SqlStorage,
  teamId: number,
  cause: AuditCause | null,
): TeamRow | undefined {
  const gone = sql
    .exec<TeamRow>(
      "DELETE FROM teams WHERE team_id = ? RETURNING " + TEAM_COLUMNS,
      teamId,
    )
    .toArray()[0];
  if (gone !== undefined)
    sql.exec(
      "INSERT INTO teams_gone (team_id, cause) VALUES (?, ?)",
      teamId,
      cause === null ? null : JSON.stringify(cause),
    );
  return gone;
}

/** A team removed whose memberships and grants are still going, and the act that removed it. */
type TeamGone = {
  readonly teamId: number;
  readonly cause: AuditCause | null;
};

/** The removed team with the smallest id whose rows are still going, if any. */
function oldestTeamGone(sql: SqlStorage): TeamGone | undefined {
  const row = sql
    .exec<{ readonly teamId: number; readonly cause: string | null }>(
      "SELECT team_id AS teamId, cause FROM teams_gone ORDER BY team_id LIMIT 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        teamId: row.teamId,
        cause: row.cause === null ? null : parseCause(JSON.parse(row.cause)),
      };
}

/**
 * Up to `limit` of a removed team's rows, its memberships first and then its grants: a seek of each
 * table's team index (team_members' key starts with the team; team_grants_team). Memberships go first,
 * so a grant's delete trigger (views 0016) finds no members left to read. How many went.
 */
function removeGoneTeamRows(
  sql: SqlStorage,
  teamId: number,
  limit: number,
): number {
  const members = sql
    .exec(
      "DELETE FROM team_members WHERE team_id = ?1 AND account_id IN " +
        "(SELECT account_id FROM team_members WHERE team_id = ?1 ORDER BY account_id LIMIT ?2) " +
        "RETURNING account_id",
      teamId,
      limit,
    )
    .toArray().length;
  if (members >= limit) return members;
  const grants = sql
    .exec(
      "DELETE FROM team_grants WHERE team_id = ?1 AND repo_id IN " +
        "(SELECT repo_id FROM team_grants WHERE team_id = ?1 LIMIT ?2) RETURNING repo_id",
      teamId,
      limit - members,
    )
    .toArray().length;
  return members + grants;
}

/** A removed team's rows are all gone. */
function deleteTeamGone(sql: SqlStorage, teamId: number): void {
  sql.exec("DELETE FROM teams_gone WHERE team_id = ?", teamId);
}

/** Whether any removed team's rows are still going. */
function teamsGoing(sql: SqlStorage): boolean {
  return sql.exec("SELECT 1 FROM teams_gone LIMIT 1").toArray().length > 0;
}

/**
 * Up to `limit` of a person's team places that the mark of their leaving at `at` took (added by then),
 * deleted: one range of team_members_added, which leaves any place given since. How many went.
 */
function removeLeftPlaces(
  sql: SqlStorage,
  accountId: number,
  at: number,
  limit: number,
): number {
  return sql
    .exec(
      "DELETE FROM team_members WHERE account_id = ?1 AND team_id IN " +
        "(SELECT team_id FROM team_members WHERE account_id = ?1 AND added_at <= ?2 LIMIT ?3) " +
        "RETURNING team_id",
      accountId,
      at,
      limit,
    )
    .toArray().length;
}

function listTeams(
  sql: SqlStorage,
  after: number,
  limit: number,
  skip = 0,
): TeamRow[] {
  return sql
    .exec<TeamRow>(
      "SELECT " +
        TEAM_COLUMNS +
        " FROM teams WHERE team_id > ? ORDER BY team_id LIMIT ? OFFSET ?",
      after,
      limit,
      skip,
    )
    .toArray();
}

/** A page of the org's teams by slug, after `after`. */
function listTeamsBySlug(
  sql: SqlStorage,
  after: string,
  limit: number,
): TeamRow[] {
  return sql
    .exec<TeamRow>(
      "SELECT " +
        TEAM_COLUMNS +
        " FROM teams WHERE slug > ? ORDER BY slug LIMIT ?",
      after,
      limit,
    )
    .toArray();
}

/**
 * Add an account to a team, only while it's a member, as `role`, its place given at `at` (the clock
 * rows and marks share, AccessSetSql.timeAfterMarks); on one there already, `role` sets its role, and
 * none leaves it as it was (the no-op update makes RETURNING answer for it), keeping when it was given.
 * A place there that a leaving mark took (someone who left and was added back before the cascade got to
 * it) goes first, so the new one is given now and the cascade leaves it. The role it has now; undefined
 * only when refused.
 */
function putTeamMember(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
  role: Reach.TeamRole | null,
  at: number,
): Reach.TeamRole | undefined {
  sql
    .exec(
      "DELETE FROM team_members WHERE team_id = ? AND account_id = ? AND NOT " +
        placeKept("team_members") +
        " RETURNING team_id",
      teamId,
      accountId,
    )
    .toArray();
  const placed = sql
    .exec<{ readonly role: Reach.TeamRole }>(
      "INSERT INTO team_members (team_id, account_id, role, added_at) " +
        "SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM members WHERE account_id = ?) " +
        "ON CONFLICT (team_id, account_id) DO UPDATE SET role = COALESCE(?, role) " +
        "RETURNING role",
      teamId,
      accountId,
      role ?? "member",
      at,
      accountId,
      role,
    )
    .toArray()[0]?.role;
  if (placed !== undefined) raiseRanks(sql, teamId, accountId, null);
  return placed;
}

/** Rows team_ranks takes in the act that adds a place or a grant; the queue does the rest (TeamRanksOps). */
const RANKS_AT_ONCE = 50;

/**
 * What a place (`accountId`) or a grant (`repoId`) just given adds to team_ranks, its first
 * RANKS_AT_ONCE rows written in its act, so a team of that size gives what it gives at once: the
 * team's grants by repository for a place, its people by id for a grant. A row is only raised, never
 * lowered: a grant that drops is the queue's, and reads work it out meanwhile. The rest follows from
 * reach/team-ranks, which walks the same change from the start.
 */
function raiseRanks(
  sql: SqlStorage,
  teamId: number,
  accountId: number | null,
  repoId: number | null,
): void {
  const upsert =
    " ON CONFLICT (account_id, repo_id) DO UPDATE SET rank = excluded.rank, team_id = excluded.team_id" +
    " WHERE excluded.rank > team_ranks.rank";
  if (accountId !== null) {
    if (isAgentId(accountId)) return;
    sql.exec(
      "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) SELECT ?, g.repo_id, " +
        roleRank("g.role") +
        ", g.team_id FROM team_grants g INDEXED BY team_grants_team WHERE g.team_id = ? " +
        "ORDER BY g.repo_id LIMIT ?" +
        upsert,
      accountId,
      teamId,
      RANKS_AT_ONCE,
    );
  } else if (repoId !== null)
    sql.exec(
      "INSERT INTO team_ranks (account_id, repo_id, rank, team_id) SELECT tm.account_id, g.repo_id, " +
        roleRank("g.role") +
        ", g.team_id FROM team_grants g JOIN team_members tm ON tm.team_id = g.team_id " +
        "WHERE g.repo_id = ? AND g.team_id = ? AND tm.account_id < " +
        String(AGENT_IDS) +
        " AND " +
        placeStands("tm") +
        " ORDER BY tm.account_id LIMIT ?" +
        upsert,
      repoId,
      teamId,
      RANKS_AT_ONCE,
    );
}

function removeTeamMember(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM team_members WHERE team_id = ? AND account_id = ? RETURNING team_id",
        teamId,
        accountId,
      )
      .toArray().length > 0
  );
}

/**
 * A team's members from `after`, by id, with their roles; `role` keeps those with it alone. For a team
 * that exists (its callers look first), so only a leaving mark can refuse a place here (placeKept).
 */
function listTeamMembers(
  sql: SqlStorage,
  teamId: number,
  after: number,
  limit: number,
  skip = 0,
  role: Reach.TeamRole | null = null,
): Reach.TeamMember[] {
  return sql
    .exec<Reach.TeamMember>(
      "SELECT tm.account_id AS accountId, tm.role AS role FROM team_members tm " +
        "WHERE tm.team_id = ? AND tm.account_id > ? AND (? IS NULL OR tm.role = ?) AND " +
        placeKept("tm") +
        " ORDER BY tm.account_id LIMIT ? OFFSET ?",
      teamId,
      after,
      role,
      role,
      limit,
      skip,
    )
    .toArray();
}

/** `accountId`'s role on team `teamId`; undefined when it isn't on it, or the team or the place is going. */
function selectTeamMemberRole(
  sql: SqlStorage,
  teamId: number,
  accountId: number,
): Reach.TeamRole | undefined {
  return sql
    .exec<{ readonly role: Reach.TeamRole }>(
      "SELECT tm.role AS role FROM team_members tm WHERE tm.team_id = ? AND tm.account_id = ? AND " +
        placeStands("tm"),
      teamId,
      accountId,
    )
    .toArray()[0]?.role;
}

/**
 * Whether `slug` is or was another team's than `teamId`, as the audit log's names keep every slug
 * each team has had (reach 0016): a CODEOWNERS line, or anything else written by slug, may still
 * name it.
 */
function slugWasAnotherTeams(
  sql: SqlStorage,
  slug: string,
  teamId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM audit_names WHERE kind = 'team' AND name = ? AND id <> ? LIMIT 1",
        slug,
        // Its ids are text, as audit-sql's names hold them.
        String(teamId),
      )
      .toArray().length > 0
  );
}

function putTeamGrant(
  sql: SqlStorage,
  repoId: number,
  teamId: number,
  role: Reach.Role,
): void {
  sql
    .exec(
      "INSERT INTO team_grants (repo_id, team_id, role) VALUES (?, ?, ?) " +
        "ON CONFLICT (repo_id, team_id) DO UPDATE SET role = excluded.role RETURNING role",
      repoId,
      teamId,
      role,
    )
    .one();
  raiseRanks(sql, teamId, null, repoId);
}

/** A team's role on a repository; undefined when it has no grant there. */
function selectTeamGrant(
  sql: SqlStorage,
  repoId: number,
  teamId: number,
): Reach.Role | undefined {
  return sql
    .exec<{ role: Reach.Role }>(
      "SELECT role FROM team_grants WHERE repo_id = ? AND team_id = ?",
      repoId,
      teamId,
    )
    .toArray()[0]?.role;
}

function removeTeamGrant(
  sql: SqlStorage,
  repoId: number,
  teamId: number,
): boolean {
  return (
    sql
      .exec(
        "DELETE FROM team_grants WHERE repo_id = ? AND team_id = ? RETURNING role",
        repoId,
        teamId,
      )
      .toArray().length > 0
  );
}

/** The teams granted a repository (a repository has few; bounded by the org's teams). */
function repoTeams(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
  skip = 0,
): (TeamRow & { readonly role: Reach.Role })[] {
  return sql
    .exec<TeamRow & { readonly role: Reach.Role }>(
      "SELECT t.team_id AS teamId, t.slug AS slug, t.name AS name, t.members AS members, " +
        "g.role AS role " +
        "FROM team_grants g JOIN teams t ON t.team_id = g.team_id " +
        "WHERE g.repo_id = ? AND g.team_id > ? ORDER BY g.team_id LIMIT ? OFFSET ?",
      repoId,
      after,
      limit,
      skip,
    )
    .toArray();
}

/** How many repositories a team opens, counted to `most`: those teamRepos lists, so not a deleted one, which keeps its grants. */
function countTeamRepos(sql: SqlStorage, teamId: number, most: number): number {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM team_grants g JOIN repos r ON r.repo_id = g.repo_id " +
          "WHERE g.team_id = ? LIMIT ?)",
        teamId,
        most,
      )
      .toArray()[0]?.n ?? 0
  );
}

/**
 * A team's repositories, by id, with the facts the directory aspect keeps for each (team_grants by
 * its team index, each repository by its key): a grant whose repository isn't listed here is left
 * out, as it reaches nothing.
 */
function teamRepos(
  sql: SqlStorage,
  teamId: number,
  after: number,
  limit: number,
  skip = 0,
): Reach.TeamRepo[] {
  return sql
    .exec<Reach.TeamRepo>(
      "SELECT r.repo_id AS repoId, r.name AS name, r.visibility AS visibility, " +
        "r.description AS description, r.default_branch AS defaultBranch, " +
        "r.created_at AS createdAt, r.updated_at AS updatedAt, r.pushed_at AS pushedAt, " +
        "g.role AS role FROM team_grants g JOIN repos r ON r.repo_id = g.repo_id " +
        "WHERE g.team_id = ? AND g.repo_id > ? ORDER BY g.repo_id LIMIT ? OFFSET ?",
      teamId,
      after,
      limit,
      skip,
    )
    .toArray();
}

/**
 * Which of `teams` the account is in here, of teams that exist: a Project's teams, asked by its
 * standing call (tenant-projects-ops.ts standingWith). Bounded by `teams`, so exact however many
 * teams the account is in. A place a withdrawal has marked, or a team being taken away, doesn't stand.
 */
function teamsAmong(
  sql: SqlStorage,
  accountId: number,
  teams: readonly number[],
): number[] {
  return sql
    .exec<{ readonly teamId: number }>(
      "SELECT tm.team_id AS teamId FROM team_members tm JOIN teams t ON t.team_id = tm.team_id" +
        " WHERE tm.account_id = ? AND tm.team_id IN (SELECT value FROM json_each(?)) AND " +
        placeStands("tm"),
      accountId,
      JSON.stringify(teams),
    )
    .toArray()
    .map((r) => r.teamId);
}

/** The teams the account is in here, as teamsAmong has it, with none named: at most 100. */
function teamsStanding(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ readonly teamId: number }>(
      "SELECT tm.team_id AS teamId FROM team_members tm JOIN teams t ON t.team_id = tm.team_id" +
        " WHERE tm.account_id = ? AND " +
        placeStands("tm") +
        " LIMIT 100",
      accountId,
    )
    .toArray()
    .map((r) => r.teamId);
}

/** The account's teams in this org (for protection's team bypass); empty for a non-member. */
function teamsOf(sql: SqlStorage, accountId: number): number[] {
  return sql
    .exec<{ readonly teamId: number }>(
      "SELECT tm.team_id AS teamId FROM team_members tm WHERE tm.account_id = ? AND " +
        placeStands("tm") +
        " ORDER BY tm.team_id LIMIT 100",
      accountId,
    )
    .toArray()
    .map((r) => r.teamId);
}

/**
 * Whether the owner term of the rule can rank any repository here for the account: it owns one, or
 * owns an agent that does. An owner's agent gets nothing from ownership. Bounded by the
 * account's own agents.
 */
function ownsHere(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec<{ readonly owns: number }>(
        "SELECT (EXISTS (SELECT 1 FROM repos WHERE owner_id = ?)" +
          " OR EXISTS (SELECT 1 FROM accounts bo" +
          " JOIN accounts bu ON bu.account_id = bo.owner_id AND bu.kind = 'User'" +
          " JOIN repos r ON r.owner_id = bo.account_id" +
          " WHERE bo.owner_id = ? AND bo.kind = 'Bot')) AS owns",
        accountId,
        accountId,
      )
      .one().owns === 1
  );
}

// ---- direct grants ----

type AccessRow = {
  readonly repoId: number;
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly refs: string | null;
  readonly paths: string | null;
  /** The person who brought their own agent here, writing and not administering (githost#648); else null. */
  readonly broughtBy: number | null;
};

const ACCESS_COLUMNS =
  "repo_id AS repoId, account_id AS accountId, role, refs, paths, brought_by AS broughtBy";

/**
 * `giverRoot`: where an agent gave it, the first agent of its tree (the one a person made); else null.
 * `givenAt`: past every live mark (timeAfterMarks), so one of their leaving never takes what's given since.
 * `broughtBy`: the person who brought their own agent here, writing and not administering (githost#648), who
 * lifts a removal by its own side and never an administrator's (githost#898); null for anyone else's role, which
 * lifts either.
 */
function putAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  grant: Reach.GrantPut,
  givenAt: number,
  giverRoot: number | null = null,
  broughtBy: number | null = null,
): AccessRow {
  sql
    .exec(
      "DELETE FROM shut_out WHERE repo_id = ? AND account_id = ? AND by_own >= ? RETURNING repo_id",
      repoId,
      accountId,
      broughtBy === null ? 0 : 1,
    )
    .toArray();
  return sql
    .exec<AccessRow>(
      "INSERT INTO access (repo_id, account_id, role, refs, paths, given_at, giver_root, brought_by) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (repo_id, account_id) DO UPDATE SET role = excluded.role, " +
        "refs = excluded.refs, paths = excluded.paths, given_at = excluded.given_at, giver_root = excluded.giver_root, " +
        "brought_by = excluded.brought_by RETURNING " +
        ACCESS_COLUMNS,
      repoId,
      accountId,
      grant.role,
      grant.refs === null ? null : JSON.stringify(grant.refs),
      grant.paths === null ? null : JSON.stringify(grant.paths),
      givenAt,
      giverRoot,
      broughtBy,
    )
    .one();
}

/** Most agents one person brings to one repository (githost#648): past it, an administrator gives the role. */
const MAX_BROUGHT = 20;

/** How many agents `personId` brought to the repository, other than `agentId`: by access_brought. */
function broughtElse(
  sql: SqlStorage,
  repoId: number,
  personId: number,
  agentId: number,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT count(*) AS n FROM access INDEXED BY access_brought WHERE brought_by = ? AND repo_id = ? AND account_id <> ?",
      personId,
      repoId,
      agentId,
    )
    .one().n;
}

/** The organization's choice on writers bringing their own agents (githost#648); no row: yes. */
interface WritersBring {
  readonly allowed: boolean;
  /** The Tenant's clock at its latest "no", or null when it never said no. */
  readonly noAt: number | null;
  /** The act that said no, while its removals are still going. */
  readonly cause: AuditCause | null;
}

function selectWritersBring(sql: SqlStorage): WritersBring {
  const row = sql
    .exec<{
      readonly allowed: number;
      readonly noAt: number | null;
      readonly cause: string | null;
    }>("SELECT allowed, no_at AS noAt, cause FROM writers_bring WHERE one = 1")
    .toArray()[0];
  if (row === undefined) return { allowed: true, noAt: null, cause: null };
  return {
    allowed: row.allowed === 1,
    noAt: row.noAt,
    cause: row.cause === null ? null : parseCause(JSON.parse(row.cause)),
  };
}

/** The choice written: a "no" stamps `noAt` (the Tenant's clock) and keeps its act's cause; a "yes" keeps both. */
function putWritersBring(
  sql: SqlStorage,
  allowed: boolean,
  noAt: number | null,
  cause: AuditCause | null,
): void {
  sql
    .exec(
      "INSERT INTO writers_bring (one, allowed, no_at, cause) VALUES (1, ?, ?, ?) ON CONFLICT (one) DO UPDATE SET " +
        "allowed = excluded.allowed, no_at = COALESCE(excluded.no_at, writers_bring.no_at), " +
        "cause = COALESCE(excluded.cause, writers_bring.cause) RETURNING one",
      allowed ? 1 : 0,
      noAt,
      cause === null ? null : JSON.stringify(cause),
    )
    .toArray();
}

/** The removals after a "no" are done: nothing is left for them to follow from. */
function clearWritersBringCause(sql: SqlStorage): void {
  sql.exec("UPDATE writers_bring SET cause = NULL WHERE one = 1").toArray();
}

/** A brought row a "no" ended, still to be removed. */
type BroughtEnded = {
  readonly repoId: number;
  readonly accountId: number;
  readonly role: Reach.Role;
};

/**
 * Up to `limit` brought rows on repositories that aren't public that the organization's no ended
 * (BROUGHT_ENDED_BY), by access_brought.
 */
function selectBroughtEnded(sql: SqlStorage, limit: number): BroughtEnded[] {
  return sql
    .exec<BroughtEnded>(
      "SELECT a.repo_id AS repoId, a.account_id AS accountId, a.role FROM access a INDEXED BY access_brought " +
        "JOIN repos r ON r.repo_id = a.repo_id WHERE a.brought_by IS NOT NULL AND a.given_at <= " +
        BROUGHT_ENDED_BY +
        " AND r.visibility <> 'public' LIMIT ?",
      limit,
    )
    .toArray();
}

/**
 * How many agents people brought to repositories that aren't public, whose, and if past `bound`, that it's more.
 * Each person's agents by id too, so an owner's page can name them where they're few.
 */
interface BroughtCount {
  readonly count: number;
  readonly more: boolean;
  readonly people: readonly {
    readonly accountId: number;
    readonly agents: number;
    readonly agentIds: readonly number[];
  }[];
}

function countBrought(sql: SqlStorage, bound: number): BroughtCount {
  const rows = sql
    .exec<{ readonly personId: number; readonly agentId: number }>(
      "SELECT a.brought_by AS personId, a.account_id AS agentId FROM access a INDEXED BY access_brought " +
        "JOIN repos r ON r.repo_id = a.repo_id WHERE a.brought_by IS NOT NULL AND r.visibility <> 'public' " +
        // Those a no already ended, waiting for the queue to remove them, aren't brought any more.
        "AND a.given_at > " +
        BROUGHT_ENDED_BY +
        " LIMIT ?",
      bound + 1,
    )
    .toArray();
  const more = rows.length > bound;
  const kept = rows.slice(0, bound);
  const agents = new Map<number, Set<number>>();
  for (const r of kept) {
    const theirs = agents.get(r.personId) ?? new Set<number>();
    theirs.add(r.agentId);
    agents.set(r.personId, theirs);
  }
  return {
    count: new Set(kept.map((r) => r.agentId)).size,
    more,
    people: [...agents]
      .map(([accountId, set]) => ({
        accountId,
        agents: set.size,
        agentIds: [...set].toSorted((x, y) => x - y),
      }))
      .toSorted((x, y) =>
        y.agents !== x.agents ? y.agents - x.agents : x.accountId - y.accountId,
      ),
  };
}

/** The agents `personId` brought to the repository (githost#648): at most MAX_BROUGHT, by construction. */
function selectBroughtBy(
  sql: SqlStorage,
  repoId: number,
  personId: number,
): { readonly agentId: number; readonly role: Reach.Role }[] {
  return sql
    .exec<{ readonly agentId: number; readonly role: Reach.Role }>(
      "SELECT account_id AS agentId, role FROM access INDEXED BY access_brought WHERE brought_by = ? AND repo_id = ? LIMIT ?",
      personId,
      repoId,
      MAX_BROUGHT,
    )
    .toArray();
}

/** Whether `personId` brought any agent to the repository (githost#648). */
function hasBrought(
  sql: SqlStorage,
  repoId: number,
  personId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM access INDEXED BY access_brought WHERE brought_by = ? AND repo_id = ? LIMIT 1",
        personId,
        repoId,
      )
      .toArray().length > 0
  );
}

/** Whether `accountId`'s row on the repository is one its person brought (githost#648). */
function isBrought(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 AS found FROM access WHERE repo_id = ? AND account_id = ? AND brought_by IS NOT NULL",
        repoId,
        accountId,
      )
      .toArray().length > 0
  );
}

function removeAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): AccessRow | undefined {
  return sql
    .exec<AccessRow>(
      "DELETE FROM access WHERE repo_id = ? AND account_id = ? RETURNING " +
        ACCESS_COLUMNS,
      repoId,
      accountId,
    )
    .toArray()[0];
}

/** Where a window of `size` repositories by id after `after` ends: its last id, or null when fewer remain. */
function repoWindowEnd(
  sql: SqlStorage,
  after: number,
  size: number,
): number | null {
  return (
    sql
      .exec<{ readonly repoId: number }>(
        "SELECT repo_id AS repoId FROM repos WHERE repo_id > ? ORDER BY repo_id LIMIT 1 OFFSET ?",
        after,
        size - 1,
      )
      .toArray()[0]?.repoId ?? null
  );
}

/**
 * The repositories in (after, through] an account holds a role on by its own standing (a public one
 * isn't its), by id, at most `limit`, each with the role it acts with: the lowest over it and each
 * link of its chain, as GET /reach/role ranks them. `seen` (a viewer's lowestRank; null: no
 * filter) keeps only the repositories it ranks above 0, and `only` (null: no filter) those it names,
 * in the same read.
 */
function rankedRepos(
  sql: SqlStorage,
  accountId: number,
  chain: readonly number[],
  seen: RankSql | null,
  only: readonly number[] | null,
  after: number,
  through: number | null,
  limit: number,
): { readonly repoId: number; readonly rank: number }[] {
  // What it's given here (its own rows), and the role it acts with (its person's cap too).
  const own = lowestRank([accountId], { public: false, direct: true });
  const acts = lowestRank([accountId, ...chain], {
    public: true,
    direct: true,
  });
  return sql
    .exec<{ readonly repoId: number; readonly rank: number }>(
      "SELECT repoId, rank FROM (SELECT r.repo_id AS repoId, " +
        acts.sql +
        " AS rank, " +
        own.sql +
        " AS own FROM repos r WHERE r.repo_id > ?" +
        (through === null ? "" : " AND r.repo_id <= ?") +
        (seen === null ? "" : " AND " + seen.sql + " > 0") +
        (only === null
          ? ""
          : " AND r.repo_id IN (SELECT value FROM json_each(?))") +
        ") WHERE own > 0 ORDER BY repoId LIMIT ?",
      ...acts.args,
      ...own.args,
      after,
      ...(through === null ? [] : [through]),
      ...(seen === null ? [] : seen.args),
      ...(only === null ? [] : [JSON.stringify(only)]),
      limit,
    )
    .toArray();
}

/** The home of an agent this Tenant holds no account row for, as recorded when it was granted. */
function selectAgentHome(sql: SqlStorage, accountId: number): number | null {
  return (
    sql
      .exec<{ readonly homeId: number }>(
        "SELECT home_id AS homeId FROM agent_homes WHERE account_id = ?",
        accountId,
      )
      .toArray()[0]?.homeId ?? null
  );
}

function putAgentHome(
  sql: SqlStorage,
  accountId: number,
  homeId: number,
): void {
  sql
    .exec(
      "INSERT INTO agent_homes (account_id, home_id) VALUES (?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET home_id = excluded.home_id RETURNING account_id",
      accountId,
      homeId,
    )
    .toArray();
}

/** A repository's direct grantees and their roles, for telling their homes it's gone. */
function repoGrants(
  sql: SqlStorage,
  repoId: number,
): { readonly accountId: number; readonly role: Reach.Role }[] {
  return sql
    .exec<{ readonly accountId: number; readonly role: Reach.Role }>(
      "SELECT account_id AS accountId, role FROM access WHERE repo_id = ?",
      repoId,
    )
    .toArray();
}

/** The accounts known here for a membership, a grant or being the owner's own, by id past `after` (`logins`). */
function standingAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT account_id AS id FROM logins WHERE account_id > ? ORDER BY account_id LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/** Whether the account holds any direct grant here, or an agent "all of" it. */
function hasAccess(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec<{ readonly any: number }>(
        "SELECT EXISTS (SELECT 1 FROM access a WHERE a.account_id = ? AND " +
          stands("a") +
          ")" +
          " OR EXISTS (SELECT 1 FROM agent_all WHERE account_id = ?) AS any",
        accountId,
        accountId,
      )
      .one().any === 1
  );
}

/**
 * Up to `limit` of the account's direct grants on repositories that aren't listed: deleted ones, whose rows wait
 * for a restore (DirectorySql.unlistRepo).
 */
function selectDeletedAccess(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): { readonly repoId: number; readonly role: Reach.Role }[] {
  return sql
    .exec<{ readonly repoId: number; readonly role: Reach.Role }>(
      "SELECT a.repo_id AS repoId, a.role FROM access a WHERE a.account_id = ? AND " +
        "NOT EXISTS (SELECT 1 FROM repos r WHERE r.repo_id = a.repo_id) ORDER BY a.repo_id LIMIT ?",
      accountId,
      limit,
    )
    .toArray();
}

/** The name of one repository the account holds a direct grant on here; undefined for none. */
function selectAccessName(
  sql: SqlStorage,
  accountId: number,
): string | undefined {
  return sql
    .exec<{ readonly name: string }>(
      "SELECT r.name FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = ? AND " +
        stands("a") +
        " LIMIT 1",
      accountId,
    )
    .toArray()[0]?.name;
}

function selectAccess(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
): AccessRow | undefined {
  return sql
    .exec<AccessRow>(
      "SELECT " +
        ACCESS_COLUMNS +
        " FROM access a WHERE repo_id = ? AND account_id = ? AND " +
        stands("a"),
      repoId,
      accountId,
    )
    .toArray()[0];
}

/** A direct grant as it holds now: `rank` is its role as withdrawal marks leave it (0: withdrawn). */
type HeldAccessRow = AccessRow & {
  readonly giverRoot: number | null;
  readonly rank: number;
};

/**
 * A repository's direct grants after `after` by account id, at most `limit`, each with the rank it holds
 * (accessRank, the rule agentRank counts by): what an export carries rather than the marks.
 */
function listAccess(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): HeldAccessRow[] {
  return sql
    .exec<HeldAccessRow>(
      "SELECT a.repo_id AS repoId, a.account_id AS accountId, a.role, a.refs, a.paths, " +
        "a.giver_root AS giverRoot, " +
        accessRank("a") +
        // `r` names the repository for the withdrawal marks, by id: a deleted one has left `repos`,
        // while its grants stay for an export until it's purged.
        " AS rank FROM access a JOIN (SELECT ? AS repo_id) r ON r.repo_id = a.repo_id" +
        // The equality too, so the planner seeks the access index rather than driving from `r`.
        " WHERE a.repo_id = ? AND a.account_id > ? ORDER BY a.account_id LIMIT ?",
      repoId,
      repoId,
      after,
      limit,
    )
    .toArray();
}

/** An "all of" row as it holds now: `rank` as the marks on every repository here leave it (0: withdrawn). */
type HeldAllRow = {
  readonly accountId: number;
  readonly role: Reach.Role;
  readonly giverRoot: number | null;
  readonly rank: number;
};

/**
 * The limits someone's access to a repository stands at: a live invitation's, which a new one
 * or a grant replaces; else their direct grant's; else none.
 */
function limitsInForce(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  now: number,
): Pick<Reach.GrantPut, "refs" | "paths"> {
  const pending = sql
    .exec<Pick<AccessRow, "refs" | "paths">>(
      "SELECT refs, paths FROM invitations WHERE invitee_id = ? AND kind = 'repo' " +
        "AND repo_id = ? AND expires_at > ?",
      accountId,
      repoId,
      now,
    )
    .toArray()[0];
  const row = pending ?? selectAccess(sql, repoId, accountId);
  return {
    refs: patterns(row?.refs ?? null),
    paths: patterns(row?.paths ?? null),
  };
}

/** A stored JSON list of patterns, or null for every one. */
function patterns(stored: string | null): readonly string[] | null {
  if (stored === null) return null;
  const parsed: unknown = JSON.parse(stored);
  return Array.isArray(parsed)
    ? parsed.filter((p): p is string => typeof p === "string")
    : null;
}

/**
 * The accounts with a fact on a repository, after `after`, by id: the owner and the owner's
 * person (for an agent's repository), the org's members, and direct grantees. Ranked by the caller.
 */
function candidates(
  sql: SqlStorage,
  repoId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly accountId: number }>(
      "SELECT DISTINCT id AS accountId FROM (" +
        "SELECT r.owner_id AS id FROM repos r WHERE r.repo_id = ? " +
        "UNION SELECT bo.owner_id FROM repos r JOIN accounts bo ON bo.account_id = r.owner_id " +
        "AND bo.kind = 'Bot' WHERE r.repo_id = ? AND bo.owner_id IS NOT NULL " +
        "UNION SELECT m.account_id FROM members m JOIN repos r ON r.repo_id = ? " +
        "JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization' " +
        "UNION SELECT a.account_id FROM access a WHERE a.repo_id = ?" +
        ") WHERE id > ? ORDER BY id LIMIT ?",
      repoId,
      repoId,
      repoId,
      repoId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * The people who administer a repository outright, by id, at most `limit`: its owner, the person of an
 * agent that owns it, the owning org's owners, and whoever holds admin here directly (not limited to
 * some branches or paths) or through a team. Never `except`. Each source reads `limit` rows at most.
 * An agent's id is past every person's (isAgentId), so `below` leaves agents out.
 * Five sources is all one statement can join: SQLite here is built to take no more.
 */
function administrators(
  sql: SqlStorage,
  repoId: number,
  ownerId: number,
  except: number | null,
  below: number,
  limit: number,
): number[] {
  const from = (source: string, id: string): string =>
    "SELECT id FROM (SELECT " +
    id +
    " AS id " +
    source +
    " AND " +
    id +
    " < ?2 AND " +
    id +
    " <> ?3 ORDER BY id LIMIT ?4)";
  return sql
    .exec<{ readonly id: number }>(
      [
        from(
          "FROM accounts o WHERE o.account_id = ?5 AND o.kind = 'User'",
          "o.account_id",
        ),
        from(
          "FROM accounts o WHERE o.account_id = ?5 AND o.kind = 'Bot'",
          "o.owner_id",
        ),
        from(
          "FROM members m WHERE m.role = 'owner' AND EXISTS (SELECT 1 FROM accounts o " +
            "WHERE o.account_id = ?5 AND o.kind = 'Organization')",
          "m.account_id",
        ),
        from(
          "FROM access a WHERE a.repo_id = ?1 AND a.role = 'admin' AND a.refs IS NULL AND a.paths IS NULL AND " +
            stands("a"),
          "a.account_id",
        ),
        from(
          "FROM team_grants g JOIN team_members tm ON tm.team_id = g.team_id WHERE g.repo_id = ?1 AND g.role = 'admin' AND " +
            placeStands("tm"),
          "tm.account_id",
        ),
      ].join(" UNION ") + " ORDER BY id LIMIT ?4",
      repoId,
      below,
      except ?? 0,
      limit,
      ownerId,
    )
    .toArray()
    .map((r) => r.id);
}

/** A place in the people order: a login lowered ('' before it's filled), then the account id. */
type LoginKey = { readonly login: string; readonly accountId: number };

const LOGIN_KEY = "(ifnull(l.login_lc, ''), l.account_id)";
/** The same order, for ORDER BY (which takes the terms, not a row value). */
const LOGIN_ORDER = "ifnull(l.login_lc, ''), l.account_id";

/**
 * Where a window of `size` logins after `after` ends: the key of its last row, or null when fewer
 * than `size` remain. A people page reads within one window, so it looks at `size` rows at most.
 */
function loginsWindowEnd(
  sql: SqlStorage,
  after: LoginKey | null,
  size: number,
): LoginKey | null {
  return (
    sql
      .exec<LoginKey>(
        "SELECT ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l" +
          (after === null ? "" : " WHERE " + LOGIN_KEY + " > (?, ?)") +
          " ORDER BY " +
          LOGIN_ORDER +
          " LIMIT 1 OFFSET ?",
        ...(after === null ? [] : [after.login, after.accountId]),
        size - 1,
      )
      .toArray()[0] ?? null
  );
}

/** A login that isn't an agent's. */
const PERSON = "l.account_id < " + String(AGENT_IDS);

/**
 * What gives an agent a role on the repository beside its own collaborator row, as a predicate over a
 * `logins` row `l`: "all of" the owner's repositories (agent_all). A superset, which the caller ranks.
 */
const AGENT_ALL =
  "EXISTS (SELECT 1 FROM agent_all al WHERE al.account_id = l.account_id)";

/**
 * Whether a `logins` row `l` holds a role on the repository that `scope` lists: a direct grant
 * (`outside`: to a non-member), and for `all` also a member the org's rule reaches it with
 * (`members`: every member under a base role, only owners without one, none for a repository no org
 * owns), a member of a team granted it, and an agent AGENT_ALL names.
 */
function peopleWhere(
  repoId: number,
  scope: "all" | "direct" | "outside",
  members: "all" | "owners" | "none",
): { readonly where: string[]; readonly args: (string | number)[] } {
  const direct =
    "EXISTS (SELECT 1 FROM access a WHERE a.repo_id = ? AND a.account_id = l.account_id AND " +
    stands("a") +
    ")";
  const terms: string[] = [
    scope === "outside"
      ? direct +
        " AND NOT EXISTS (SELECT 1 FROM members m WHERE m.account_id = l.account_id)"
      : direct,
  ];
  const args: (string | number)[] = [repoId];
  if (scope === "all") {
    // Never outside, nor on a trimmed page. Membership and teams give an agent nothing (agentRank), so
    // they make only people candidates.
    terms.push(AGENT_ALL);
    if (members !== "none")
      terms.push(
        PERSON +
          " AND EXISTS (SELECT 1 FROM members m WHERE m.account_id = l.account_id" +
          (members === "owners" ? " AND m.role = 'owner'" : "") +
          ")",
      );
    terms.push(
      PERSON +
        " AND EXISTS (SELECT 1 FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id " +
        "AND g.repo_id = ? WHERE tm.account_id = l.account_id AND " +
        placeStands("tm") +
        ")",
    );
    args.push(repoId);
  }
  const where = ["(" + terms.join(" OR ") + ")"];
  return { where, args };
}

/** Who of the logins in (after, through] holds a role on the repository (peopleWhere), by login. */
function peopleByLogin(
  sql: SqlStorage,
  repoId: number,
  scope: "all" | "direct" | "outside",
  members: "all" | "owners" | "none",
  after: LoginKey | null,
  through: LoginKey | null,
  limit: number,
): LoginKey[] {
  const { where, args } = peopleWhere(repoId, scope, members);
  if (after !== null) {
    where.push(LOGIN_KEY + " > (?, ?)");
    args.push(after.login, after.accountId);
  }
  if (through !== null) {
    where.push(LOGIN_KEY + " <= (?, ?)");
    args.push(through.login, through.accountId);
  }
  return sql
    .exec<LoginKey>(
      "SELECT ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l WHERE " +
        where.join(" AND ") +
        " ORDER BY " +
        LOGIN_ORDER +
        " LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

/** A place in the Members order: people (0) before agents (1), then by login. */
type GroupKey = LoginKey & { readonly agent: 0 | 1 };

// Agents' ids are AGENT_IDS and up (the older ones from LEGACY_AGENT_IDS, above it), and an
// organization's or a person's below it, so one comparison sorts people before agents.
const GROUP_KEY =
  "(l.account_id >= " +
  String(AGENT_IDS) +
  ", ifnull(l.login_lc, ''), l.account_id)";
const GROUP_ORDER =
  "l.account_id >= " +
  String(AGENT_IDS) +
  ", ifnull(l.login_lc, ''), l.account_id";

/**
 * Who holds a role on the repository (peopleWhere), people before agents, each by login, after
 * `after`, at most `limit`, and with `only`, a login it's in, or agents AGENT_ALL names: the order Members groups its roles in, so a
 * repository's people come first however many agents it has.
 */
function peopleInOrder(
  sql: SqlStorage,
  repoId: number,
  scope: "all" | "direct" | "outside",
  members: "all" | "owners" | "none",
  after: GroupKey | null,
  only: { readonly find: string | undefined; readonly everywhere: boolean },
  limit: number,
): GroupKey[] {
  const { where, args } = peopleWhere(repoId, scope, members);
  // First, so nobody else's role is looked up.
  if (only.everywhere) where.unshift(AGENT_ALL);
  if (only.find !== undefined) {
    where.unshift("instr(ifnull(l.login_lc, ''), ?) > 0");
    args.unshift(only.find.toLowerCase());
  }
  if (after !== null) {
    where.push(GROUP_KEY + " > (?, ?, ?)");
    args.push(after.agent, after.login, after.accountId);
  }
  return sql
    .exec<{
      readonly agent: number;
      readonly login: string;
      readonly accountId: number;
    }>(
      "SELECT l.account_id >= " +
        String(AGENT_IDS) +
        " AS agent, ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l WHERE " +
        where.join(" AND ") +
        " ORDER BY " +
        GROUP_ORDER +
        " LIMIT ?",
      ...args,
      limit,
    )
    .toArray()
    .map((r) => ({
      agent: r.agent === 0 ? 0 : 1,
      login: r.login,
      accountId: r.accountId,
    }));
}

/** The logins in (after, through], by login, at most `limit`: the candidates of a Users page. */
function loginsBetween(
  sql: SqlStorage,
  after: LoginKey | null,
  through: LoginKey | null,
  limit: number,
): LoginKey[] {
  const where: string[] = [];
  const args: (string | number)[] = [];
  if (after !== null) {
    where.push(LOGIN_KEY + " > (?, ?)");
    args.push(after.login, after.accountId);
  }
  if (through !== null) {
    where.push(LOGIN_KEY + " <= (?, ?)");
    args.push(through.login, through.accountId);
  }
  return sql
    .exec<LoginKey>(
      "SELECT ifnull(l.login_lc, '') AS login, l.account_id AS accountId FROM logins l" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY " +
        LOGIN_ORDER +
        " LIMIT ?",
      ...args,
      limit,
    )
    .toArray();
}

/** A repository and the role one source gives an account on it, as a rank (rankOf). */
type RankedGrant = {
  readonly repoId: number;
  readonly rank: number;
};

/**
 * An account's direct grants ranked above `above`, highest first then by repository, at most
 * `limit`, and only on repositories `seen` ranks above 0 (null: every one). `seen` is the viewer's
 * rank over `r` (lowestRank), so what the viewer can't see is never read past.
 */
function directAbove(
  sql: SqlStorage,
  accountId: number,
  above: number,
  seen: RankSql | null,
  limit: number,
): RankedGrant[] {
  const rank = roleRank("a.role");
  return sql
    .exec<RankedGrant>(
      "SELECT a.repo_id AS repoId, " +
        rank +
        " AS rank FROM access a" +
        (seen === null ? "" : " JOIN repos r ON r.repo_id = a.repo_id") +
        " WHERE a.account_id = ? AND " +
        stands("a") +
        " AND " +
        rank +
        " > ?" +
        (seen === null ? "" : " AND " + seen.sql + " > 0") +
        " ORDER BY rank DESC, a.repo_id LIMIT ?",
      accountId,
      above,
      ...(seen === null ? [] : seen.args),
      limit,
    )
    .toArray();
}

/** The same, through the account's teams: each repository once, at its highest team role. */
function teamAbove(
  sql: SqlStorage,
  accountId: number,
  above: number,
  seen: RankSql | null,
  limit: number,
): RankedGrant[] {
  const rank = "MAX(" + roleRank("g.role") + ")";
  return sql
    .exec<RankedGrant>(
      "SELECT g.repo_id AS repoId, " +
        rank +
        " AS rank FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id" +
        (seen === null ? "" : " JOIN repos r ON r.repo_id = g.repo_id") +
        " WHERE tm.account_id = ? AND " +
        placeStands("tm") +
        (seen === null ? "" : " AND " + seen.sql + " > 0") +
        " GROUP BY g.repo_id HAVING " +
        rank +
        " > ? ORDER BY rank DESC, g.repo_id LIMIT ?",
      accountId,
      ...(seen === null ? [] : seen.args),
      above,
      limit,
    )
    .toArray();
}

/** Of `ids` (≤ 100; the caller bounds them), the Tenant's accounts and their kinds and owners. */
function accountsOf(
  sql: SqlStorage,
  ids: readonly number[],
): {
  readonly accountId: number;
  readonly kind: string;
  readonly ownerId: number | null;
}[] {
  if (ids.length === 0) return [];
  return sql
    .exec<{
      readonly accountId: number;
      readonly kind: string;
      readonly ownerId: number | null;
    }>(
      "SELECT account_id AS accountId, kind, owner_id AS ownerId FROM accounts WHERE account_id IN (" +
        ids.map(() => "?").join(", ") +
        ")",
      ...ids,
    )
    .toArray();
}

/** The teams granting the account a role on the repository, by slug, at most `limit`. */
function teamSources(
  sql: SqlStorage,
  repoId: number,
  accountId: number,
  limit: number,
): { readonly slug: string; readonly role: Reach.Role }[] {
  return sql
    .exec<{ readonly slug: string; readonly role: Reach.Role }>(
      "SELECT t.slug AS slug, g.role AS role FROM team_members tm " +
        "JOIN team_grants g ON g.team_id = tm.team_id AND g.repo_id = ? " +
        "JOIN teams t ON t.team_id = tm.team_id WHERE tm.account_id = ? AND " +
        placeKept("tm") +
        " ORDER BY t.slug LIMIT ?",
      repoId,
      accountId,
      limit,
    )
    .toArray();
}

/** The owning account of a repository here, and the person of an agent that owns it. */
function repoOwner(
  sql: SqlStorage,
  repoId: number,
):
  | {
      readonly ownerId: number;
      readonly kind: "User" | "Organization" | "Bot" | null;
      readonly login: string | null;
      readonly personId: number | null;
      readonly personLogin: string | null;
    }
  | undefined {
  return sql
    .exec<{
      readonly ownerId: number;
      readonly kind: "User" | "Organization" | "Bot" | null;
      readonly login: string | null;
      readonly personId: number | null;
      readonly personLogin: string | null;
    }>(
      "SELECT r.owner_id AS ownerId, o.kind AS kind, o.login AS login, " +
        "CASE WHEN o.kind = 'Bot' THEN o.owner_id END AS personId, p.login AS personLogin " +
        "FROM repos r LEFT JOIN accounts o ON o.account_id = r.owner_id " +
        "LEFT JOIN accounts p ON o.kind = 'Bot' AND p.account_id = o.owner_id WHERE r.repo_id = ?",
      repoId,
    )
    .toArray()[0];
}

// ---- invitations ----

type InvitationRow = {
  readonly inviteId: number;
  readonly kind: Reach.InvitationKind;
  readonly repoId: number | null;
  readonly inviteeId: number;
  readonly role: Reach.Role | Reach.MemberRole;
  readonly invitedBy: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  /** JSON lists of patterns; null for every one. */
  readonly refs: string | null;
  readonly paths: string | null;
};

const INVITATION_COLUMNS =
  "invite_id AS inviteId, kind, repo_id AS repoId, invitee_id AS inviteeId, role, " +
  "invited_by AS invitedBy, created_at AS createdAt, expires_at AS expiresAt, refs, paths";

/**
 * An invitation, replacing an earlier one for the same invitee and target; undefined, and nothing
 * written, when the Tenant already holds `max` live invitations besides the one it replaces.
 */
function putInvitation(
  sql: SqlStorage,
  i: Reach.InvitationCreate,
  invitedBy: number,
  now: number,
  expiresAt: number,
  max: number,
): InvitationRow | undefined {
  const live = sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM invitations INDEXED BY invitations_live WHERE expires_at > ? AND " +
        "NOT (invitee_id = ? AND kind = ? AND COALESCE(repo_id, 0) = ?)",
      now,
      i.inviteeId,
      i.kind,
      i.repoId ?? 0,
    )
    .one().n;
  if (live >= max) return undefined;
  sql
    .exec(
      "DELETE FROM invitations WHERE invitee_id = ? AND kind = ? AND COALESCE(repo_id, 0) = ? " +
        "RETURNING invite_id",
      i.inviteeId,
      i.kind,
      i.repoId ?? 0,
    )
    .toArray();
  return sql
    .exec<InvitationRow>(
      "INSERT INTO invitations (invite_id, kind, repo_id, invitee_id, role, invited_by, created_at, expires_at, refs, paths) " +
        "VALUES ((SELECT COALESCE(MAX(invite_id), 0) + 1 FROM invitations), ?, ?, ?, ?, ?, ?, ?, ?, ?) RETURNING " +
        INVITATION_COLUMNS,
      i.kind,
      i.repoId,
      i.inviteeId,
      i.role,
      invitedBy,
      now,
      expiresAt,
      i.refs === null ? null : JSON.stringify(i.refs),
      i.paths === null ? null : JSON.stringify(i.paths),
    )
    .toArray()[0];
}

/** A day, for invitationsMadeSince. */
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * How many invitations `scope` (a repository's id, or 0 for the org) made in the day before `now`,
 * counting no further than `cap`.
 */
function invitationsMadeToday(
  sql: SqlStorage,
  scope: number,
  now: number,
  cap: number,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM (SELECT 1 FROM invitations_made WHERE scope = ? AND at > ? LIMIT ?)",
      scope,
      now - DAY_MS,
      cap,
    )
    .one().n;
}

/** Note an invitation `scope` made at `now`, and drop what's older than a day. */
function noteInvitationMade(sql: SqlStorage, scope: number, now: number): void {
  sql.exec(
    "DELETE FROM invitations_made WHERE scope = ? AND at <= ?",
    scope,
    now - DAY_MS,
  );
  sql.exec(
    "INSERT INTO invitations_made (scope, at) VALUES (?, ?)",
    scope,
    now,
  );
}

function selectInvitation(
  sql: SqlStorage,
  inviteId: number,
): InvitationRow | undefined {
  return sql
    .exec<InvitationRow>(
      "SELECT " + INVITATION_COLUMNS + " FROM invitations WHERE invite_id = ?",
      inviteId,
    )
    .toArray()[0];
}

/** A repository's invitations, invitee and id (a removal tells each home before they go). */
function selectRepoInvitations(
  sql: SqlStorage,
  repoId: number,
): { readonly inviteId: number; readonly inviteeId: number }[] {
  return sql
    .exec<{ readonly inviteId: number; readonly inviteeId: number }>(
      "SELECT invite_id AS inviteId, invitee_id AS inviteeId FROM invitations INDEXED BY invitations_repo WHERE repo_id = ?",
      repoId,
    )
    .toArray();
}

/** How many of a repository's invitations can still be accepted; the Tenant holds MAX_INVITATIONS at most. */
function countRepoInvitations(
  sql: SqlStorage,
  repoId: number,
  now: number,
): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM invitations INDEXED BY invitations_repo WHERE repo_id = ? AND expires_at > ?",
      repoId,
      now,
    )
    .one().n;
}

/** Invitations the front page's card looks at, the newest first. */
const BESIDE_LOOKED = 100;

/** Who gets into a repository, or may soon, without having been added directly: at most BESIDE_LOOKED invitations read. */
function selectBeside(
  sql: SqlStorage,
  repoId: number,
  now: number,
): Reach.Beside {
  const row = sql
    .exec<{ readonly invited: number; readonly everywhere: number }>(
      "SELECT (SELECT COUNT(*) FROM (SELECT expires_at FROM invitations INDEXED BY invitations_repo " +
        "WHERE repo_id = ? ORDER BY invite_id DESC LIMIT ?) WHERE expires_at > ?) AS invited, " +
        "EXISTS (SELECT 1 FROM agent_all) AS everywhere",
      repoId,
      BESIDE_LOOKED,
      now,
    )
    .one();
  return { invited: row.invited, everywhere: row.everywhere === 1 };
}

function removeInvitation(
  sql: SqlStorage,
  inviteId: number,
): InvitationRow | undefined {
  return sql
    .exec<InvitationRow>(
      "DELETE FROM invitations WHERE invite_id = ? RETURNING " +
        INVITATION_COLUMNS,
      inviteId,
    )
    .toArray()[0];
}

/**
 * Withdraw every pending invitation of `inviteeId`'s here, to the org and to its repositories (a block, githost#363):
 * at most one to the org and one to each repository (invitations_target), and MAX_INVITATIONS here in all. Their ids,
 * so their home hears that each is gone.
 */
function removeInvitationsOf(
  sql: SqlStorage,
  inviteeId: number,
): EndedInvitation[] {
  return sql
    .exec<EndedInvitation>(
      "DELETE FROM invitations WHERE invitee_id = ? RETURNING " + ENDED_COLUMNS,
      inviteeId,
    )
    .toArray();
}

/** An invitation just removed: its repository, null for one to the organization. A type, so it is a row. */
type EndedInvitation = {
  readonly inviteId: number;
  readonly repoId: number | null;
};

const ENDED_COLUMNS = "invite_id AS inviteId, repo_id AS repoId";

/** Remove `inviteeId`'s invitation to the org, if any: its id. */
function removeOrgInvitationOf(
  sql: SqlStorage,
  inviteeId: number,
): EndedInvitation | undefined {
  return sql
    .exec<EndedInvitation>(
      "DELETE FROM invitations WHERE invitee_id = ? AND kind = 'org' RETURNING " +
        ENDED_COLUMNS,
      inviteeId,
    )
    .toArray()[0];
}

/** Whether `inviteeId` has an invitation to a repository, live or expired. */
const isInvitedTo = (
  sql: SqlStorage,
  repoId: number,
  inviteeId: number,
): boolean =>
  sql
    .exec(
      "SELECT 1 FROM invitations WHERE invitee_id = ? AND kind = 'repo' AND repo_id = ?",
      inviteeId,
      repoId,
    )
    .toArray().length > 0;

/** Remove `inviteeId`'s invitation to a repository, if any, live or expired: its id. */
function removeRepoInvitationOf(
  sql: SqlStorage,
  repoId: number,
  inviteeId: number,
): EndedInvitation | undefined {
  return sql
    .exec<EndedInvitation>(
      "DELETE FROM invitations WHERE invitee_id = ? AND kind = 'repo' AND repo_id = ? RETURNING " +
        ENDED_COLUMNS,
      inviteeId,
      repoId,
    )
    .toArray()[0];
}

/** Take back up to `limit` of `inviteeId`'s invitations to repositories here made by `by`: their ids. */
function removeRepoInvitationsBy(
  sql: SqlStorage,
  inviteeId: number,
  by: number,
  limit: number,
): EndedInvitation[] {
  return sql
    .exec<EndedInvitation>(
      "DELETE FROM invitations WHERE invite_id IN (SELECT invite_id FROM invitations " +
        "WHERE invitee_id = ? AND kind = 'repo' AND created_at <= ? LIMIT ?) " +
        "RETURNING " +
        ENDED_COLUMNS,
      inviteeId,
      by,
      limit,
    )
    .toArray();
}

/**
 * Every live invitation (on `repoId` alone, of `kind` alone, when given), by id: read through
 * invitations_live, so none that lapsed is read, and sorted here. A Tenant holds at most
 * MAX_INVITATIONS live ones (putInvitation, and a restore), so this reads that many at most.
 */
function liveInvitations(
  sql: SqlStorage,
  repoId: number | null,
  kind: "org" | "repo" | null,
  now: number,
): InvitationRow[] {
  return sql
    .exec<InvitationRow>(
      "SELECT " +
        INVITATION_COLUMNS +
        " FROM invitations INDEXED BY invitations_live WHERE expires_at > ? " +
        "AND (? IS NULL OR repo_id = ?) AND (? IS NULL OR kind = ?)",
      now,
      repoId,
      repoId,
      kind,
      kind,
    )
    .toArray()
    .toSorted((a, b) => a.inviteId - b.inviteId);
}

/** Live invitations after `after` by id, at most `limit` (on `repoId` alone, when given). */
function listInvitations(
  sql: SqlStorage,
  repoId: number | null,
  kind: "org" | "repo" | null,
  now: number,
  after: number,
  limit: number,
): InvitationRow[] {
  return sql
    .exec<InvitationRow>(
      "SELECT " +
        INVITATION_COLUMNS +
        " FROM invitations WHERE expires_at > ? AND (? IS NULL OR repo_id = ?) " +
        "AND (? IS NULL OR kind = ?) AND invite_id > ? ORDER BY invite_id LIMIT ?",
      now,
      repoId,
      repoId,
      kind,
      kind,
      after,
      limit,
    )
    .toArray();
}

// ---- agent standing ----

/** Whether an agent homed here may act (reach 0037). */
interface StandingRow {
  readonly version: number;
  readonly state: Reach.AgentState;
  readonly stopped: Reach.AgentStop | null;
  /** Who stopped it last, kept once it begins again; null when it was revoked or retired. */
  readonly stoppedBy: string | null;
  /** When it last began again after being cut off, as heard here; null if it never was. */
  readonly resumedAt: number | null;
  /** When it was retired, as heard here, if it might act until then; null otherwise. */
  readonly retiredAt: number | null;
  /** When it last ended; null: never. */
  readonly endedAt: number | null;
  /** Heard before its turn (narrowTo): what it takes away holds, until its turn applies it whole. */
  readonly early: boolean;
}

type StoredStandingRow = {
  version: number;
  state: Reach.AgentState;
  stoppedAt: number | null;
  stoppedBy: string | null;
  resumedAt: number | null;
  retiredAt: number | null;
  endedAt: number | null;
  early: number;
};

const STANDING_COLUMNS =
  "version, state, stopped_at AS stoppedAt, stopped_by AS stoppedBy, resumed_at AS resumedAt, " +
  "retired_at AS retiredAt, ended_at AS endedAt, early";

function standingRowOf(row: StoredStandingRow): StandingRow {
  const { stoppedAt, early, ...rest } = row;
  return {
    ...rest,
    early: early === 1,
    stopped:
      stoppedAt === null || row.stoppedBy === null
        ? null
        : { at: stoppedAt, by: row.stoppedBy },
  };
}

/**
 * Keep the newest standing delivered for an agent: a delivery at its row's version or newer replaces it (a
 * repeat is the same one), an older one changes nothing.
 */
function putStanding(
  sql: SqlStorage,
  accountId: number,
  next: Omit<StandingRow, "retiredAt">,
): void {
  sql
    .exec(
      "INSERT INTO agent_standing (account_id, version, state, early, stopped_at, stopped_by, ended_at, resumed_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (account_id) DO UPDATE SET version = excluded.version, state = excluded.state, early = excluded.early, " +
        "stopped_at = excluded.stopped_at, stopped_by = excluded.stopped_by, resumed_at = excluded.resumed_at, " +
        "ended_at = COALESCE(excluded.ended_at, agent_standing.ended_at) " +
        "WHERE excluded.version >= agent_standing.version RETURNING account_id",
      accountId,
      next.version,
      next.state,
      next.early ? 1 : 0,
      next.stopped?.at ?? null,
      next.stoppedBy,
      next.endedAt,
      next.resumedAt,
    )
    .toArray();
}

/**
 * An agent's stop or end at `at`, heard after a newer standing (reach-ops.ts overtaken): what it was doing,
 * or given, until then isn't its again. Only ever later, and the standing in force stays.
 */
function putOvertaken(
  sql: SqlStorage,
  accountId: number,
  by: {
    readonly at: number;
    readonly ended: boolean;
    readonly stoppedBy: string | null;
  },
): void {
  sql
    .exec(
      "UPDATE agent_standing SET resumed_at = MAX(COALESCE(resumed_at, 0), ?), " +
        "ended_at = CASE WHEN ? THEN MAX(COALESCE(ended_at, 0), ?) ELSE ended_at END, " +
        // Whoever holds it stopped now stays named.
        "stopped_by = CASE WHEN stopped_at IS NULL THEN ? ELSE stopped_by END " +
        "WHERE account_id = ? RETURNING account_id",
      by.at,
      by.ended ? 1 : 0,
      by.at,
      by.stoppedBy,
      accountId,
    )
    .toArray();
}

/** The agent was retired at `at` while it might still act. The first time heard stands. */
function setRetired(sql: SqlStorage, accountId: number, at: number): void {
  sql
    .exec(
      "UPDATE agent_standing SET retired_at = ? WHERE account_id = ? AND retired_at IS NULL RETURNING account_id",
      at,
      accountId,
    )
    .toArray();
}

/** The agent's standing goes to version 0, so whichever it's told next replaces it. */
function rewindStanding(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "UPDATE agent_standing SET version = 0 WHERE account_id = ? RETURNING account_id",
      accountId,
    )
    .toArray();
}

/** The agent was revoked: what it set going before it was retired is cut off too. */
function clearRetired(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "UPDATE agent_standing SET retired_at = NULL WHERE account_id = ? AND retired_at IS NOT NULL RETURNING account_id",
      accountId,
    )
    .toArray();
}

/** A repository where the agent was given a key. Again, it changes nothing. */
function insertAgentKeys(
  sql: SqlStorage,
  agentId: number,
  repoId: number,
): void {
  sql
    .exec(
      "INSERT INTO agent_keys (agent_id, repo_id) VALUES (?, ?) " +
        "ON CONFLICT DO NOTHING RETURNING repo_id",
      agentId,
      repoId,
    )
    .toArray();
}

/** A repository an agent homed here makes. */
interface MadeRepo {
  readonly repoId: number;
  readonly agentId: number;
  /** The first agent of its tree: the one a person made. */
  readonly rootId: number | null;
  readonly at: number;
  /** It's the agent's own until a person gives a role there: never in an organization. */
  readonly own: boolean;
}

/**
 * An agent is making `m` (`pending`: its place is held), or has made it. Said again, what's stored since stands.
 * Whether its maker has been revoked or retired since its place was held.
 */
function putMadeRepo(
  sql: SqlStorage,
  m: MadeRepo,
  pending: boolean,
): { readonly ended: boolean } {
  const { ended } = sql
    .exec<{ ended: number }>(
      "INSERT INTO agent_made_repos (agent_id, repo_id, root_id, at, pending, given) VALUES (?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (agent_id, repo_id) DO UPDATE SET pending = min(pending, excluded.pending) RETURNING ended",
      m.agentId,
      m.repoId,
      m.rootId,
      m.at,
      pending ? 1 : 0,
      m.own ? 0 : 1,
    )
    .one();
  return { ended: ended !== 0 };
}

/** Up to `limit` of those whose place was held by `before` and that never said they were made go, the oldest first. */
function dropUnmade(sql: SqlStorage, before: number, limit: number): void {
  sql
    .exec(
      "DELETE FROM agent_made_repos WHERE (agent_id, repo_id) IN " +
        "(SELECT agent_id, repo_id FROM agent_made_repos WHERE pending = 1 AND at <= ? ORDER BY at LIMIT ?) RETURNING repo_id",
      before,
      limit,
    )
    .toArray();
}

/** Of what a tree of agents made: how many are still its own, and when the `nth` latest since `since` was made. */
function countMade(
  sql: SqlStorage,
  rootId: number,
  since: number,
  nth: number,
): { readonly own: number; readonly nthAt: number | null } {
  return sql
    .exec<{ own: number; nthAt: number | null }>(
      "SELECT (SELECT count(*) FROM agent_made_repos WHERE root_id = ?1 AND given = 0 AND deleted = 0) AS own, " +
        "(SELECT at FROM agent_made_repos WHERE root_id = ?1 AND at > ?2 ORDER BY at DESC LIMIT 1 OFFSET ?3) AS nthAt",
      rootId,
      since,
      nth - 1,
    )
    .one();
}

/** The names of up to `limit` repositories `agentId`, of `rootId`'s tree, may still delete as their maker, the oldest first. */
function namesOfOwn(
  sql: SqlStorage,
  rootId: number,
  agentId: number,
  limit: number,
): string[] {
  return sql
    .exec<{ name: string }>(
      "SELECT r.name FROM agent_made_repos m JOIN repos r ON r.repo_id = m.repo_id " +
        "WHERE m.root_id = ? AND +m.agent_id = ? AND m.given = 0 AND m.ended = 0 AND m.deleted = 0 ORDER BY +m.repo_id LIMIT ?",
      rootId,
      agentId,
      limit,
    )
    .toArray()
    .map((r) => r.name);
}

/**
 * Who made `repoId`, and what it still is to them; undefined when no agent homed here did. It's its agent's own
 * from when its place is held: a template's workflows can ask another repository for its own before it's listed.
 */
function selectMade(sql: SqlStorage, repoId: number): Reach.MadeBy | undefined {
  const row = sql
    .exec<{
      agentId: number;
      given: number;
      ended: number;
      deleted: number;
      pending: number;
    }>(
      "SELECT agent_id AS agentId, given, ended, deleted, pending FROM agent_made_repos WHERE repo_id = ? " +
        "ORDER BY agent_id DESC LIMIT 1",
      repoId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        agentId: row.agentId,
        own: row.given === 0,
        mayDelete:
          row.given === 0 &&
          row.ended === 0 &&
          row.deleted === 0 &&
          row.pending === 0,
      };
}

/** A person gave somebody a role on `repoId`: it's no longer an agent's own, for good. */
function setMadeGiven(sql: SqlStorage, repoId: number): void {
  sql
    .exec(
      "UPDATE agent_made_repos SET given = 1 WHERE repo_id = ? AND given = 0 RETURNING repo_id",
      repoId,
    )
    .toArray();
}

/** `repoId` was deleted: restored, it isn't its maker's to delete again. */
function setMadeDeleted(sql: SqlStorage, repoId: number): void {
  sql
    .exec(
      "UPDATE agent_made_repos SET deleted = 1 WHERE repo_id = ? AND deleted = 0 RETURNING repo_id",
      repoId,
    )
    .toArray();
}

/**
 * The role that making them gave `agentId` goes from each repository it made: revoked or retired, it holds
 * nothing of them if it's restored. That it made them stays. Two statements however many it made.
 */
function endMadeRepos(sql: SqlStorage, agentId: number): void {
  sql
    .exec(
      "DELETE FROM access WHERE account_id = ? AND repo_id IN (SELECT repo_id FROM agent_made_repos WHERE agent_id = ? AND ended = 0) RETURNING repo_id",
      agentId,
      agentId,
    )
    .toArray();
  sql
    .exec(
      "UPDATE agent_made_repos SET ended = 1 WHERE agent_id = ? AND ended = 0 RETURNING repo_id",
      agentId,
    )
    .toArray();
}

/** `repoId` left this home (purged, or moved away): which agents made it goes with it. */
function deleteMadeRepo(sql: SqlStorage, repoId: number): void {
  sql
    .exec(
      "DELETE FROM agent_made_repos WHERE repo_id = ? RETURNING agent_id",
      repoId,
    )
    .toArray();
}

/** How many keys are saved in a repository, as its keys object said; none, and it has no row. */
function putRepoKeys(sql: SqlStorage, { repoId, keys }: Reach.RepoKeys): void {
  if (keys === 0) deleteRepoKeys(sql, repoId);
  else
    sql
      .exec(
        "INSERT INTO repo_keys (repo_id, keys) VALUES (?, ?) ON CONFLICT (repo_id) DO UPDATE SET keys = excluded.keys " +
          "RETURNING repo_id",
        repoId,
        keys,
      )
      .toArray();
}

/** `repoId` left this home (purged, or moved away): its keys went with it. */
function deleteRepoKeys(sql: SqlStorage, repoId: number): void {
  sql
    .exec("DELETE FROM repo_keys WHERE repo_id = ? RETURNING repo_id", repoId)
    .toArray();
}

/**
 * The repositories listed here that keep keys of their own, by name; of `limit` of them, should there be more. A
 * deleted one isn't listed, so isn't among them.
 */
function selectReposWithKeys(
  sql: SqlStorage,
  limit: number,
): readonly Reach.RepoKeys[] {
  return sql
    .exec<{ readonly repoId: number; readonly keys: number }>(
      "SELECT repoId, keys FROM (SELECT r.repo_id AS repoId, r.name_lc AS name, k.keys FROM repo_keys k " +
        "CROSS JOIN repos r ON r.repo_id = k.repo_id LIMIT ?) ORDER BY name, repoId",
      limit,
    )
    .toArray();
}

/** The agent is gone for good, so it's never given a key again: nobody is above it on its account. */
function deleteAgentKeys(sql: SqlStorage, agentId: number): void {
  for (const table of ["agent_keys", "agent_key_accounts", "agent_key_names"])
    sql
      .exec(
        "DELETE FROM " + table + " WHERE agent_id = ? RETURNING agent_id",
        agentId,
      )
      .toArray();
}

/** An account whose key the agent was given: a person's, or its organization's. Again, it changes nothing. */
function insertAgentKeyAccount(
  sql: SqlStorage,
  agentId: number,
  accountId: number,
): void {
  sql
    .exec(
      "INSERT INTO agent_key_accounts (agent_id, account_id) VALUES (?, ?) " +
        "ON CONFLICT DO NOTHING RETURNING account_id",
      agentId,
      accountId,
    )
    .toArray();
}

/** The accounts whose key the agent was ever given, up to `limit`. */
function selectAgentKeyAccounts(
  sql: SqlStorage,
  agentId: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ readonly id: number }>(
      "SELECT account_id AS id FROM agent_key_accounts WHERE agent_id = ? ORDER BY account_id LIMIT ?",
      agentId,
      limit,
    )
    .toArray()
    .map((r) => r.id);
}

/**
 * How one key an agent was given stands, as its keys object says: under `name`, or gone (null). Gone, it goes by its
 * number: a key saved since under the same name may have been said first, and stays.
 */
function putAgentKeyName(
  sql: SqlStorage,
  scope: string,
  key: Reach.AgentKeyName,
): void {
  if (key.name === null)
    sql
      .exec(
        "DELETE FROM agent_key_names WHERE agent_id = ? AND scope = ? AND number = ? RETURNING number",
        key.agentId,
        scope,
        key.number,
      )
      .toArray();
  // Numbers only go up, so an older key's word never takes a newer one's place.
  else
    sql
      .exec(
        "INSERT INTO agent_key_names (agent_id, name, scope, number, until) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT (agent_id, name, scope) DO UPDATE SET number = excluded.number, until = excluded.until " +
          "WHERE excluded.number >= number RETURNING number",
        key.agentId,
        key.name,
        scope,
        key.number,
        key.until,
      )
      .toArray();
}

/** Whether its home has it that the agent may use this key now, under that name. */
function hasAgentKey(
  sql: SqlStorage,
  scope: string,
  key: Reach.AgentKeyName,
  now: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM agent_key_names WHERE agent_id = ? AND name = ? AND scope = ? AND number = ? " +
          "AND (until IS NULL OR until > ?)",
        key.agentId,
        key.name,
        scope,
        key.number,
        now,
      )
      .toArray().length > 0
  );
}

/** The keys called `name` the agent has, wherever they're kept: a repository's first, then an account's. */
function selectKeysNamed(
  sql: SqlStorage,
  agentId: number,
  name: string,
  now: number,
): readonly { readonly scope: string; readonly number: number }[] {
  return sql
    .exec<{ readonly scope: string; readonly number: number }>(
      "SELECT scope, number FROM agent_key_names WHERE agent_id = ? AND name = ? AND (until IS NULL OR until > ?) " +
        "ORDER BY scope DESC LIMIT 100",
      agentId,
      name,
      now,
    )
    .toArray();
}

/** Most rows countWritingAgents reads of one table for one answer: past it, it says null. */
const COUNTED_ROWS = 5_000;

/**
 * How many agents may write in each of `repoIds`, by their own rows here (agentRank's): a collaborator row decides
 * alone, else "all of" this owner's repositories, but where it's kept out. Null for all where there are more rows
 * than COUNTED_ROWS. For a page to say, never for leave: their person's own role and a stop aren't counted.
 */
function countWritingAgents(
  sql: SqlStorage,
  repoIds: readonly number[],
): ReadonlyMap<number, number | null> {
  if (repoIds.length === 0) return new Map();
  const ids = JSON.stringify(repoIds);
  const write = rankOf("write");
  const own = sql
    .exec<{
      readonly repoId: number;
      readonly id: number;
      readonly rank: number;
    }>(
      "SELECT r.repo_id AS repoId, a.account_id AS id, " +
        accessRank("a") +
        " AS rank FROM json_each(?) j JOIN repos r ON r.repo_id = j.value JOIN access a ON a.repo_id = r.repo_id " +
        "WHERE a.account_id >= " +
        String(AGENT_IDS) +
        " LIMIT ?",
      ids,
      COUNTED_ROWS + 1,
    )
    .toArray();
  const everywhere = sql
    .exec<{ readonly id: number }>(
      "SELECT al.account_id AS id FROM agent_all al, (SELECT 0 AS repo_id) r WHERE " +
        allRank("al") +
        " >= ? LIMIT ?",
      write,
      COUNTED_ROWS + 1,
    )
    .toArray();
  const out = sql
    .exec<{ readonly repoId: number; readonly id: number }>(
      "SELECT repo_id AS repoId, account_id AS id FROM shut_out WHERE repo_id IN (SELECT value FROM json_each(?)) LIMIT ?",
      ids,
      COUNTED_ROWS + 1,
    )
    .toArray();
  if (
    [own, everywhere, out].some(
      (rows: readonly unknown[]) => rows.length > COUNTED_ROWS,
    )
  )
    return new Map(repoIds.map((id) => [id, null]));
  return new Map(
    repoIds.map((repoId) => {
      const may = new Set(everywhere.map((r) => r.id));
      for (const o of out) if (o.repoId === repoId) may.delete(o.id);
      for (const o of own)
        if (o.repoId === repoId)
          if (o.rank >= write) may.add(o.id);
          else may.delete(o.id);
      return [repoId, may.size];
    }),
  );
}

/**
 * Whether any agent below `agentId` was ever given a key. One whose chain isn't kept counts as below.
 * agent_keys_above (reach 0026) holds, for each agent with a key, each account in its chain, or 0 while
 * its chain isn't known, kept by triggers on agent_keys and accounts: so this is two seeks of its
 * `above_id` index, reading a row or two, however many keys this home's agents hold. A per-holder
 * list of the chain was chosen over a path column on agent_keys: a chain changes as an agent moves, and
 * the triggers restate one agent's few rows then, where a path on each key row would be rewritten on
 * every repository it holds a key for.
 */
function hasAgentKeysBelow(sql: SqlStorage, agentId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM agent_keys_above WHERE above_id IN (?1, 0) AND agent_id <> ?1 LIMIT 1",
        agentId,
      )
      .toArray().length > 0
  );
}

/** The repositories where the agent was ever given a key, by id past `after`, up to `limit`. */
function selectAgentKeys(
  sql: SqlStorage,
  agentId: number,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ repoId: number }>(
      "SELECT repo_id AS repoId FROM agent_keys WHERE agent_id = ? AND repo_id > ? ORDER BY repo_id LIMIT ?",
      agentId,
      after,
      limit,
    )
    .toArray()
    .map((row) => row.repoId);
}

/** Audit entries about saved keys, by who saved or gave, then repository: audit_log_keys_by's columns and WHERE. */
const KEY_BY =
  "coalesce(json_extract(entry, '$.after.givenBy'), json_extract(entry, '$.after.savedBy'))";
const KEY_REPO =
  "CAST(substr(json_extract(entry, '$.on.id'), 2, instr(json_extract(entry, '$.on.id'), '.') - 2) AS INTEGER)";

/**
 * The repositories, past `after`, where this account saved a key or let someone use one, ever: `limit` at most.
 * A seek of audit_log_keys_by each, however many entries a repository has.
 */
function selectKeyReposBy(
  sql: SqlStorage,
  accountId: number,
  after: number,
  limit: number,
): readonly number[] {
  const repos: number[] = [];
  for (let last = after; repos.length < limit;) {
    const row = sql
      .exec<{ readonly repoId: number }>(
        "SELECT " +
          KEY_REPO +
          " AS repoId FROM audit_log INDEXED BY audit_log_keys_by WHERE json_extract(entry, '$.what') IN ('key', 'key-use') AND " +
          KEY_BY +
          " = ? AND " +
          KEY_REPO +
          " > ? ORDER BY " +
          KEY_REPO +
          " LIMIT 1",
        accountId,
        last,
      )
      .toArray()[0];
    if (row === undefined) break;
    repos.push(row.repoId);
    last = row.repoId;
  }
  return repos;
}

/** An agent's standing here; undefined when none was delivered. */
function selectStanding(
  sql: SqlStorage,
  accountId: number,
): StandingRow | undefined {
  const row = sql
    .exec<StoredStandingRow>(
      "SELECT " +
        STANDING_COLUMNS +
        " FROM agent_standing WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : standingRowOf(row);
}

export type {
  MadeRepo,
  EndedInvitation,
  BroughtCount,
  BroughtEnded,
  WritersBring,
  LoginKey,
  GroupKey,
  Among,
  RankSql,
  RankedGrant,
  CountsRow,
  AccessRow,
  HeldAccessRow,
  HeldAllRow,
  InvitationRow,
  ListedRow,
  MemberRow,
  Rank,
  RankOptions,
  TeamGone,
  TeamRow,
};
export {
  MAX_BROUGHT,
  deleteMadeRepo,
  deleteRepoKeys,
  putRepoKeys,
  selectReposWithKeys,
  countMade,
  dropUnmade,
  endMadeRepos,
  namesOfOwn,
  putMadeRepo,
  selectMade,
  setMadeDeleted,
  setMadeGiven,
  limitsInForce,
  listAccess,
  reachMigrations as migrations,
  selectAgentHome,
  repoWindowEnd,
  rankedRepos,
  putAgentHome,
  repoGrants,
  rankOf,
  roleAt,
  roleRank,
  reachRank as rank,
  rankOn,
  putMember,
  removeMember,
  selectMember,
  lastLeft,
  noteLeft,
  memberAgentsOf,
  listMembers,
  listMembersByLogin,
  isPublicMember,
  selectPublicCounts,
  setMemberPublic,
  oldestMemberLogin,
  selectLoginsDue,
  setLoginsDue,
  setMemberLogin,
  staleMemberLogins,
  lowestRank,
  chainRankOn,
  publicRankOn,
  isShutOut,
  agentReachesAll,
  givenAll,
  givenTo,
  these,
  isShutOutAnywhere,
  shutOutBy,
  listShutOut,
  shutOut,
  PUBLIC_RANK,
  selectBase,
  selectCounts,
  teamsBySlugs,
  teamsByIds,
  whichMembers,
  putBase,
  selectBaseOnly,
  selectAgentsOn,
  selectBaseLosses,
  insertTeam,
  invitationsMadeToday,
  noteInvitationMade,
  putTeam,
  selectTeam,
  selectTeamBySlug,
  removeTeam,
  oldestTeamGone,
  removeGoneTeamRows,
  deleteTeamGone,
  teamsGoing,
  removeLeftPlaces,
  placeKept,
  placeStands,
  listTeams,
  listTeamsBySlug,
  putTeamMember,
  removeTeamMember,
  listTeamMembers,
  selectTeamMemberRole,
  slugWasAnotherTeams,
  teamsOf,
  teamsAmong,
  teamsStanding,
  ownsHere,
  hasAccess,
  selectAccessName,
  standingAfter,
  putTeamGrant,
  selectTeamGrant,
  removeTeamGrant,
  repoTeams,
  countTeamRepos,
  teamRepos,
  putAccess,
  removeAccess,
  selectAccess,
  patterns,
  candidates,
  administrators,
  loginsWindowEnd,
  peopleByLogin,
  peopleInOrder,
  loginsBetween,
  directAbove,
  teamAbove,
  accountsOf,
  teamSources,
  repoOwner,
  putInvitation,
  selectInvitation,
  removeInvitation,
  removeInvitationsOf,
  removeOrgInvitationOf,
  isInvitedTo,
  removeRepoInvitationOf,
  countRepoInvitations,
  selectBeside,
  selectRepoInvitations,
  listInvitations,
  liveInvitations,
  putStanding,
  putOvertaken,
  hasAgentKeysBelow,
  deleteAgentKeys,
  countWritingAgents,
  insertAgentKeyAccount,
  hasAgentKey,
  putAgentKeyName,
  selectAgentKeyAccounts,
  selectKeysNamed,
  insertAgentKeys,
  selectAgentKeys,
  selectKeyReposBy,
  selectStanding,
  clearRetired,
  rewindStanding,
  setRetired,
};

/** The repositories an agent has a collaborator row on here, after `after` by id, at most `limit`. */
function heldRows(
  sql: SqlStorage,
  accountId: number,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      "SELECT a.repo_id AS repoId FROM access a JOIN repos r ON r.repo_id = a.repo_id " +
        "WHERE a.account_id = ? AND a.repo_id > ? ORDER BY a.repo_id LIMIT ?",
      accountId,
      after,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

/**
 * Whether agent `accountId` holds a role here past `most`, or on a repository not in `repos` (null: any is
 * within). One statement however many it holds, and its first answers.
 */
function holdsBeyond(
  sql: SqlStorage,
  accountId: number,
  repos: readonly number[] | null,
  most: Reach.Role,
): boolean {
  const list = repos === null ? null : JSON.stringify(repos);
  return (
    sql
      .exec(
        "SELECT 1 FROM agent_all al WHERE al.account_id = ?1 AND (?2 IS NOT NULL OR " +
          roleRank("al.role") +
          " > ?3) UNION ALL SELECT 1 FROM access a JOIN repos r ON r.repo_id = a.repo_id WHERE a.account_id = ?1 AND (" +
          roleRank("a.role") +
          " > ?3 OR (?2 IS NOT NULL AND a.repo_id NOT IN (SELECT value FROM json_each(?2)))) LIMIT 1",
        accountId,
        list,
        rankOf(most),
      )
      .toArray().length > 0
  );
}

/**
 * The branch and path limits on the collaborator rows `accounts` have on a repository, as one: each
 * null where none has any. `differ`: two of them limit it differently, which one list can't say (none
 * is given then).
 */
function limitsOver(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
): Pick<Reach.GrantPut, "refs" | "paths"> & { readonly differ: boolean } {
  const row = sql
    .exec<{
      readonly refs: string | null;
      readonly paths: string | null;
      readonly differ: number;
    }>(
      "SELECT MIN(refs) AS refs, MIN(paths) AS paths, " +
        "COUNT(DISTINCT refs) > 1 OR COUNT(DISTINCT paths) > 1 AS differ " +
        "FROM access WHERE repo_id = ? AND account_id IN (SELECT value FROM json_each(?))",
      repoId,
      JSON.stringify(accounts),
    )
    .one();
  return row.differ === 1
    ? { refs: null, paths: null, differ: true }
    : {
        refs: patterns(row.refs),
        paths: patterns(row.paths),
        differ: false,
      };
}

/** An agent's "all of" row here at the rank withdrawal marks leave it; 0 for none. */
function heldAll(sql: SqlStorage, accountId: number): number {
  return (
    sql
      .exec<{ readonly rank: number }>(
        "SELECT MIN(" +
          roleRank("al.role") +
          ", COALESCE((SELECT MIN(" +
          roleRank("w.role") +
          ") FROM withdrawals w WHERE w.repo_id = 0 AND w.at >= al.given_at AND w.path IN (" +
          pathPrefixes("al.creator_path") +
          ")), " +
          String(NO_LIMIT) +
          ")) AS rank FROM agent_all al WHERE al.account_id = ?",
        accountId,
      )
      .toArray()[0]?.rank ?? 0
  );
}

/**
 * Whether link `i` of `accounts` (a principal, then its chain) counts as itself on `repoId` in a
 * required review: a person, an agent a person made, one that owns the repository, or one whose role
 * there (the row that decides, as agentRank reads it) was given by someone outside its own tree of
 * agents. What it got from that tree, as it was made or later, isn't one; nor is an agent its own
 * person brought here, writing and not administering (brought_by), which counts as that person.
 */
function countsItself(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  i: number,
): boolean {
  const id = accounts[i] ?? 0;
  const maker = accounts[i + 1];
  if (!isAgentId(id) || maker === undefined) return true;
  // Brought by its own person, who only writes here (githost#648): it counts as them until an administrator
  // gives it a role of its own, which clears brought_by.
  if (
    !isAgentId(maker) &&
    sql
      .exec(
        "SELECT 1 AS found FROM access WHERE repo_id = ? AND account_id = ? AND brought_by = ?",
        repoId,
        id,
        maker,
      )
      .toArray().length > 0
  )
    return false;
  if (!isAgentId(maker)) return true;
  const outside = (x: string): string =>
    "(" +
    x +
    ".giver_root IS NULL OR " +
    x +
    ".giver_root NOT IN (SELECT value FROM json_each(?)))";
  const tree = JSON.stringify(accounts);
  return (
    sql
      .exec<{ readonly own: number }>(
        "SELECT (r.owner_id = ? OR COALESCE((SELECT " +
          outside("a") +
          " FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?), (SELECT 0 FROM shut_out so" +
          " WHERE so.repo_id = r.repo_id AND so.account_id = ?), (SELECT " +
          outside("al") +
          " FROM agent_all al WHERE al.account_id = ?), 0)) AS own FROM repos r WHERE r.repo_id = ?",
        id,
        tree,
        id,
        id,
        tree,
        id,
        repoId,
      )
      .toArray()[0]?.own === 1
  );
}

/**
 * Whom a principal (`accounts`: it, then its chain) counts as on a repository, where one person's or
 * agent's work must be told from another's (an approval): itself where it was given a role, else the
 * first agent above it that was, or the one a person made. Its place in `accounts`. At most one read
 * an agent of the chain.
 */
function countsAt(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
): number {
  const at = accounts.findIndex((_, i) =>
    countsItself(sql, repoId, accounts, i),
  );
  return Math.max(at, 0);
}

/**
 * Where a maker with "all of" here holds less than it, and an agent it makes would hold more: the
 * repositories it's kept out of, the ones it has a lower row on, the ones withdrawn from an agent above
 * `agentId` whose cascade hasn't reached its maker yet, and the ones where an agent above it is held to
 * branches or paths. `path` is `agentId`'s. Those it has neither a row nor an exception for, by id, at
 * most `limit`.
 */
function exceptionsMissing(
  sql: SqlStorage,
  makerId: number,
  path: string,
  agentId: number,
  below: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly repoId: number }>(
      "SELECT x.repoId FROM (SELECT a.repo_id AS repoId FROM access a JOIN repos r ON r.repo_id = a.repo_id " +
        "WHERE a.account_id = ? AND " +
        accessRank("a") +
        " < ? UNION SELECT so.repo_id FROM shut_out so WHERE so.account_id = ? " +
        "UNION SELECT l.repo_id FROM access l WHERE l.account_id IN (SELECT value FROM json_each(?)) " +
        "AND (l.refs IS NOT NULL OR l.paths IS NOT NULL) " +
        "UNION SELECT w.repo_id FROM withdrawals w WHERE w.repo_id <> 0 AND w.path = substr(?, 1, length(w.path))) x " +
        "WHERE NOT EXISTS (SELECT 1 FROM access h WHERE h.repo_id = x.repoId AND h.account_id = ?) " +
        "AND NOT EXISTS (SELECT 1 FROM shut_out h WHERE h.repo_id = x.repoId AND h.account_id = ?) " +
        "ORDER BY x.repoId LIMIT ?",
      makerId,
      below,
      makerId,
      JSON.stringify(idsOf(path).filter((id) => id !== agentId)),
      path,
      agentId,
      agentId,
      limit,
    )
    .toArray()
    .map((r) => r.repoId);
}

export {
  broughtElse,
  clearWritersBringCause,
  countBrought,
  hasBrought,
  isBrought,
  putWritersBring,
  selectBroughtBy,
  selectBroughtEnded,
  selectDeletedAccess,
  selectWritersBring,
  selectMakers,
  countsAt,
  exceptionsMissing,
  heldAll,
  heldRows,
  holdsBeyond,
  limitsOver,
  removeRepoInvitationsBy,
};

/** Whether a repository is this Tenant's. */
function repoHere(sql: SqlStorage, repoId: number): boolean {
  return (
    sql.exec("SELECT 1 FROM repos WHERE repo_id = ?", repoId).toArray().length >
    0
  );
}

/** The agents that made `repoId` and haven't ended since, by id, at most `limit`. */
function selectMakers(
  sql: SqlStorage,
  repoId: number,
  limit: number,
): number[] {
  return sql
    .exec<{ readonly agentId: number }>(
      "SELECT agent_id AS agentId FROM agent_made_repos WHERE repo_id = ? AND pending = 0 AND ended = 0 ORDER BY agent_id LIMIT ?",
      repoId,
      limit,
    )
    .toArray()
    .map((r) => r.agentId);
}

export { repoHere };

/** An agent with a role on every repository here, as the owner's list has it. */
type EverywhereRow = {
  readonly accountId: number;
  readonly login: string;
  readonly rank: number;
  readonly path: string | null;
  readonly givenAt: number;
};

/** Where the next page of selectEverywhere starts: past this one. */
type EverywhereKey = Pick<EverywhereRow, "rank" | "login" | "accountId">;

// Every "all of" row here a mark leaves standing (allRank on no repository), under the name this Tenant has for it.
const EVERYWHERE =
  "(SELECT al.account_id AS accountId, ifnull(lower(ac.login), '') AS login, " +
  allRank("al") +
  " AS rank, al.creator_path AS path, al.given_at AS givenAt, ac.revoked_at AS revokedAt FROM agent_all al CROSS JOIN (SELECT 0 AS repo_id) r " +
  "LEFT JOIN accounts ac ON ac.account_id = al.account_id)";

/**
 * The agents with a role on every repository here, the highest role first and then by login, after `after`. It
 * reads each such row, since nothing keeps them in this order: as many as a person gave one. `working`: not the revoked.
 */
function selectEverywhere(
  sql: SqlStorage,
  after: EverywhereKey | null,
  limit: number,
  working: boolean,
): EverywhereRow[] {
  return sql
    .exec<EverywhereRow>(
      "SELECT accountId, login, rank, path, givenAt FROM " +
        EVERYWHERE +
        " WHERE rank > 0" +
        (working ? " AND revokedAt IS NULL" : "") +
        (after === null ? "" : " AND (-rank, login, accountId) > (?, ?, ?)") +
        " ORDER BY -rank, login, accountId LIMIT ?",
      ...(after === null ? [] : [-after.rank, after.login, after.accountId]),
      limit,
    )
    .toArray();
}

/** How many there are. */
function countEverywhere(sql: SqlStorage, working: boolean): number {
  return sql
    .exec<{ readonly n: number }>(
      "SELECT COUNT(*) AS n FROM " +
        EVERYWHERE +
        " WHERE rank > 0" +
        (working ? " AND revokedAt IS NULL" : ""),
    )
    .one().n;
}

export { countEverywhere, selectEverywhere };
export type { EverywhereKey };

// The role rule agents had before they held rows of their own (access-set 0001), as it stood: what the
// conversion's rows are held to (access-set-conversion.test.ts). The lowest over an agent and everyone
// above it, each by its direct role, membership, the base role, its teams, or its organization's grant.
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";

/** A role column's rank, as rankOf counts it. `column` is always a constant in this file. */
function roleRank(column: string): string {
  return (
    "CASE " +
    column +
    " WHEN 'read' THEN 1 WHEN 'triage' THEN 2 WHEN 'write' THEN 3" +
    " WHEN 'maintain' THEN 4 WHEN 'admin' THEN 5 ELSE 0 END"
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
    // owner's agent holds no role from ownership: it holds what it's granted (rev-authority's A-339;
    // docs/using/agents.md).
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
      "COALESCE((SELECT MAX(" +
      roleRank("g.role") +
      ") FROM team_grants g" +
      " JOIN team_members tm ON tm.team_id = g.team_id" +
      " JOIN accounts o ON o.account_id = r.owner_id AND o.kind = 'Organization'" +
      " WHERE g.repo_id = r.repo_id AND tm.account_id = ?), 0))",
    binds: 2,
  },
  direct: {
    sql:
      "COALESCE((SELECT " +
      roleRank("a.role") +
      " FROM access a WHERE a.repo_id = r.repo_id AND a.account_id = ?), 0)",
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

/** A link that limits nothing: above every role's rank. */
const NO_LIMIT = 6;

/**
 * Whether link `i` of `accounts` (a principal, then its chain) acts with its maker's role: an agent
 * another agent made. What a person makes holds only what it's given.
 */
const inherits = (accounts: readonly number[], i: number): boolean => {
  const maker = accounts[i + 1];
  return maker !== undefined && isAgentId(maker);
};

/**
 * An organization's agent homed here, in a repository the organization owns: its grant is its role
 * there (platform-lead's decision: a second wall, a role beside the grant, is one too many; the
 * grant is the narrower, audited one, and whoever gave it had to hold it). It binds the account
 * once.
 */
const GRANTED_HERE =
  "EXISTS (SELECT 1 FROM agent_grants ga" +
  " JOIN accounts aa ON aa.account_id = ga.account_id AND aa.kind = 'Bot' AND aa.owner_id = r.owner_id" +
  " JOIN accounts ao ON ao.account_id = r.owner_id AND ao.kind = 'Organization'" +
  " WHERE ga.account_id = ?)";

/**
 * The rank an agent's grant here gives on `r` (it binds the account once): none where it doesn't
 * name the repository; admin with administration: write; write with any write; else read. An agent
 * with no grant (NULL limits) reads what the organization's members read under its base role, and
 * nothing more (product-head): whoever left it unset meant its roles to be the limit, never that it
 * has none. The grant's scopes still decide each act (repo/can.ts); this is only the role they act
 * within, and its chain caps it.
 */
const GRANT_RANK =
  "COALESCE((SELECT CASE WHEN g.limits IS NULL THEN MIN(1, COALESCE((SELECT " +
  roleRank("b.role") +
  " FROM base b WHERE b.id = 1), 0))" +
  " WHEN NOT (json_extract(g.limits, '$.repos') = 'all'" +
  " OR EXISTS (SELECT 1 FROM json_each(g.limits, '$.repos') j WHERE j.value = r.repo_id)) THEN 0" +
  " WHEN json_extract(g.limits, '$.scopes.administration') = 'write' THEN 5" +
  " WHEN EXISTS (SELECT 1 FROM json_each(g.limits, '$.scopes') s WHERE s.value = 'write') THEN 3" +
  " ELSE 1 END FROM agent_grants g WHERE g.account_id = ?), 0)";

/**
 * One link's rank where `r` is a `repos` row. An organization's agent in its organization's
 * repositories has its grant's (GRANT_RANK), however it was made, and none shut out. Otherwise, an
 * agent that an agent made needs no role of its own: with none, it doesn't lower its maker's, which
 * the chain's next link gives. With one, it counts as anyone's (the lower wins); shut out of the
 * repository, it has none, whatever its maker has.
 */
function linkRank(
  accounts: readonly number[],
  i: number,
  options: RankOptions,
): RankSql {
  const id = accounts[i] ?? 0;
  const other = otherLinkRank(accounts, i, options);
  if (!isAgentId(id)) return other;
  return {
    sql:
      "(CASE WHEN " +
      GRANTED_HERE +
      " THEN (CASE WHEN EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = r.repo_id" +
      " AND so.account_id = ?) THEN " +
      (options.public ? TERMS.public.sql : "0") +
      " ELSE " +
      (options.public
        ? "MAX(" + GRANT_RANK + ", " + TERMS.public.sql + ")"
        : GRANT_RANK) +
      " END) ELSE " +
      other.sql +
      " END)",
    args: [id, id, id, ...other.args],
  };
}

/** A link's rank as it is for any account but an organization's agent in its own repositories. */
function otherLinkRank(
  accounts: readonly number[],
  i: number,
  options: RankOptions,
): RankSql {
  const id = accounts[i] ?? 0;
  if (!inherits(accounts, i)) {
    const rank = reachRank(options);
    return { sql: rank.sql, args: rank.args(id) };
  }
  // Public reach alone is no role: it's neither counted as one here, nor lost with one.
  const own = reachRank({ public: false, direct: true });
  return {
    sql:
      "(CASE WHEN EXISTS (SELECT 1 FROM shut_out so WHERE so.repo_id = r.repo_id" +
      " AND so.account_id = ?) THEN " +
      (options.public ? TERMS.public.sql : "0") +
      " ELSE COALESCE(NULLIF(" +
      own.sql +
      ", 0), " +
      String(NO_LIMIT) +
      ") END)",
    args: [id, ...own.args(id)],
  };
}

/**
 * Link `i` as the lowest-over-chain rule counts it. An organization's agent above, in the
 * organization's repositories, caps nothing (#105). An agent above an agent of the chain that made
 * the repository (agent_made_repos) neither raises nor lowers the rank there: a chain answers for
 * an agent, it doesn't own what the agent makes (product-head), so the maker keeps what it made
 * whatever the agents above it reach. The person at the chain's root still caps it, so an agent
 * whose person leaves loses what it made too (rev-auth).
 */
function chainLinkRank(
  accounts: readonly number[],
  i: number,
  options: RankOptions,
): RankSql {
  const id = accounts[i] ?? 0;
  const below = accounts.slice(0, i).filter(isAgentId);
  if (!isAgentId(id) || below.length === 0)
    return linkRank(accounts, i, options);
  // An agent above whose grant is its role here (GRANTED_HERE) caps nothing: grants don't nest
  // (#105), so the agent's own grant and the person at the root decide, and a person's choice
  // reaches the agents below as their own grants (auth's tree narrow).
  const other = otherLinkRank(accounts, i, options);
  return {
    sql:
      "(CASE WHEN " +
      GRANTED_HERE +
      " THEN " +
      String(NO_LIMIT) +
      // The agents below, one bind (DO SQL binds 100 at most, and a chain has MAX_CHAIN links).
      " WHEN EXISTS (SELECT 1 FROM agent_made_repos m WHERE m.repo_id = r.repo_id" +
      " AND m.agent_id IN (SELECT value FROM json_each(?))) THEN " +
      String(NO_LIMIT) +
      " ELSE " +
      other.sql +
      " END)",
    args: [id, JSON.stringify(below), ...other.args],
  };
}

/**
 * The lowest rank over a principal and each link of its chain, as SQL over a `repos` row `r` (a
 * list computes it per row). One account's is its own rank; MIN over several is SQLite's scalar
 * MIN, which a single argument would make an aggregate.
 */
function lowestRank(
  accounts: readonly number[],
  options: RankOptions,
): RankSql {
  const links = accounts.map((_, i) => chainLinkRank(accounts, i, options));
  const args = links.flatMap((l) => l.args);
  const [only] = links;
  if (only !== undefined && links.length === 1) return only;
  return { sql: "MIN(" + links.map((l) => l.sql).join(", ") + ")", args };
}

/** The lowest rank over a principal and its chain on one repository (0 when it isn't here). */
function chainRankOn(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  options: RankOptions,
): number {
  const rank = lowestRank(accounts, options);
  const row = sql
    .exec<{ readonly rank: number }>(
      "SELECT " + rank.sql + " AS rank FROM repos r WHERE r.repo_id = ?",
      ...rank.args,
      repoId,
    )
    .toArray()[0];
  return row?.rank ?? 0;
}

/**
 * The branch or path limits on a principal and its chain, as its requests were held to them: each
 * account's own row's, where no other source gave it write. Each list once, as stored.
 */
function limitsOn(
  sql: SqlStorage,
  repoId: number,
  accounts: readonly number[],
  of: "refs" | "paths",
): string[] {
  const held = new Set<string>();
  for (const id of accounts) {
    const limit = sql
      .exec<{ readonly limit: string | null }>(
        "SELECT " +
          of +
          ' AS "limit" FROM access WHERE repo_id = ? AND account_id = ?',
        repoId,
        id,
      )
      .toArray()[0]?.limit;
    if (
      typeof limit === "string" &&
      chainRankOn(sql, repoId, [id], { public: true, direct: false }) < 3
    )
      held.add(limit);
  }
  return [...held];
}

export { chainRankOn, limitsOn };

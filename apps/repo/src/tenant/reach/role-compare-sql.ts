// What the comparison of the two role rules reads (role-compare-ops.ts): the agents here with who made
// them, what an agent had from a team or the base role, and the rows the conversion gives. The whole
// comparison goes when the new rule lands: this file, role-compare-ops.ts, the conversion's copy, its
// route, and auth's cron step (role-compare.ts) with its table.
import type { SqlStorage } from "@cloudflare/workers-types";
import { AGENT_IDS } from "@githost/directory/read";
import CONVERSION from "./role-compare-access-set.sql";
import type * as Reach from "./reach.ts";

/** An agent with a fact here, and the accounts above it, its maker first, as this Tenant knows them. */
interface Compared {
  readonly id: number;
  readonly chain: readonly number[];
  /** The repositories its grant names; null where it names none, or isn't known here. */
  readonly names: readonly number[] | null;
}

/** Where an agent with any fact here is found, by id: each a seek, or a scan of a table of the Tenant's own. */
const SOURCES = [
  "SELECT MIN(account_id) AS id FROM accounts WHERE kind = 'Bot' AND account_id > ?",
  "SELECT MIN(account_id) AS id FROM access WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM members WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM team_members WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM agent_grants WHERE account_id > ?",
  "SELECT MIN(account_id) AS id FROM made_agents WHERE account_id > ?",
] as const;

/** The ids in a JSON list. */
function idsOf(json: string): number[] {
  const list: unknown = JSON.parse(json);
  return Array.isArray(list)
    ? list.filter((x): x is number => Number.isSafeInteger(x))
    : [];
}

/** The next agent with a fact here past `after`, by id; undefined past the last. */
function nextAgent(sql: SqlStorage, after: number): Compared | undefined {
  const from = Math.max(after, AGENT_IDS - 1);
  let id: number | null = null;
  for (const source of SOURCES) {
    const found = sql.exec<{ id: number | null }>(source, from).one().id;
    if (found !== null && (id === null || found < id)) id = found;
  }
  if (id === null) return undefined;
  const { chain, names } = sql
    .exec<{ chain: string; names: string | null }>(
      "SELECT " +
        CHAIN +
        " AS chain, " +
        NAMES +
        " AS names FROM (SELECT ?1 AS id) i " +
        CHAIN_FROM +
        GRANT_FROM,
      id,
    )
    .one();
  return {
    id,
    chain: idsOf(chain),
    names: names === null ? null : idsOf(names),
  };
}

const CHAIN_FROM =
  "LEFT JOIN accounts a ON a.account_id = i.id LEFT JOIN made_agents m ON m.account_id = i.id";
const CHAIN =
  "CASE WHEN json_valid(m.chain) AND json_type(m.chain) = 'array' THEN m.chain" +
  " WHEN json_valid(a.chain) AND json_type(a.chain) = 'array' THEN a.chain ELSE '[]' END";

const GRANT_FROM = " LEFT JOIN agent_grants g ON g.account_id = i.id";
const NAMES =
  "CASE WHEN m.seen_at IS NOT NULL THEN m.repos" +
  " WHEN json_type(g.limits, '$.repos') = 'array' THEN json_extract(g.limits, '$.repos') END";

/** A repository here, as the list says it. */
type RepoHere = {
  readonly repoId: number;
  readonly name: string;
  readonly ownerId: number;
  readonly visibility: string;
};

function reposHere(sql: SqlStorage): RepoHere[] {
  return sql
    .exec<RepoHere>(
      "SELECT repo_id AS repoId, name, owner_id AS ownerId, visibility FROM repos ORDER BY repo_id",
    )
    .toArray();
}

/** An account as this Tenant knows it, if it does. */
function known(
  sql: SqlStorage,
  accountId: number,
):
  | {
      readonly login: string;
      readonly kind: string;
      readonly ownerId: number | null;
    }
  | undefined {
  return sql
    .exec<{
      readonly login: string;
      readonly kind: string;
      readonly ownerId: number | null;
    }>(
      "SELECT login, kind, owner_id AS ownerId FROM accounts WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
}

/** The repositories an agent's teams have a role on. */
function teamRepos(sql: SqlStorage, accountId: number): Set<number> {
  return new Set(
    sql
      .exec<{ readonly repoId: number }>(
        "SELECT DISTINCT g.repo_id AS repoId FROM team_members tm JOIN team_grants g ON g.team_id = tm.team_id " +
          "WHERE tm.account_id = ?",
        accountId,
      )
      .toArray()
      .map((r) => r.repoId),
  );
}

/** Whether an agent has the base role: a member, or an organization's own with no grant to say less. */
function hasBase(sql: SqlStorage, accountId: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM base b WHERE b.id = 1 AND b.role IS NOT NULL AND (" +
          "EXISTS (SELECT 1 FROM members m WHERE m.account_id = ?1) OR EXISTS (" +
          "SELECT 1 FROM agent_grants g JOIN accounts a ON a.account_id = g.account_id JOIN tenant t " +
          "ON t.tenant_id = a.owner_id WHERE g.account_id = ?1 AND g.limits IS NULL AND t.kind = 'Organization'))",
        accountId,
      )
      .toArray().length > 0
  );
}

/** What an agent holds once it's converted: its rows, what it's kept out of, and "all of". */
interface Converted {
  readonly all: {
    readonly role: Reach.Role;
    readonly giverRoot: number | null;
  } | null;
  readonly rows: ReadonlyMap<number, ConvertedRow>;
  readonly out: ReadonlySet<number>;
}

type ConvertedRow = {
  readonly repoId: number;
  readonly role: Reach.Role;
  readonly refs: string | null;
  readonly paths: string | null;
  readonly giverRoot: number | null;
};

/** The conversion run here. Only inside a transaction that's put back (role-compare-ops.ts). */
function convert(sql: SqlStorage): void {
  sql.exec(CONVERSION);
}

/** `accountId`'s rows as the conversion left them, after `convert`. */
function converted(sql: SqlStorage, accountId: number): Converted {
  const all = sql
    .exec<{ readonly role: Reach.Role; readonly giverRoot: number | null }>(
      "SELECT role, giver_root AS giverRoot FROM agent_all WHERE account_id = ?",
      accountId,
    )
    .toArray()[0];
  const rows = sql
    .exec<ConvertedRow>(
      "SELECT repo_id AS repoId, role, refs, paths, giver_root AS giverRoot FROM access WHERE account_id = ?",
      accountId,
    )
    .toArray();
  const out = sql
    .exec<{ readonly repoId: number }>(
      "SELECT repo_id AS repoId FROM shut_out WHERE account_id = ?",
      accountId,
    )
    .toArray();
  return {
    all: all ?? null,
    rows: new Map(rows.map((r) => [r.repoId, r])),
    out: new Set(out.map((r) => r.repoId)),
  };
}

export type { Compared, Converted, RepoHere };
export { convert, converted, hasBase, known, nextAgent, reposHere, teamRepos };

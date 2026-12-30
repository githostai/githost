// The agents aspect's DO SQL: AgentStanding, one row at an agent's object, by primary key.
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ChainSince from "@githost/lib/chain-since";
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import { MAX_AGENT_ID } from "@githost/directory/read";
import type { Migration } from "@githost/lib/migrate";
import migration0017 from "../../migrations/agents/0017-tables.sql";
import migration0018 from "../../migrations/agents/0018-owner-demoted.sql";
import migration0019 from "../../migrations/agents/0019-no-retell.sql";
import migration0020 from "../../migrations/agents/0020-walks-kept.sql";
import migration0021 from "../../migrations/agents/0021-may-start.sql";
import migration0022 from "../../migrations/agents/0022-standing.sql";
import migration0023 from "../../migrations/agents/0023-live-count.sql";
import migration0024 from "../../migrations/agents/0024-revoked-count.sql";
import migration0025 from "../../migrations/agents/0025-by-state.sql";
import migration0026 from "../../migrations/agents/0026-path-by-state.sql";
import since0001 from "../../migrations/chain-since/0001-initial.sql";
import * as Agents from "./agents.ts";

/** The agents aspect's migrations, spread into the Domain's list. Append only. */
const agentsMigrations: readonly Migration[] = [
  { aspect: "agents", version: 17, name: "tables", sql: migration0017 },
  { aspect: "agents", version: 18, name: "owner-demoted", sql: migration0018 },
  { aspect: "agents", version: 19, name: "no-retell", sql: migration0019 },
  { aspect: "agents", version: 20, name: "walks-kept", sql: migration0020 },
  { aspect: "agents", version: 21, name: "may-start", sql: migration0021 },
  { aspect: "agents", version: 22, name: "standing", sql: migration0022 },
  { aspect: "agents", version: 23, name: "live-count", sql: migration0023 },
  { aspect: "agents", version: 24, name: "revoked-count", sql: migration0024 },
  { aspect: "agents", version: 25, name: "by-state", sql: migration0025 },
  {
    aspect: "agents",
    version: 26,
    name: "path-by-state",
    sql: migration0026,
  },
  // A table of its own, so an aspect of its own.
  { aspect: "chain-since", version: 1, name: "initial", sql: since0001 },
];

const OWNED_COLUMNS =
  "accountId, name, nameLc, displayName, creatorId, createdAt, made, revokedAt, placeholder";

/** An owned agent as stored: made as 0 or 1. */
type OwnedRow = {
  accountId: number;
  name: string;
  nameLc: string;
  displayName: string;
  creatorId: number;
  createdAt: number;
  made: number;
  revokedAt: number | null;
  placeholder: number;
};

/** One of the owner's agents, at the owner's object. */
interface Owned {
  readonly accountId: number;
  readonly name: string;
  readonly displayName: string;
  readonly creatorId: number;
  readonly createdAt: number;
  readonly made: boolean;
  readonly revokedAt: number | null;
  /** A placeholder for an identity from before githost: retired from the start (POST /agents/placeholders). */
  readonly placeholder: boolean;
}

function fromOwnedRow(row: OwnedRow): Owned {
  return {
    accountId: row.accountId,
    name: row.name,
    displayName: row.displayName,
    creatorId: row.creatorId,
    createdAt: row.createdAt,
    made: row.made === 1,
    revokedAt: row.revokedAt,
    placeholder: row.placeholder === 1,
  };
}

/** The owner's live agent by name (any case), made or under way; undefined when none. */
function selectLiveByName(sql: SqlStorage, name: string): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "SELECT " +
        OWNED_COLUMNS +
        " FROM OwnedAgent WHERE nameLc = ? AND retiredAt IS NULL",
      name.toLowerCase(),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/** Whether a retired agent of this owner had `name` (never taken again). */
function retiredNameHeld(sql: SqlStorage, name: string): boolean {
  return (
    sql
      .exec<{ accountId: number }>(
        "SELECT accountId FROM OwnedAgent WHERE nameLc = ? AND retiredAt IS NOT NULL LIMIT 1",
        name.toLowerCase(),
      )
      .toArray().length > 0
  );
}

/** The owner's retired agent that had `name` (any case), placeholder or real; undefined when none. */
function selectRetiredByName(sql: SqlStorage, name: string): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "SELECT " +
        OWNED_COLUMNS +
        " FROM OwnedAgent WHERE nameLc = ? AND retiredAt IS NOT NULL ORDER BY retiredAt LIMIT 1",
      name.toLowerCase(),
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/** One of the owner's agents by id, made or under way, live or revoked; undefined when none. */
function selectOwned(sql: SqlStorage, accountId: number): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "SELECT " + OWNED_COLUMNS + " FROM OwnedAgent WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/** What the attempt that made it asked for, or may have, while it's half made; null: not known. */
const selectAsking = (sql: SqlStorage, accountId: number): string | null =>
  sql
    .exec<{ asking: string | null }>(
      "SELECT asking FROM OwnedAgent WHERE accountId = ?",
      accountId,
    )
    .one().asking;

function setAsking(
  sql: SqlStorage,
  accountId: number,
  asking: string | null,
): void {
  sql.exec(
    "UPDATE OwnedAgent SET asking = ? WHERE accountId = ?",
    asking,
    accountId,
  );
}

/** Hold a name and an id for an agent whose construction is starting. */
function insertOwned(
  sql: SqlStorage,
  owned: Omit<Owned, "made" | "revokedAt">,
): Owned {
  return fromOwnedRow(
    sql
      .exec<OwnedRow>(
        "INSERT INTO OwnedAgent (" +
          OWNED_COLUMNS +
          ") VALUES (?, ?, ?, ?, ?, ?, 0, NULL, ?) RETURNING " +
          OWNED_COLUMNS,
        owned.accountId,
        owned.name,
        owned.name.toLowerCase(),
        owned.displayName,
        owned.creatorId,
        owned.createdAt,
        owned.placeholder ? 1 : 0,
      )
      .one(),
  );
}

/** An agent whose construction was refused: its name and id are let go. */
function deleteUnmade(sql: SqlStorage, accountId: number): void {
  sql
    .exec(
      "DELETE FROM OwnedAgent WHERE accountId = ? AND made = 0 RETURNING accountId",
      accountId,
    )
    .toArray();
}

/**
 * A placeholder is constructed: made, and retired as of `at` (its name held for good, as a retired
 * agent's is). It never counts among the owner's live agents. Undefined when it was made already.
 */
function markPlaceholderMade(
  sql: SqlStorage,
  accountId: number,
  at: number,
): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "UPDATE OwnedAgent SET made = 1, retiredAt = ?, markedAt = ? " +
        "WHERE accountId = ? AND made = 0 AND placeholder = 1 RETURNING " +
        OWNED_COLUMNS,
      at,
      at,
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromOwnedRow(row);
}

/**
 * The agent is constructed: it counts among the owner's live agents, and is listed under its creator's path when
 * the creator is one of them. One statement sets both, so each index of live agents by path is written once.
 */
function markMade(sql: SqlStorage, accountId: number): Owned | undefined {
  const row = sql
    .exec<OwnedRow>(
      "UPDATE OwnedAgent SET made = 1, path = coalesce((SELECT c.path FROM OwnedAgent c " +
        "WHERE c.accountId = OwnedAgent.creatorId AND c.made = 1 AND c.retiredAt IS NULL), '') || ? " +
        "WHERE accountId = ? AND made = 0 RETURNING " +
        OWNED_COLUMNS,
      pathSegment(accountId),
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  bumpCounts(sql, 1, 0);
  bumpCreated(sql, row.creatorId, 1);
  return fromOwnedRow(row);
}

/** One id's segment of a path: 16 hex digits, so paths sort as the chain does, siblings by id. */
function pathSegment(accountId: number): string {
  return accountId.toString(16).padStart(16, "0");
}

/** The characters of one path segment. */
const SEGMENT = 16;

/** The first id after a subtree's prefix: no hex digit sorts after "g". */
const PATH_END = "g";

/** The owner's counts, moved with the row they count: its agents not retired, and how many of those are
 * revoked. Never below 0, which would fail a retirement. */
function bumpCounts(
  sql: SqlStorage,
  live: 1 | 0 | -1,
  revoked: 1 | 0 | -1,
): void {
  if (live === 0 && revoked === 0) return;
  sql
    .exec(
      "UPDATE AgentIds SET live = max(live + ?, 0), revoked = max(revoked + ?, 0) WHERE id = 1 RETURNING id",
      live,
      revoked,
    )
    .one();
}

/** A creator's count of live agents it made, moved by `by` (a creator this owner doesn't hold: none). */
function bumpCreated(sql: SqlStorage, creatorId: number, by: 1 | -1): void {
  sql
    .exec(
      "UPDATE OwnedAgent SET created = max(created + ?, 0) WHERE accountId = ? RETURNING accountId",
      by,
      creatorId,
    )
    .toArray();
}

/** A page of the owner's made, live agents by name, after `after` (lower-cased), at most `limit` + 1. */
function pageOwned(
  sql: SqlStorage,
  after: string | null,
  limit: number,
  creatorId: number | null = null,
  skip = 0,
): Listing[] {
  const rows =
    creatorId === null
      ? sql.exec<ListingRow>(
          "SELECT " +
            OWNED_COLUMNS +
            ", " +
            LISTING_COLUMNS +
            " FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 AND nameLc > ? " +
            "ORDER BY nameLc LIMIT ? OFFSET ?",
          (after ?? "").toLowerCase(),
          limit + 1,
          skip,
        )
      : sql.exec<ListingRow>(
          "SELECT " +
            OWNED_COLUMNS +
            ", " +
            LISTING_COLUMNS +
            " FROM OwnedAgent WHERE creatorId = ? AND retiredAt IS NULL AND made = 1 " +
            "AND nameLc > ? ORDER BY nameLc LIMIT ? OFFSET ?",
          creatorId,
          (after ?? "").toLowerCase(),
          limit + 1,
          skip,
        );
  return rows.toArray().map(fromListingRow);
}

/** The owner's made, live agents that can work, or the revoked, each from an index of its own. */
const inState = (revoked: boolean): string =>
  revoked
    ? " FROM OwnedAgent INDEXED BY OwnedAgentRevoked WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NOT NULL"
    : " FROM OwnedAgent INDEXED BY OwnedAgentActive WHERE retiredAt IS NULL AND made = 1 AND revokedAt IS NULL";

/** A page of the owner's made, live agents that are revoked, or that aren't, as pageOwned's. */
function pageByState(
  sql: SqlStorage,
  revoked: boolean,
  after: string | null,
  limit: number,
): Listing[] {
  return sql
    .exec<ListingRow>(
      "SELECT " +
        OWNED_COLUMNS +
        ", " +
        LISTING_COLUMNS +
        inState(revoked) +
        " AND nameLc > ? ORDER BY nameLc LIMIT ?",
      (after ?? "").toLowerCase(),
      limit + 1,
    )
    .toArray()
    .map(fromListingRow);
}

/** Of the first `within` names of one state, those with `part` (lower-cased) in them. */
function selectNamed(
  sql: SqlStorage,
  revoked: boolean,
  part: string,
  within: number,
): { readonly accountId: number; readonly nameLc: string }[] {
  return sql
    .exec<{ accountId: number; nameLc: string }>(
      "SELECT accountId, nameLc FROM (SELECT accountId, nameLc" +
        inState(revoked) +
        " ORDER BY nameLc LIMIT ?) WHERE instr(nameLc, ?) > 0",
      within,
      part,
    )
    .toArray();
}

/** These of the owner's agents where its tree has them, in the order asked. */
function selectListings(sql: SqlStorage, ids: readonly number[]): Listing[] {
  return sql
    .exec<ListingRow>(
      "SELECT " +
        OWNED_COLUMNS +
        ", " +
        LISTING_COLUMNS +
        " FROM (SELECT value AS asked, key AS place FROM json_each(?)) CROSS JOIN OwnedAgent ON accountId = asked ORDER BY place",
      JSON.stringify(ids),
    )
    .toArray()
    .map(fromListingRow);
}

/** An agent in a tree's page: how deep below its root, its path there (the cursor), its children. */
interface InTree extends Owned {
  readonly depth: number;
  readonly path: string;
  /** How many live agents it made: past the depth asked, where to look further. */
  readonly children: number;
  /** Who made the root it's under: the person heading its chain (a retired agent's id, where one made it). */
  readonly top: number | null;
}

/** The path of one of this owner's live agents; undefined when it has none here. */
function selectPath(sql: SqlStorage, accountId: number): string | undefined {
  return (
    sql
      .exec<{ path: string | null }>(
        "SELECT path FROM OwnedAgent WHERE accountId = ? AND made = 1 AND retiredAt IS NULL",
        accountId,
      )
      .toArray()[0]?.path ?? undefined
  );
}

/** The ids of a path, root first. */
function idsOfPath(path: string): number[] {
  const ids: number[] = [];
  for (let i = 0; i + SEGMENT <= path.length; i += SEGMENT)
    ids.push(Number.parseInt(path.slice(i, i + SEGMENT), 16));
  return ids;
}

/** How many agents of this owner are above the one at `path`. */
function depthOfPath(path: string): number {
  return Math.max(path.length / SEGMENT - 1, 0);
}

/**
 * The made, live agents below `under` (made by it, by those, and so on), at most `depth` levels
 * down, in path order (the chain, siblings as they were made), after the cursor `after` (a page's
 * last path), at most `limit` + 1. `under` null: every agent from the top. One range of the path
 * index: rows read follow the page, never the tree. Below `depth` levels the range is read and
 * skipped, so a shallow page of a deep tree reads more; the pages ask MAX depth. `active`: only those that aren't
 * revoked, by an index of their own; one below a revoked agent is still there.
 */
function pageTree(
  sql: SqlStorage,
  under: number | null,
  depth: number,
  after: string | null,
  limit: number,
  active: boolean,
): InTree[] {
  const prefix = under === null ? "" : selectPath(sql, under);
  if (prefix === undefined) return [];
  const from = after !== null && after > prefix ? after : prefix;
  const maxLength = prefix.length + depth * SEGMENT;
  const rows = sql
    .exec<OwnedRow & { path: string; created: number }>(
      "SELECT " +
        OWNED_COLUMNS +
        ", path, created FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 " +
        (active ? "AND revokedAt IS NULL " : "") +
        "AND path > ? AND path < ? AND length(path) <= ? ORDER BY path LIMIT ?",
      from,
      prefix + PATH_END,
      maxLength,
      limit + 1,
    )
    .toArray();
  // Who made each root: on the page itself, which is in path order, but for the one it starts inside.
  const tops = new Map(rows.map((r) => [r.accountId, r.creatorId]));
  const roots = new Set(rows.map((r) => idsOfPath(r.path)[0] ?? r.accountId));
  for (const [id, creatorId] of selectCreators(
    sql,
    [...roots].filter((id) => !tops.has(id)),
  ))
    tops.set(id, creatorId);
  const base = under === null ? 0 : depthOfPath(prefix) + 1;
  return rows.map((r) => {
    const root = idsOfPath(r.path)[0] ?? r.accountId;
    return {
      ...fromOwnedRow(r),
      depth: depthOfPath(r.path) - base + 1,
      path: r.path,
      children: r.created,
      top: tops.get(root) ?? null,
    };
  });
}

/** The most revoked agents counted below one: past it, that many or more is all that's known. */
const REVOKED_COUNTED = 100;

/** How many below `under`, at most `depth` levels down, are revoked: at most REVOKED_COUNTED. One deeper is read and not counted, as pageTree has it. */
function countRevokedBelow(
  sql: SqlStorage,
  under: number | null,
  depth: number,
): number {
  const prefix = under === null ? "" : selectPath(sql, under);
  if (prefix === undefined) return 0;
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM (SELECT 1 FROM OwnedAgent WHERE retiredAt IS NULL AND made = 1 " +
        "AND revokedAt IS NOT NULL AND path > ? AND path < ? AND length(path) <= ? LIMIT ?)",
      prefix,
      prefix + PATH_END,
      prefix.length + depth * SEGMENT,
      REVOKED_COUNTED,
    )
    .one().n;
}

/** Each of these agents' creators (one row each). */
function selectCreators(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, number> {
  if (ids.length === 0) return new Map();
  const rows = sql
    .exec<{ accountId: number; creatorId: number }>(
      "SELECT accountId, creatorId FROM OwnedAgent WHERE accountId IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray();
  return new Map(rows.map((r) => [r.accountId, r.creatorId]));
}

// ---- The owner's tree (docs/contributing/agents.md#the-row-every-list-reads): its order and counts are here; each agent's state is
// its home Tenant's listing row (account/run, account/spend, account/standing), read by id. 0010's
// state columns are no longer written or read; a later landing drops them.

/** The tree's columns past the owned ones. */
const LISTING_COLUMNS = "path, created";

type ListingRow = OwnedRow & {
  readonly path: string | null;
  readonly created: number;
};

/** One of the owner's agents where its tree has it: its path, depth and how many it made. */
interface Listing extends Owned {
  readonly path: string;
  readonly depth: number;
  readonly created: number;
}

function fromListingRow(row: ListingRow): Listing {
  const path = row.path ?? pathSegment(row.accountId);
  return {
    ...fromOwnedRow(row),
    path,
    depth: depthOfPath(path),
    created: row.created,
  };
}

/** One of the owner's made agents, live or not, where its tree has it; undefined when none. */
function selectListing(
  sql: SqlStorage,
  accountId: number,
): Listing | undefined {
  const row = sql
    .exec<ListingRow>(
      "SELECT " +
        OWNED_COLUMNS +
        ", " +
        LISTING_COLUMNS +
        " FROM OwnedAgent WHERE accountId = ? AND made = 1",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromListingRow(row);
}

/**
 * The agent told where its live session runs (session/listed, for RunnerPlacement): true when
 * `generation` is newer than the last kept, which it now is; false for an older one, or an agent
 * this owner hasn't made.
 */
function putGeneration(
  sql: SqlStorage,
  agentId: number,
  generation: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE OwnedAgent SET listedGeneration = ? WHERE accountId = ? AND made = 1 " +
          "AND listedGeneration < ? RETURNING accountId",
        generation,
        agentId,
        generation,
      )
      .toArray().length === 1
  );
}

/** The next `limit` of the agents the owner made, retired ones too, above `after`, by id. */
function selectMadeAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM OwnedAgent WHERE accountId > ? AND made = 1 ORDER BY accountId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/** Whether `id` is below `above`: made by it, or by one it made, and so on (MAX_CLAIMS_CHAIN up). */
function isBelow(sql: SqlStorage, id: number, above: number): boolean {
  return (
    sql
      .exec(
        "WITH RECURSIVE Up (headId, depth) AS (" +
          "SELECT creatorId, 1 FROM OwnedAgent WHERE accountId = ? " +
          "UNION ALL SELECT o.creatorId, Up.depth + 1 FROM Up JOIN OwnedAgent o " +
          "ON o.accountId = Up.headId WHERE Up.depth < ?) " +
          "SELECT 1 FROM Up WHERE headId = ? LIMIT 1",
        id,
        MAX_CLAIMS_CHAIN,
        above,
      )
      .toArray().length > 0
  );
}

/** How many live agents `creatorId` made here (the by-creator index). */
function selectCreatedCount(sql: SqlStorage, creatorId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM OwnedAgent WHERE creatorId = ? AND retiredAt IS NULL AND made = 1",
      creatorId,
    )
    .one().n;
}

/** How many of the owner's agents can work, and how many are revoked (kept). */
function selectByState(sql: SqlStorage): {
  readonly active: number;
  readonly revoked: number;
} {
  return sql
    .exec<{ active: number; revoked: number }>(
      "SELECT live - revoked AS active, revoked FROM AgentIds WHERE id = 1",
    )
    .one();
}

/** How many of the owner's agents take up room at its limits: neither retired nor revoked (kept). */
function selectWorkingCount(sql: SqlStorage): number {
  return sql
    .exec<{ working: number }>(
      "SELECT live - revoked AS working FROM AgentIds WHERE id = 1",
    )
    .one().working;
}

/** How many agents the owner's list has: those not retired, the revoked among them (kept). */
function selectLiveCount(sql: SqlStorage): number {
  return sql
    .exec<{ live: number }>("SELECT live FROM AgentIds WHERE id = 1")
    .one().live;
}

/** The next id from the owner's current block, or undefined when the block is spent. */
function takeId(sql: SqlStorage): number | undefined {
  // A block from before ids were kept under GraphQL's Int (directory LEGACY_AGENT_IDS) gives out no
  // more: the next agent takes a new block, so its id fits.
  return sql
    .exec<{ taken: number }>(
      "UPDATE AgentIds SET next = next + 1 WHERE id = 1 AND next <= last AND next <= ? RETURNING next - 1 AS taken",
      MAX_AGENT_ID,
    )
    .toArray()[0]?.taken;
}

/** A new block from the directory: its ids first..last, from now on. */
function setBlock(sql: SqlStorage, first: number, last: number): void {
  sql
    .exec(
      "UPDATE AgentIds SET next = ?, last = ? WHERE id = 1 RETURNING id",
      first,
      last,
    )
    .one();
}

/** The current block gives out no more ids: the next agent takes a new one (setBlock). */
function spendBlock(sql: SqlStorage): void {
  sql.exec("UPDATE AgentIds SET next = last + 1 WHERE id = 1 AND next <= last");
}

type StandingRow = {
  version: number;
  mayStart: number;
  models: string | null;
  effort: string | null;
};

const STANDING_COLUMNS = "version, mayStart, models, effort";

/** A stored limit: written from a checked one, so a failure is a damaged row. */
function fromStandingRow(row: StandingRow): Agents.Standing {
  const models = Agents.readModels(
    row.models === null ? null : JSON.parse(row.models),
  );
  if (models !== null && "why" in models)
    throw new Error("AgentStanding: malformed models");
  return {
    version: row.version,
    mayStart: row.mayStart === 1,
    models,
    effort: row.effort,
  };
}

/** What the agent may do, as its Account keeps it; undefined when the row is missing (not an agent). */
function selectStanding(
  sql: SqlStorage,
  accountId: number,
): Agents.Standing | undefined {
  const row = sql
    .exec<StandingRow>(
      "SELECT " + STANDING_COLUMNS + " FROM AgentStanding WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromStandingRow(row);
}

/** An agent is made, at version 0. */
function insertStanding(
  sql: SqlStorage,
  accountId: number,
  starts: Agents.Starts,
): void {
  sql
    .exec(
      "INSERT INTO AgentStanding (accountId, version, mayStart, models, effort) VALUES (?, 0, ?, ?, ?) RETURNING accountId",
      accountId,
      starts.mayStart ? 1 : 0,
      starts.models === null ? null : JSON.stringify(starts.models),
      starts.effort,
    )
    .one();
}

/** Its version goes up to `version`. */
function setVersion(sql: SqlStorage, accountId: number, version: number): void {
  sql
    .exec(
      "UPDATE AgentStanding SET version = ? WHERE accountId = ? RETURNING accountId",
      version,
      accountId,
    )
    .one();
}

/** Whether it may start agents, and on what (githost#236, #530). It applies to this agent alone. */
function setStarts(
  sql: SqlStorage,
  accountId: number,
  starts: Agents.Starts,
): void {
  sql
    .exec(
      "UPDATE AgentStanding SET mayStart = ?, models = ?, effort = ? WHERE accountId = ? RETURNING accountId",
      starts.mayStart ? 1 : 0,
      starts.models === null ? null : JSON.stringify(starts.models),
      starts.effort,
      accountId,
    )
    .one();
}

/** An agent's place in its tree, at its own object. */
interface Tree {
  readonly creatorId: number;
  /** Creator first, up to the root. */
  readonly chain: readonly number[];
}

type TreeRow = { creatorId: number; chain: string };

function decodeChain(text: string): number[] {
  const value: unknown = JSON.parse(text);
  const list: readonly unknown[] = Array.isArray(value) ? value : [];
  const ids = list.filter((v): v is number => typeof v === "number");
  if (!Array.isArray(value) || ids.length !== list.length)
    throw new Error("tree row: malformed chain");
  return ids;
}

/** The agent's tree row; undefined for an account that isn't an agent. */
function selectTree(sql: SqlStorage, accountId: number): Tree | undefined {
  const row = sql
    .exec<TreeRow>(
      "SELECT creatorId, chain FROM AgentTree WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : { creatorId: row.creatorId, chain: decodeChain(row.chain) };
}

/** Make the agent's tree row, at its construction. */
function insertTree(sql: SqlStorage, accountId: number, tree: Tree): Tree {
  const row = sql
    .exec<TreeRow>(
      "INSERT INTO AgentTree (accountId, creatorId, chain) VALUES (?, ?, ?) " +
        "RETURNING creatorId, chain",
      accountId,
      tree.creatorId,
      JSON.stringify(tree.chain),
    )
    .one();
  return { creatorId: row.creatorId, chain: decodeChain(row.chain) };
}

/** Since when each account above the agent has been; undefined for one that never moved. */
function selectSince(
  sql: SqlStorage,
  accountId: number,
): ChainSince.Since | undefined {
  const row = sql
    .exec<{ since: string }>(
      "SELECT since FROM ChainSince WHERE accountId = ?",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : ChainSince.decode(row.since);
}

/**
 * The agent moves to `tree`'s creator and chain at `at`, while its creator is still `from`: adopted,
 * handed on, or passed up as its creator retired. Whoever is new above it reads its transcripts from
 * `at`. The row as it stands after; undefined when the account isn't an agent.
 */
function rechain(
  sql: SqlStorage,
  accountId: number,
  from: number,
  tree: Tree,
  at: number,
): Tree | undefined {
  const was = selectTree(sql, accountId);
  if (was === undefined || was.creatorId !== from) return was;
  sql.exec(
    "INSERT INTO ChainSince (accountId, since) VALUES (?, ?) " +
      "ON CONFLICT (accountId) DO UPDATE SET since = excluded.since",
    accountId,
    ChainSince.encode(
      ChainSince.movedTo(
        selectSince(sql, accountId),
        was.chain,
        tree.chain,
        at,
      ),
    ),
  );
  sql
    .exec(
      "UPDATE AgentTree SET creatorId = ?, chain = ? WHERE accountId = ? AND creatorId = ? " +
        "RETURNING accountId",
      tree.creatorId,
      JSON.stringify(tree.chain),
      accountId,
      from,
    )
    .toArray();
  return selectTree(sql, accountId);
}

/**
 * The agent's row in this owner's list, as of `at`: revoked or live, retired (for good: a later mark
 * never clears it) and its creator. False for an older mark than the last; undefined for an agent
 * this owner hasn't made.
 */
function markListed(
  sql: SqlStorage,
  accountId: number,
  mark: {
    readonly revoked: boolean;
    readonly retired: boolean;
    readonly creatorId: number;
    readonly at: number;
  },
): Marked | false | undefined {
  const row = sql
    .exec<{
      markedAt: number;
      creatorId: number;
      retiredAt: number | null;
      revokedAt: number | null;
      path: string | null;
    }>(
      "SELECT markedAt, creatorId, retiredAt, revokedAt, path FROM OwnedAgent WHERE accountId = ? AND made = 1",
      accountId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  if (mark.at <= row.markedAt) return false;
  const retiring = mark.retired && row.retiredAt === null;
  const moving =
    !retiring && row.retiredAt === null && mark.creatorId !== row.creatorId;
  sql
    .exec(
      "UPDATE OwnedAgent SET revokedAt = ?, " +
        "retiredAt = CASE WHEN ? THEN coalesce(retiredAt, ?) ELSE retiredAt END, " +
        "creatorId = ?, markedAt = ? WHERE accountId = ? RETURNING accountId",
      mark.revoked ? mark.at : null,
      mark.retired ? 1 : 0,
      mark.at,
      mark.creatorId,
      mark.at,
      accountId,
    )
    .one();
  // A retired one is out of both counts already, for good.
  if (row.retiredAt === null) {
    const was = row.revokedAt !== null;
    const is = mark.revoked && !retiring;
    bumpCounts(sql, retiring ? -1 : 0, was === is ? 0 : is ? 1 : -1);
  }
  if (retiring) {
    bumpCreated(sql, row.creatorId, -1);
    return { repath: null };
  }
  if (!moving || row.path === null) return { repath: null };
  // Moved to another creator (its creator retired, or a reassign): its path follows, now; those
  // below it follow a page at a time (repathPage, from the agents/repath message).
  bumpCreated(sql, row.creatorId, -1);
  bumpCreated(sql, mark.creatorId, 1);
  const to = sql
    .exec<{ path: string }>(
      "UPDATE OwnedAgent SET path = coalesce((SELECT c.path FROM OwnedAgent c WHERE c.accountId = ? " +
        "AND c.made = 1 AND c.retiredAt IS NULL), '') || ? WHERE accountId = ? RETURNING path",
      mark.creatorId,
      pathSegment(accountId),
      accountId,
    )
    .one().path;
  return { repath: to === row.path ? null : { from: row.path, to } };
}

/** A subtree whose root's path changed: those below `from` are to be below `to`. */
interface Repath {
  readonly from: string;
  readonly to: string;
}

/** A mark applied: and, when it moved the agent, the paths below it to move after it. */
interface Marked {
  readonly repath: Repath | null;
}

/** Most paths one repath step rewrites: a fixed cost per alarm, whatever the subtree's size. */
const REPATH_PAGE = 50;

/**
 * One page of a subtree's move: up to REPATH_PAGE live agents still under `from` go under `to`. True
 * when a page was full, so more may be left. Each agent's path is rewritten once.
 */
function repathPage(sql: SqlStorage, repath: Repath): boolean {
  const moved = sql
    .exec(
      "UPDATE OwnedAgent SET path = ? || substr(path, ?) WHERE accountId IN (" +
        "SELECT accountId FROM OwnedAgent WHERE path > ? AND path < ? AND retiredAt IS NULL AND made = 1 " +
        "ORDER BY path LIMIT ?) RETURNING accountId",
      repath.to,
      repath.from.length + 1,
      repath.from,
      repath.from + PATH_END,
      REPATH_PAGE,
    )
    .toArray().length;
  return moved === REPATH_PAGE;
}

export type { InTree, Listing, Marked, Owned, Repath, Tree };
/** Where the walk for each kind of standing lost keeps its cursor. */
const LOST_TABLE: Readonly<Record<Agents.StandingLost, string>> = {
  left: "MemberLeft",
  demoted: "OwnerDemoted",
};

/** What each starts again with: a demotion tells nobody. */
const LOST_RESTART: Readonly<Record<Agents.StandingLost, string>> = {
  left: "at = excluded.at, after = 0, doneAt = NULL, told = 0",
  demoted: "at = excluded.at, after = 0, doneAt = NULL",
};

/** Whether its owners' notice has read who stopped. */
const LOST_TOLD: Readonly<Record<Agents.StandingLost, string>> = {
  left: "told",
  demoted: "0 AS told",
};

/**
 * A member who left, or an owner made a member, as of `at`: a newer one starts its walk again; an
 * older one is ignored.
 */
function putMemberLeft(
  sql: SqlStorage,
  lost: Agents.StandingLost,
  memberId: number,
  at: number,
): boolean {
  const table = LOST_TABLE[lost];
  return (
    sql
      .exec<{ memberId: number }>(
        `INSERT INTO ${table} (memberId, at, after) VALUES (?, ?, 0) ` +
          `ON CONFLICT (memberId) DO UPDATE SET ${LOST_RESTART[lost]} ` +
          `WHERE excluded.at > ${table}.at RETURNING memberId`,
        memberId,
        at,
      )
      .toArray().length > 0
  );
}

/** The walk's cursor for `memberId`, or undefined when it's done. */
function selectMemberLeft(
  sql: SqlStorage,
  lost: Agents.StandingLost,
  memberId: number,
):
  | { readonly at: number; readonly after: number; readonly told: boolean }
  | undefined {
  const row = sql
    .exec<{ at: number; after: number; told: number }>(
      `SELECT at, after, ${LOST_TOLD[lost]} FROM ${LOST_TABLE[lost]} WHERE memberId = ? AND doneAt IS NULL`,
      memberId,
    )
    .toArray()[0];
  return row === undefined ? undefined : { ...row, told: row.told === 1 };
}

/** The owners' notice of the leaving at `at` has read which agents it stops; a newer one's hasn't. */
function tellMemberLeft(sql: SqlStorage, memberId: number, at: number): void {
  sql
    .exec(
      "UPDATE MemberLeft SET told = 1 WHERE memberId = ? AND at = ? RETURNING memberId",
      memberId,
      at,
    )
    .toArray();
}

/** Move the walk as of `at` past `after`: one a newer change restarted stays where it is. */
function advanceMemberLeft(
  sql: SqlStorage,
  lost: Agents.StandingLost,
  memberId: number,
  at: number,
  after: number,
): void {
  sql
    .exec(
      `UPDATE ${LOST_TABLE[lost]} SET after = ? WHERE memberId = ? AND at = ? RETURNING memberId`,
      after,
      memberId,
      at,
    )
    .toArray();
}

/** A finished walk is kept this long: far longer than an agent takes to make. */
const WALK_KEPT_MS = 3_600_000;

/** Old finished walks a finish deletes, at most: more than the one it adds, so they run down. */
const WALKS_DROPPED = 5;

/** The walk is done at `now`; a few of those done long enough ago go, oldest first. */
function finishMemberLeft(
  sql: SqlStorage,
  lost: Agents.StandingLost,
  memberId: number,
  now: number,
): void {
  const table = LOST_TABLE[lost];
  sql
    .exec(
      `UPDATE ${table} SET doneAt = ? WHERE memberId = ? RETURNING memberId`,
      now,
      memberId,
    )
    .toArray();
  sql
    .exec(
      `DELETE FROM ${table} WHERE memberId IN (SELECT memberId FROM ${table} ` +
        "WHERE doneAt IS NOT NULL AND doneAt < ? ORDER BY doneAt LIMIT ?) RETURNING memberId",
      now - WALK_KEPT_MS,
      WALKS_DROPPED,
    )
    .toArray();
}

/**
 * The walk for `memberId` if it's running or finished at `since` or later, and whether its owners'
 * notice has read who stopped (`told`).
 */
function selectWalkSince(
  sql: SqlStorage,
  lost: Agents.StandingLost,
  memberId: number,
  since: number,
): { readonly at: number; readonly told: boolean } | undefined {
  const row = sql
    .exec<{ at: number; told: number }>(
      `SELECT at, ${LOST_TOLD[lost]} FROM ${LOST_TABLE[lost]} ` +
        "WHERE memberId = ? AND (doneAt IS NULL OR doneAt >= ?)",
      memberId,
      since,
    )
    .toArray()[0];
  return row === undefined ? undefined : { at: row.at, told: row.told === 1 };
}

/** An agent of an organization that's gone for good, gone itself: its row here too. */
function deleteOwned(sql: SqlStorage, accountId: number): void {
  const row = sql
    .exec<{ counted: 0 | 1; revoked: 0 | 1 }>(
      "DELETE FROM OwnedAgent WHERE accountId = ? RETURNING " +
        "made = 1 AND retiredAt IS NULL AS counted, revokedAt IS NOT NULL AS revoked",
      accountId,
    )
    .toArray()[0];
  if (row?.counted === 1) bumpCounts(sql, -1, row.revoked === 1 ? -1 : 0);
}

/** Up to `limit` of the agents this account owns with ids past `after`, by id (the primary key). */
function ownedIdsAfter(
  sql: SqlStorage,
  after: number,
  limit: number,
): readonly number[] {
  return sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM OwnedAgent WHERE made = 1 AND accountId > ? " +
        "ORDER BY accountId LIMIT ?",
      after,
      limit,
    )
    .toArray()
    .map((r) => r.accountId);
}

/**
 * The account heading each of these agents' chains: its creator, or its creator's, up through this
 * owner's agents to the first that isn't one. An agent whose creator this owner doesn't hold is left
 * out. Bounded by the deepest chain (MAX_CLAIMS_CHAIN).
 */
function selectHeads(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, number> {
  const rows = sql
    .exec<{ id: number; headId: number }>(
      "WITH RECURSIVE Up (id, headId, depth) AS (" +
        "SELECT accountId, creatorId, 1 FROM OwnedAgent WHERE accountId IN (SELECT value FROM json_each(?)) " +
        "UNION ALL SELECT Up.id, o.creatorId, Up.depth + 1 FROM Up JOIN OwnedAgent o ON o.accountId = Up.headId " +
        "WHERE Up.depth < ?) " +
        "SELECT id, headId FROM Up WHERE NOT EXISTS (SELECT 1 FROM OwnedAgent h WHERE h.accountId = Up.headId)",
      JSON.stringify(ids),
      MAX_CLAIMS_CHAIN,
    )
    .toArray();
  return new Map(rows.map((r) => [r.id, r.headId]));
}

/**
 * Each of these agents' chains as this owner's record has it: its creator, its creator's, and so on
 * up through this owner's agents to the first account that isn't one, nearest first. Only made agents,
 * retired or not, answer: an id this owner doesn't hold, or one half-made, is left out. Each move keeps
 * `creatorId` current (markListed), so this is the agent's own AgentTree chain. Bounded by the
 * deepest chain (MAX_CLAIMS_CHAIN).
 */
function selectChains(
  sql: SqlStorage,
  ids: readonly number[],
): ReadonlyMap<number, readonly number[]> {
  // Each agent above is read once, however many of these it's above (UNION, not UNION ALL). The walk
  // goes a level at a time, so LIMIT stops it only past every chain at its deepest: a row for each
  // step, and one more for an asked agent that's also above another.
  const rows = sql
    .exec<{ id: number; upId: number; asked: number }>(
      "WITH RECURSIVE Up (id, upId, asked) AS (" +
        "SELECT accountId, creatorId, 1 FROM OwnedAgent WHERE made = 1 AND accountId IN (SELECT value FROM json_each(?)) " +
        "UNION SELECT o.accountId, o.creatorId, 0 FROM Up JOIN OwnedAgent o ON o.accountId = Up.upId " +
        "LIMIT ?) " +
        "SELECT id, upId, asked FROM Up",
      JSON.stringify(ids),
      ids.length * (MAX_CLAIMS_CHAIN + 1),
    )
    .toArray();
  const creators = new Map(rows.map((r) => [r.id, r.upId]));
  const chains = new Map<number, number[]>();
  for (const { id, asked } of rows) {
    if (asked !== 1) continue;
    const chain: number[] = [];
    for (
      let up = creators.get(id);
      up !== undefined && chain.length < MAX_CLAIMS_CHAIN;
      up = creators.get(up)
    )
      chain.push(up);
    chains.set(id, chain);
  }
  return chains;
}

/** Agents selectHeadedBy walks at most, so that its cost is a constant. */
const HEADED_WALKED = 20;

/** Live agents one account heads: some of their names, and how many. */
interface Headed {
  readonly names: readonly string[];
  readonly total: number;
  /** Not all were walked: there may be more than `total`. */
  readonly more: boolean;
}

/**
 * The live agents whose chains `headId` heads, nearest first, then by name: `limit` of their names,
 * and how many there are among the HEADED_WALKED nearest. A level at a time, each read stopping at what
 * is still wanted, so it reads a fixed number of rows however many agents there are.
 */
function selectHeadedBy(
  sql: SqlStorage,
  headId: number,
  limit: number,
): Headed {
  const found: { readonly name: string; readonly revokedAt: number | null }[] =
    [];
  let level: readonly number[] = [headId];
  for (
    let depth = 0;
    depth < MAX_CLAIMS_CHAIN &&
    level.length > 0 &&
    found.length <= HEADED_WALKED;
    depth++
  ) {
    const rows = sql
      .exec<{
        accountId: number;
        name: string;
        nameLc: string;
        revokedAt: number | null;
      }>(
        "SELECT accountId, name, nameLc, revokedAt FROM OwnedAgent " +
          "WHERE creatorId IN (SELECT value FROM json_each(?)) AND retiredAt IS NULL AND made = 1 LIMIT ?",
        JSON.stringify(level),
        HEADED_WALKED + 1 - found.length,
      )
      .toArray()
      .sort((a, b) => (a.nameLc < b.nameLc ? -1 : a.nameLc > b.nameLc ? 1 : 0));
    found.push(...rows);
    level = rows.map((row) => row.accountId);
  }
  const live = found
    .slice(0, HEADED_WALKED)
    .filter((row) => row.revokedAt === null);
  return {
    names: live.slice(0, limit).map((row) => row.name),
    total: live.length,
    more: found.length > HEADED_WALKED,
  };
}

/** The live agent `agentId` as selectHeadedBy answers it, if `headId` heads its chain. */
function selectHeadedOne(
  sql: SqlStorage,
  headId: number,
  agentId: number,
): Headed {
  const names =
    selectHeads(sql, [agentId]).get(agentId) === headId
      ? sql
          .exec<{ name: string }>(
            "SELECT name FROM OwnedAgent WHERE accountId = ? AND made = 1 AND retiredAt IS NULL AND revokedAt IS NULL",
            agentId,
          )
          .toArray()
          .map((row) => row.name)
      : [];
  return { names, total: names.length, more: false };
}

export {
  countRevokedBelow,
  deleteOwned,
  selectMadeAfter,
  selectChains,
  selectHeads,
  selectHeadedBy,
  selectHeadedOne,
  retiredNameHeld,
  selectRetiredByName,
  markPlaceholderMade,
  agentsMigrations as migrations,
  putMemberLeft,
  selectMemberLeft,
  tellMemberLeft,
  advanceMemberLeft,
  finishMemberLeft,
  selectWalkSince,
  ownedIdsAfter,
  insertOwned,
  insertTree,
  deleteUnmade,
  markMade,
  markListed,
  rechain,
  pageOwned,
  pageTree,
  putGeneration,
  repathPage,
  selectListing,
  selectPath,
  pathSegment,
  isBelow,
  selectAsking,
  setAsking,
  selectStanding,
  setStarts,
  setVersion,
  insertStanding,
  selectLiveByName,
  selectCreatedCount,
  selectLiveCount,
  pageByState,
  selectByState,
  selectListings,
  selectNamed,
  selectWorkingCount,
  selectOwned,
  selectSince,
  selectTree,
  setBlock,
  spendBlock,
  takeId,
};

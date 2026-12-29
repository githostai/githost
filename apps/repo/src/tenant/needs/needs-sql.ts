// The needs aspect's tables (migrations/needs), and its reads of agent_listing by who has to act: two indexes
// that hold only the agents that need somebody (migrations/listing-needs).
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/needs/0001-tables.sql";

const needsMigrations: readonly Migration[] = [
  { aspect: "needs", version: 1, name: "tables", sql: migration0001 },
];

/** An agent that needs somebody, with what says whose move it is. */
type NeedingRow = {
  readonly agentId: number;
  readonly creatorId: number | null;
  readonly headId: number | null;
  readonly needs: string;
  readonly needsWho: number | null;
  readonly cause: string | null;
  readonly about: string | null;
  /** Whose the computer is that `about` names. */
  readonly aboutOf: number | null;
  readonly incidentSince: number | null;
  readonly until: number | null;
  readonly runState: string;
  /** The window it's asleep in, as its row keeps it (listing.ts WindowKept, in JSON). */
  readonly runWindow: string | null;
  readonly runResting: number | null;
  readonly runSince: number | null;
  readonly runAsks: number | null;
  readonly asksAt: number | null;
  readonly asksOn: string | null;
  readonly asksRepo: number | null;
  readonly asksThing: string | null;
  readonly goalState: string | null;
  readonly claimedAt: number | null;
  readonly goalIdleSince: number | null;
  readonly changedAt: number;
};

/**
 * Why it's stuck: what stopped it, else what a start of its waits for (githost#1194), which its row keeps apart since
 * nothing has gone wrong. Only what makes it stuck: what githost tries again by itself needs nobody.
 */
const STARTING = (field: "cause" | "since"): string =>
  `CASE WHEN incident_cause IS NULL AND needs = 'stuck' AND run_state = 'none' THEN json_extract(run_trying, '$.${field}') `;

const NEEDING =
  "SELECT account_id AS agentId, creator_id AS creatorId, head_id AS headId, needs, needs_who AS needsWho, " +
  STARTING("cause") +
  "ELSE incident_cause END AS cause, " +
  STARTING("since") +
  "ELSE incident_since END AS incidentSince, " +
  "incident_about AS about, incident_of AS aboutOf, incident_until AS until, " +
  "run_state AS runState, run_window AS runWindow, run_resting AS runResting, run_since AS runSince, run_asks AS runAsks, run_asks_at AS asksAt, run_asks_on AS asksOn, run_asks_repo AS asksRepo, run_asks_thing AS asksThing, " +
  "goal_state AS goalState, claimed_at AS claimedAt, goal_idle_since AS goalIdleSince, changed_at AS changedAt FROM agent_listing ";

/** Those whose chain starts at `person`, by id; null: those whose chain isn't known here yet. */
function selectBelow(
  sql: SqlStorage,
  person: number | null,
  limit: number,
): readonly NeedingRow[] {
  return sql
    .exec<NeedingRow>(
      NEEDING +
        "INDEXED BY agent_listing_needs WHERE head_id IS ? AND needs IS NOT NULL ORDER BY account_id LIMIT ?",
      person,
      limit,
    )
    .toArray();
}

/** Those that asked `person`, by id. */
function selectAsking(
  sql: SqlStorage,
  person: number,
  limit: number,
): readonly NeedingRow[] {
  return sql
    .exec<NeedingRow>(
      NEEDING +
        "INDEXED BY agent_listing_needs_who WHERE needs_who = ? ORDER BY account_id LIMIT ?",
      person,
      limit,
    )
    .toArray();
}

/** Those `maker` made that can't go on, by id: `head` is who its chain starts at, whose agents that need somebody are read. */
function selectStuckMadeBy(
  sql: SqlStorage,
  head: number,
  maker: number,
  limit: number,
): readonly { readonly agentId: number }[] {
  return sql
    .exec<{ readonly agentId: number }>(
      "SELECT account_id AS agentId FROM agent_listing INDEXED BY agent_listing_needs " +
        "WHERE head_id = ? AND needs IS NOT NULL AND needs = 'stuck' AND creator_id = ? ORDER BY account_id LIMIT ?",
      head,
      maker,
      limit,
    )
    .toArray();
}

type ActingRow = {
  readonly accountId: number;
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
  readonly needs: string | null;
};

/** How each of these agents stands: one read by its key each. One that retired has no row. */
function selectActing(
  sql: SqlStorage,
  ids: readonly number[],
): readonly ActingRow[] {
  if (ids.length === 0) return [];
  return sql
    .exec<ActingRow>(
      "SELECT account_id AS accountId, stopped_at AS stoppedAt, revoked_at AS revokedAt, needs " +
        "FROM agent_listing WHERE account_id IN (SELECT value FROM json_each(?))",
      JSON.stringify(ids),
    )
    .toArray();
}

/** What `person` was last told; null for nothing, or that nothing needs them. */
function selectSent(sql: SqlStorage, person: number): string | null {
  return (
    sql
      .exec<{ readonly body: string }>(
        "SELECT body FROM needs_sent WHERE person_id = ?",
        person,
      )
      .toArray()[0]?.body ?? null
  );
}

function putSent(sql: SqlStorage, person: number, body: string | null): void {
  if (body === null)
    sql.exec("DELETE FROM needs_sent WHERE person_id = ?", person).toArray();
  else
    sql
      .exec(
        "INSERT INTO needs_sent (person_id, body) VALUES (?, ?) " +
          "ON CONFLICT (person_id) DO UPDATE SET body = excluded.body",
        person,
        body,
      )
      .toArray();
}

/** The last word of the Tenant `from` about `accountId`'s agents; null: nothing needs them there. */
function putTold(
  sql: SqlStorage,
  accountId: number,
  from: number,
  body: string | null,
): void {
  if (body === null)
    sql
      .exec(
        "DELETE FROM needs_told WHERE account_id = ? AND source_id = ?",
        accountId,
        from,
      )
      .toArray();
  else
    sql
      .exec(
        "INSERT INTO needs_told (account_id, source_id, body) VALUES (?, ?, ?) " +
          "ON CONFLICT (account_id, source_id) DO UPDATE SET body = excluded.body",
        accountId,
        from,
        body,
      )
      .toArray();
}

/** The last word of every Tenant that has one, by its id. */
function selectTold(
  sql: SqlStorage,
  accountId: number,
): readonly { readonly sourceId: number; readonly body: string }[] {
  return sql
    .exec<{ readonly sourceId: number; readonly body: string }>(
      "SELECT source_id AS sourceId, body FROM needs_told WHERE account_id = ? ORDER BY source_id",
      accountId,
    )
    .toArray();
}

export type { NeedingRow as Row };
export {
  needsMigrations as migrations,
  putSent,
  putTold,
  selectActing,
  selectAsking,
  selectBelow,
  selectSent,
  selectStuckMadeBy,
  selectTold,
};

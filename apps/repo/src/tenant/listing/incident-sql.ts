// agent_incident (migrations/listing-incident): the agents stopped by one cause nobody chose, about one
// thing, counted as each goes in or out. Every move is in the transaction that writes the agent's
// row, so the counts are the rows'.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Listing from "./listing.ts";

/** What a listing row says stopped its agent, and what keeps it from counting. */
interface Held {
  readonly incidentCause: string | null;
  readonly incidentAbout: string | null;
  readonly incidentSince: number | null;
  readonly incidentUntil: number | null;
  readonly stoppedAt: number | null;
  readonly revokedAt: number | null;
}

/** An incident a row counts in, and whether its agent is asleep: its session kept, for what it lacked to bring back. */
interface Standing extends Listing.Incident {
  readonly asleep: boolean;
}

/** The incident a row counts in: none while someone's own stop or revocation stands on its agent. */
function countedOf(row: Held): Listing.Incident | null {
  return row.incidentCause === null ||
    row.incidentAbout === null ||
    row.stoppedAt !== null ||
    row.revokedAt !== null
    ? null
    : {
        cause: row.incidentCause,
        about: row.incidentAbout,
        since: row.incidentSince ?? 0,
        until: row.incidentUntil,
      };
}

/** The same, with how its agent stands in it. */
function standingOf(
  row: Held & { readonly runState: string },
): Standing | null {
  const counted = countedOf(row);
  return counted === null
    ? null
    : { ...counted, asleep: row.runState === "asleep" };
}

function addTotal(sql: SqlStorage, incidents: number, agents: number): void {
  if (incidents === 0 && agents === 0) return;
  sql
    .exec(
      "UPDATE agent_incident_total SET incidents = incidents + ?, agents = agents + ? RETURNING id",
      incidents,
      agents,
    )
    .toArray();
}

/** One more agent: 1 when that's a new incident. */
function enter(sql: SqlStorage, i: Standing): number {
  const { agents } = sql
    .exec<{ agents: number }>(
      "INSERT INTO agent_incident (cause, about, since, until, agents, asleep) VALUES (?, ?, ?, ?, 1, ?) " +
        "ON CONFLICT (cause, about) DO UPDATE SET agents = agents + 1, " +
        "asleep = asleep + excluded.asleep, " +
        "since = min(since, excluded.since), " +
        "until = max(coalesce(until, excluded.until), coalesce(excluded.until, until)) " +
        "RETURNING agents",
      i.cause,
      i.about,
      i.since,
      i.until,
      i.asleep ? 1 : 0,
    )
    .one();
  return agents === 1 ? 1 : 0;
}

/** One agent fewer: -1 when it was the last. */
function leave(sql: SqlStorage, i: Standing): number {
  const left = sql
    .exec(
      "UPDATE agent_incident SET agents = agents - 1, asleep = asleep - ? " +
        "WHERE cause = ? AND about = ? AND agents > 1 RETURNING cause",
      i.asleep ? 1 : 0,
      i.cause,
      i.about,
    )
    .toArray();
  if (left.length > 0) return 0;
  sql
    .exec(
      "DELETE FROM agent_incident WHERE cause = ? AND about = ? RETURNING cause",
      i.cause,
      i.about,
    )
    .toArray();
  return -1;
}

/** An agent's row went from `before` to `after` (null: it counts in none). */
function move(
  sql: SqlStorage,
  before: Standing | null,
  after: Standing | null,
): void {
  if (
    before !== null &&
    after !== null &&
    before.cause === after.cause &&
    before.about === after.about
  ) {
    if (after.until !== null && after.until !== before.until)
      sql
        .exec(
          "UPDATE agent_incident SET until = ? WHERE cause = ? AND about = ? " +
            "AND (until IS NULL OR until < ?) RETURNING cause",
          after.until,
          after.cause,
          after.about,
          after.until,
        )
        .toArray();
    if (after.asleep !== before.asleep)
      sql
        .exec(
          "UPDATE agent_incident SET asleep = asleep + ? WHERE cause = ? AND about = ? RETURNING cause",
          after.asleep ? 1 : -1,
          after.cause,
          after.about,
        )
        .toArray();
    return;
  }
  const gone = before === null ? 0 : leave(sql, before);
  const come = after === null ? 0 : enter(sql, after);
  addTotal(
    sql,
    gone + come,
    (after === null ? 0 : 1) - (before === null ? 0 : 1),
  );
}

/**
 * The `limit` with the most agents, the oldest first among equals; one that stopped a single agent
 * with its name (the listing's name part, an index lookup), so a page can say which. `asleep`: all of
 * them are (true), none is (false), or some (null).
 */
function most(
  sql: SqlStorage,
  limit: number,
): (Listing.Incident & {
  readonly agents: number;
  readonly agent: string | null;
  readonly asleep: boolean | null;
})[] {
  return sql
    .exec<{
      cause: string;
      about: string;
      since: number;
      until: number | null;
      agents: number;
      agent: string | null;
      asleep: number;
    }>(
      "SELECT i.cause, i.about, i.since, i.until, i.agents, i.asleep, " +
        "CASE WHEN i.agents = 1 THEN (SELECT l.login FROM agent_listing l INDEXED BY agent_listing_incident " +
        "WHERE l.incident_cause = i.cause AND l.incident_about = i.about " +
        "AND l.stopped_at IS NULL AND l.revoked_at IS NULL LIMIT 1) END AS agent " +
        "FROM agent_incident i INDEXED BY agent_incident_most ORDER BY i.agents DESC, i.since LIMIT ?",
      limit,
    )
    .toArray()
    .map((i) => ({
      ...i,
      asleep: i.asleep === i.agents ? true : i.asleep === 0 ? false : null,
    }));
}

/** How many incidents there are, and how many agents they stopped. */
function total(sql: SqlStorage): {
  readonly incidents: number;
  readonly agents: number;
} {
  return sql
    .exec<{ incidents: number; agents: number }>(
      "SELECT incidents, agents FROM agent_incident_total",
    )
    .one();
}

export { countedOf, most, move, standingOf, total };

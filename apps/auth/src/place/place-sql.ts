// The place aspect's SQL, at an owner's object: where each of its agents runs, as a person chose it.
import type { SqlStorage } from "@cloudflare/workers-types";
import { MAX_CLAIMS_CHAIN } from "@githost/lib/claims";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/place/0001-initial.sql";
import migration0002 from "../../migrations/place/0002-codespaces.sql";
import * as Place from "./place.ts";

const migrations: readonly Migration[] = [
  { aspect: "place", version: 1, name: "initial", sql: migration0001 },
  { aspect: "place", version: 2, name: "codespaces", sql: migration0002 },
];

type PlaceRow = { readonly place: string; readonly runner: string | null };

function fromRow(row: PlaceRow): Place.Choice {
  if (!Place.is(row.place)) throw new Error("Not a place: " + row.place);
  return { place: row.place, runner: row.runner };
}

/** An agent's own choice. */
function select(sql: SqlStorage, agentId: number): Place.Choice | undefined {
  const row = sql
    .exec<PlaceRow>(
      "SELECT place, runner FROM Place WHERE agentId = ?",
      agentId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** The choices that count for an agent: its own, then those of the agents above it, nearest first. */
function selectUp(sql: SqlStorage, agentId: number): readonly Place.Choice[] {
  return sql
    .exec<PlaceRow>(
      "WITH RECURSIVE Up (id, depth) AS (" +
        "SELECT ?, 0 " +
        "UNION ALL SELECT o.creatorId, Up.depth + 1 FROM Up JOIN OwnedAgent o " +
        "ON o.accountId = Up.id WHERE Up.depth < ?) " +
        "SELECT p.place, p.runner FROM Up JOIN Place p ON p.agentId = Up.id ORDER BY Up.depth",
      agentId,
      MAX_CLAIMS_CHAIN,
    )
    .toArray()
    .map(fromRow);
}

/** Choose where an agent runs, or take the choice back (null). One row. */
function set(
  sql: SqlStorage,
  agentId: number,
  choice: Place.Choice | null,
  by: { readonly id: number; readonly at: number },
): void {
  if (choice === null) {
    sql.exec("DELETE FROM Place WHERE agentId = ?", agentId);
    return;
  }
  sql.exec(
    "INSERT INTO Place (agentId, place, runner, setBy, setAt) VALUES (?, ?, ?, ?, ?) " +
      "ON CONFLICT (agentId) DO UPDATE SET place = excluded.place, runner = excluded.runner, " +
      "setBy = excluded.setBy, setAt = excluded.setAt",
    agentId,
    choice.place,
    choice.runner,
    by.id,
    by.at,
  );
}

/**
 * Computer `runnerId` was removed: a person's choice of it ends with it (githost#237, product-head). Chosen as
 * the only place, the choice was of that computer, so it goes, and the agent goes by what's chosen above it
 * (selectUp), else where nobody choosing would send it; "on a computer" alone would leave it nowhere to start
 * once none is left; chosen as a computer or else githost, the place stands and any of the owner's computers
 * does. One statement each, however many agents chose it.
 */
function endRunner(sql: SqlStorage, runnerId: string): void {
  sql.exec(
    "DELETE FROM Place WHERE runner = ? AND place = 'computer'",
    runnerId,
  );
  sql.exec("UPDATE Place SET runner = NULL WHERE runner = ?", runnerId);
}

export { endRunner, migrations, select, selectUp, set };

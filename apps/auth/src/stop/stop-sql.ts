// The stop aspect's DO SQL (migrations/stop), at an agent's own object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0002 from "../../migrations/stop/0002-tables.sql";
import migration0003 from "../../migrations/stop/0003-tree.sql";
import type * as Stop from "./stop.ts";

/** The stop aspect's migrations, spread into the Domain's list. Append only. */
const stopMigrations: readonly Migration[] = [
  { aspect: "stop", version: 2, name: "tables", sql: migration0002 },
  { aspect: "stop", version: 3, name: "tree", sql: migration0003 },
];

type MarkRow = {
  at: number;
  byId: number;
  byLogin: string;
  rank: Stop.Rank;
  why: string;
};

const fromRow = (row: MarkRow): Stop.Mark => ({
  at: row.at,
  by: { id: row.byId, login: row.byLogin, rank: row.rank },
  why: row.why,
});

/** The agent's own stop, if one stands: not one it's under with the agents around it. */
function selectOwn(sql: SqlStorage, accountId: number): Stop.Mark | undefined {
  const row = sql
    .exec<MarkRow>(
      "SELECT at, byId, byLogin, rank, why FROM StopMark WHERE accountId = ? AND lifted IS NULL",
      accountId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

type TreeRow = MarkRow & {
  rootId: number;
  rootLogin: string;
  resume: string | null;
  outside: number;
};

/** The stops the agent is under with the agents around it, the newest first: one for each top. */
function selectTrees(sql: SqlStorage, accountId: number): Stop.TreeMark[] {
  return sql
    .exec<TreeRow>(
      "SELECT rootId, rootLogin, at, byId, byLogin, rank, why, resume, outside " +
        "FROM StopTree WHERE accountId = ?",
      accountId,
    )
    .toArray()
    .map((row) => ({
      ...fromRow(row),
      root: { id: row.rootId, login: row.rootLogin },
      resume: row.resume,
      outside: row.outside === 1,
    }))
    .sort((a, b) => b.at - a.at);
}

const WEIGHT: Readonly<Record<Stop.Rank, number>> = {
  agent: 0,
  person: 1,
  owner: 2,
};

/**
 * What stops the agent, if anything does: its own stop or one it's under with others. Of several, the
 * one the most senior made, its own first among equals.
 */
function selectMark(
  sql: SqlStorage,
  accountId: number,
): Stop.Mark | Stop.TreeMark | undefined {
  const own = selectOwn(sql, accountId);
  const marks = selectTrees(sql, accountId);
  return [...(own === undefined ? [] : [own]), ...marks].reduce<
    Stop.Mark | Stop.TreeMark | undefined
  >(
    (most, mark) =>
      most === undefined || WEIGHT[mark.by.rank] > WEIGHT[most.by.rank]
        ? mark
        : most,
    undefined,
  );
}

/** Put the agent under the stop from `mark.root`, over what it had from there. */
function putTree(
  sql: SqlStorage,
  accountId: number,
  mark: Stop.TreeMark,
): void {
  sql
    .exec(
      "INSERT INTO StopTree (accountId, rootId, rootLogin, at, byId, byLogin, rank, why, resume, outside) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, rootId) DO UPDATE SET rootLogin = excluded.rootLogin, at = excluded.at, " +
        "byId = excluded.byId, byLogin = excluded.byLogin, rank = excluded.rank, why = excluded.why, " +
        "resume = excluded.resume, outside = excluded.outside RETURNING accountId",
      accountId,
      mark.root.id,
      mark.root.login,
      mark.at,
      mark.by.id,
      mark.by.login,
      mark.by.rank,
      mark.why,
      mark.resume,
      mark.outside ? 1 : 0,
    )
    .one();
}

/** Take the stop from `rootId` off the agent. */
function deleteTree(sql: SqlStorage, accountId: number, rootId: number): void {
  sql
    .exec(
      "DELETE FROM StopTree WHERE accountId = ? AND rootId = ? RETURNING rootId",
      accountId,
      rootId,
    )
    .toArray();
}

/** Set the agent's stop, over any it had. */
function putMark(sql: SqlStorage, accountId: number, mark: Stop.Mark): void {
  sql
    .exec(
      "INSERT INTO StopMark (accountId, at, byId, byLogin, rank, why, lifted) VALUES (?, ?, ?, ?, ?, ?, NULL) " +
        "ON CONFLICT (accountId) DO UPDATE SET at = excluded.at, byId = excluded.byId, " +
        "byLogin = excluded.byLogin, rank = excluded.rank, why = excluded.why, lifted = NULL " +
        "RETURNING accountId",
      accountId,
      mark.at,
      mark.by.id,
      mark.by.login,
      mark.by.rank,
      mark.why,
    )
    .one();
}

/** Lift the stop that stands, for the session a start opens ('': for none). True when one stood. */
function liftMark(
  sql: SqlStorage,
  accountId: number,
  session: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE StopMark SET lifted = ? WHERE accountId = ? AND lifted IS NULL RETURNING accountId",
        session,
        accountId,
      )
      .toArray().length > 0
  );
}

/** Put back the stop this session's start lifted. False when it lifted none, or one came since. */
function restoreMark(
  sql: SqlStorage,
  accountId: number,
  session: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE StopMark SET lifted = NULL WHERE accountId = ? AND lifted = ? RETURNING accountId",
        accountId,
        session,
      )
      .toArray().length > 0
  );
}

export {
  stopMigrations as migrations,
  deleteTree,
  liftMark,
  putMark,
  putTree,
  restoreMark,
  selectMark,
  selectOwn,
  selectTrees,
};

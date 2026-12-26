// The proposal aspect's SQL, at a person's object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as Audit from "@githost/lib/audit";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/proposal/0001-initial.sql";
import migration0002 from "../../migrations/proposal/0002-steps.sql";
import * as Proposal from "./proposal.ts";

const migrations: readonly Migration[] = [
  { aspect: "proposal", version: 1, name: "initial", sql: migration0001 },
  { aspect: "proposal", version: 2, name: "steps", sql: migration0002 },
];

interface ProposalRow extends Record<string, string | number | null> {
  readonly id: string;
  readonly words: string;
  readonly understood: string | null;
  readonly repository: string | null;
  readonly lead: string | null;
  readonly budget: number | null;
  readonly client: string | null;
  readonly version: number;
  readonly createdAt: number;
  readonly expiresAt: number;
  readonly plan: string | null;
  readonly pressedAt: number | null;
  readonly made: string;
  readonly stopped: string | null;
  readonly doneAt: number | null;
}

const COLUMNS =
  "id, words, understood, repository, lead, budget, client, version, createdAt, expiresAt, plan, " +
  "pressedAt, made, stopped, doneAt";

/** A repository as a row keeps it: one kept before `exists` was is one the start makes. */
type Kept = Omit<Proposal.Repository, "exists"> & { readonly exists?: boolean };

const repositoryOf = (kept: Kept): Proposal.Repository => ({
  ...kept,
  exists: kept.exists === true,
});

function fromRow(row: ProposalRow): Proposal.Val {
  // Each was written here from the same type (insert, press, record, stop).
  const repository =
    row.repository === null
      ? null
      : repositoryOf(JSON.parse(row.repository) as Kept);
  const plan =
    row.plan === null ? null : (JSON.parse(row.plan) as Proposal.Plan);
  const made = JSON.parse(row.made) as Proposal.Made;
  const stopped =
    row.stopped === null ? null : (JSON.parse(row.stopped) as Proposal.Stopped);
  return { ...row, repository, plan, made, stopped };
}

/** One, expired or not, until it's swept. */
function select(
  sql: SqlStorage,
  accountId: number,
  id: string,
): Proposal.Val | undefined {
  const row = sql
    .exec<ProposalRow>(
      "SELECT " + COLUMNS + " FROM Proposal WHERE accountId = ? AND id = ?",
      accountId,
      id,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromRow(row);
}

/** What a start's steps follow from, and the one under way; undefined before a press. */
function selectStart(
  sql: SqlStorage,
  accountId: number,
  id: string,
): Proposal.Start | undefined {
  const row = sql
    .exec<{ cause: string | null; trying: string | null }>(
      "SELECT cause, trying FROM Proposal WHERE accountId = ? AND id = ?",
      accountId,
      id,
    )
    .toArray()[0];
  return row === undefined || row.cause === null
    ? undefined
    : {
        cause: JSON.parse(row.cause) as Audit.Cause,
        trying:
          row.trying === null
            ? null
            : (JSON.parse(row.trying) as Proposal.Trying),
      };
}

/** Pressed and not finished, newest press first. A person keeps few: every row goes when it expires. */
function selectUnfinished(
  sql: SqlStorage,
  accountId: number,
  now: number,
): readonly Proposal.Val[] {
  return sql
    .exec<ProposalRow>(
      "SELECT " +
        COLUMNS +
        " FROM Proposal WHERE accountId = ? AND expiresAt > ? AND pressedAt IS NOT NULL AND doneAt IS NULL " +
        "ORDER BY pressedAt DESC LIMIT ?",
      accountId,
      now,
      Proposal.MAX_UNFINISHED,
    )
    .toArray()
    .map(fromRow);
}

/** The expired go. */
function sweep(sql: SqlStorage, accountId: number, now: number): void {
  sql.exec(
    "DELETE FROM Proposal WHERE accountId = ? AND expiresAt <= ?",
    accountId,
    now,
  );
}

/** How many wait for a press. */
function countWaiting(sql: SqlStorage, accountId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM Proposal WHERE accountId = ? AND pressedAt IS NULL",
      accountId,
    )
    .one().n;
}

/** Room for one more: the oldest nobody pressed go, past the most one person keeps. */
function makeRoom(sql: SqlStorage, accountId: number): void {
  sql.exec(
    "DELETE FROM Proposal WHERE accountId = ? AND id IN (SELECT id FROM Proposal WHERE accountId = ? " +
      "AND pressedAt IS NULL ORDER BY createdAt DESC, id LIMIT -1 OFFSET ?)",
    accountId,
    accountId,
    Proposal.MAX_WAITING - 1,
  );
}

function insert(
  sql: SqlStorage,
  accountId: number,
  id: string,
  ask: Proposal.Ask,
  client: string | null,
  now: number,
): Proposal.Val {
  return fromRow(
    sql
      .exec<ProposalRow>(
        "INSERT INTO Proposal (accountId, id, words, understood, repository, lead, budget, client, version, " +
          "createdAt, expiresAt) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?) RETURNING " +
          COLUMNS,
        accountId,
        id,
        ask.words,
        ask.understood,
        ask.repository === null ? null : JSON.stringify(ask.repository),
        ask.lead,
        ask.budget,
        client,
        now,
        now + Proposal.KEPT_WAITING,
      )
      .one(),
  );
}

/** What's asked, changed before anyone pressed. */
function update(
  sql: SqlStorage,
  accountId: number,
  id: string,
  ask: Proposal.Ask,
  now: number,
): Proposal.Val {
  return fromRow(
    sql
      .exec<ProposalRow>(
        "UPDATE Proposal SET words = ?, understood = ?, repository = ?, lead = ?, budget = ?, " +
          "version = version + 1, expiresAt = ? WHERE accountId = ? AND id = ? RETURNING " +
          COLUMNS,
        ask.words,
        ask.understood,
        ask.repository === null ? null : JSON.stringify(ask.repository),
        ask.lead,
        ask.budget,
        now + Proposal.KEPT_WAITING,
        accountId,
        id,
      )
      .one(),
  );
}

/** The press: the plan its steps make, and the act they follow from. */
function press(
  sql: SqlStorage,
  accountId: number,
  id: string,
  plan: Proposal.Plan,
  cause: Audit.Cause,
  now: number,
): Proposal.Val {
  return fromRow(
    sql
      .exec<ProposalRow>(
        "UPDATE Proposal SET plan = ?, cause = ?, pressedAt = coalesce(pressedAt, ?), stopped = NULL, " +
          "version = version + 1, expiresAt = ? WHERE accountId = ? AND id = ? RETURNING " +
          COLUMNS,
        JSON.stringify(plan),
        JSON.stringify(cause),
        now,
        now + Proposal.KEPT_PRESSED,
        accountId,
        id,
      )
      .one(),
  );
}

/** A step about to be asked for the first time. */
function setTrying(
  sql: SqlStorage,
  accountId: number,
  id: string,
  trying: Proposal.Trying,
): void {
  sql.exec(
    "UPDATE Proposal SET trying = ? WHERE accountId = ? AND id = ?",
    JSON.stringify(trying),
    accountId,
    id,
  );
}

/** The start goes on by another plan than was pressed: under another name, where the first was githost's own. */
function replan(
  sql: SqlStorage,
  accountId: number,
  id: string,
  plan: Proposal.Plan,
): void {
  sql.exec(
    "UPDATE Proposal SET plan = ?, trying = NULL WHERE accountId = ? AND id = ?",
    JSON.stringify(plan),
    accountId,
    id,
  );
}

/** What a step made, written down; with its session, the start is done. */
function record(
  sql: SqlStorage,
  accountId: number,
  id: string,
  made: Proposal.Made,
  now: number,
): void {
  const done = made.sessionId !== undefined;
  sql.exec(
    "UPDATE Proposal SET made = ?, trying = NULL, doneAt = ?, expiresAt = ? WHERE accountId = ? AND id = ?",
    JSON.stringify(made),
    done ? now : null,
    now + (done ? Proposal.KEPT_DONE : Proposal.KEPT_PRESSED),
    accountId,
    id,
  );
}

/** Kept longer, while it waits for somebody else. */
function keep(
  sql: SqlStorage,
  accountId: number,
  id: string,
  now: number,
): void {
  sql.exec(
    "UPDATE Proposal SET expiresAt = ? WHERE accountId = ? AND id = ?",
    now + Proposal.KEPT_PRESSED,
    accountId,
    id,
  );
}

/** Given up: the start is forgotten, and what it made stays. */
function remove(sql: SqlStorage, accountId: number, id: string): void {
  sql.exec(
    "DELETE FROM Proposal WHERE accountId = ? AND id = ?",
    accountId,
    id,
  );
}

/** Stopped partway. `answered`: the step was refused, so it made nothing; else what it asked for may be there. */
function stop(
  sql: SqlStorage,
  accountId: number,
  id: string,
  stopped: Proposal.Stopped,
  answered: boolean,
): void {
  sql.exec(
    "UPDATE Proposal SET stopped = ?, trying = iif(?, NULL, trying) WHERE accountId = ? AND id = ?",
    JSON.stringify(stopped),
    answered ? 1 : 0,
    accountId,
    id,
  );
}

export {
  migrations,
  select,
  selectStart,
  selectUnfinished,
  sweep,
  countWaiting,
  makeRoom,
  insert,
  update,
  press,
  setTrying,
  record,
  keep,
  remove,
  replan,
  stop,
};

// The proposal aspect's SQL, at a person's object.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../migrations/proposal/0001-initial.sql";
import * as Proposal from "./proposal.ts";

const migrations: readonly Migration[] = [
  { aspect: "proposal", version: 1, name: "initial", sql: migration0001 },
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
  readonly doneAt: number | null;
}

/** The hold on a start's steps: who has it, and until when. */
interface ProposalHold {
  readonly hold: string | null;
  readonly heldUntil: number | null;
}

const COLUMNS =
  "id, words, understood, repository, lead, budget, client, version, createdAt, expiresAt, plan, " +
  "pressedAt, made, doneAt";

/** A repository as a row keeps it: one kept before `exists` was is one the start makes. */
type Kept = Omit<Proposal.Repository, "exists"> & { readonly exists?: boolean };

const repositoryOf = (kept: Kept): Proposal.Repository => ({
  ...kept,
  exists: kept.exists === true,
});

function fromRow(row: ProposalRow): Proposal.Val {
  // Each was written here from the same type (insert, press, record).
  const repository =
    row.repository === null
      ? null
      : repositoryOf(JSON.parse(row.repository) as Kept);
  const plan =
    row.plan === null ? null : (JSON.parse(row.plan) as Proposal.Plan);
  const made = JSON.parse(row.made) as Proposal.Made;
  return { ...row, repository, plan, made };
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

function selectHold(
  sql: SqlStorage,
  accountId: number,
  id: string,
): ProposalHold | undefined {
  return sql
    .exec<{ hold: string | null; heldUntil: number | null }>(
      "SELECT hold, heldUntil FROM Proposal WHERE accountId = ? AND id = ?",
      accountId,
      id,
    )
    .toArray()[0];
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

/** The press: the plan, and the hold of the request that takes its steps. */
function press(
  sql: SqlStorage,
  accountId: number,
  id: string,
  plan: Proposal.Plan,
  hold: string,
  /** Kept from the first press while the repository is the same: what was made since then is this start's. */
  pressedAt: number,
  now: number,
): Proposal.Val {
  return fromRow(
    sql
      .exec<ProposalRow>(
        "UPDATE Proposal SET plan = ?, pressedAt = ?, hold = ?, heldUntil = ?, version = version + 1, " +
          "expiresAt = ? WHERE accountId = ? AND id = ? RETURNING " +
          COLUMNS,
        JSON.stringify(plan),
        pressedAt,
        hold,
        now + Proposal.HOLD_MS,
        now + Proposal.KEPT_PRESSED,
        accountId,
        id,
      )
      .one(),
  );
}

/** What's made so far, and the hold: kept on, let go, or let go with the start done. */
function record(
  sql: SqlStorage,
  accountId: number,
  id: string,
  made: Proposal.Made,
  end: Proposal.MadeBody["end"],
  now: number,
): Proposal.Val {
  return fromRow(
    sql
      .exec<ProposalRow>(
        "UPDATE Proposal SET made = ?, doneAt = ?, hold = iif(?, NULL, hold), heldUntil = iif(?, NULL, ?), " +
          "expiresAt = ? WHERE accountId = ? AND id = ? RETURNING " +
          COLUMNS,
        JSON.stringify(made),
        end === "done" ? now : null,
        end === null ? 0 : 1,
        end === null ? 0 : 1,
        now + Proposal.HOLD_MS,
        now + (end === "done" ? Proposal.KEPT_DONE : Proposal.KEPT_PRESSED),
        accountId,
        id,
      )
      .one(),
  );
}

export {
  migrations,
  select,
  selectHold,
  selectUnfinished,
  sweep,
  countWaiting,
  makeRoom,
  insert,
  update,
  press,
  record,
};

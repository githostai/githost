// The machine aspect's DO SQL (migrations/session-machines). At a person's object: their
// machines and answers (MachineAnswer); at an agent's: which machine each of its own sessions runs on
// (SessionMachine). Every statement reads by a key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0003 from "../../migrations/session-machines/0003-tables.sql";
import migration0004 from "../../migrations/session-machines/0004-asked-always.sql";
import * as Machine from "./machine.ts";

/** The machine aspect's migrations, spread into the Domain's list. Append only. */
const machineMigrations: readonly Migration[] = [
  {
    aspect: "session-machines",
    version: 3,
    name: "tables",
    sql: migration0003,
  },
  {
    aspect: "session-machines",
    version: 4,
    name: "asked-always",
    sql: migration0004,
  },
];

const COLUMNS = "machineId, name, answer, askedAt, answeredAt";

function selectMachine(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
): Machine.Val | undefined {
  return sql
    .exec<Machine.Val>(
      "SELECT " +
        COLUMNS +
        " FROM MachineAnswer WHERE accountId = ? AND machineId = ?",
      accountId,
      machineId,
    )
    .toArray()[0];
}

/**
 * A person's machines, those waiting for their answer first, then the newest. At most MAX_MACHINES,
 * by the key, sorted here: no index gives this order, and so few rows cost less to sort in memory.
 */
function listMachines(sql: SqlStorage, accountId: number): Machine.Val[] {
  return sql
    .exec<Machine.Val>(
      "SELECT " + COLUMNS + " FROM MachineAnswer WHERE accountId = ? LIMIT ?",
      accountId,
      Machine.MAX_MACHINES,
    )
    .toArray()
    .sort((a, b) =>
      a.answer === "unasked" && b.answer !== "unasked"
        ? -1
        : b.answer === "unasked" && a.answer !== "unasked"
          ? 1
          : b.askedAt - a.askedAt,
    );
}

/** What ensureMachine did: the machine as kept, whether it was stored just now, and what made room for it. */
interface Ensured {
  readonly kept: Machine.Val;
  readonly stored: boolean;
  /** The machine that went to make room for it, if one did. */
  readonly evicted: Machine.Val | undefined;
}

/**
 * The first time one of the person's agents connects from a machine: it's kept, unasked (1 W, and
 * 1 more where the person already keeps MAX_MACHINES: the oldest unasked one, else the oldest,
 * goes, so machines nobody answered for never push out an answer). A machine already kept is left as
 * it is, its name included.
 */
function ensureMachine(
  sql: SqlStorage,
  accountId: number,
  machine: Machine.Ref,
  now: number,
): Ensured {
  const kept = selectMachine(sql, accountId, machine.id);
  if (kept !== undefined) return { kept, stored: false, evicted: undefined };
  const count =
    sql
      .exec<{ n: number }>(
        "SELECT count(*) AS n FROM MachineAnswer WHERE accountId = ?",
        accountId,
      )
      .toArray()[0]?.n ?? 0;
  let evicted: Machine.Val | undefined;
  if (count >= Machine.MAX_MACHINES) {
    // The oldest unasked one, else the oldest: the last of its unasked, else the last of all, as
    // listMachines orders them.
    const all = listMachines(sql, accountId);
    const unasked = all.filter((m) => m.answer === "unasked");
    evicted = (unasked.length > 0 ? unasked : all).at(-1);
    if (evicted !== undefined)
      sql.exec(
        "DELETE FROM MachineAnswer WHERE accountId = ? AND machineId = ?",
        accountId,
        evicted.machineId,
      );
  }
  sql.exec(
    "INSERT INTO MachineAnswer (accountId, machineId, name, answer, askedAt, answeredAt) " +
      "VALUES (?, ?, ?, 'unasked', ?, NULL)",
    accountId,
    machine.id,
    machine.name,
    now,
  );
  return {
    kept: {
      machineId: machine.id,
      name: machine.name,
      answer: "unasked",
      askedAt: now,
      answeredAt: null,
    },
    stored: true,
    evicted,
  };
}

/** The person's answer. False when no such machine is kept, or it already said that. */
function setAnswer(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  answer: "githost" | "machine",
  now: number,
): boolean {
  return (
    sql
      .exec(
        "UPDATE MachineAnswer SET answer = ?, answeredAt = ? " +
          "WHERE accountId = ? AND machineId = ? AND answer <> ? RETURNING machineId",
        answer,
        now,
        accountId,
        machineId,
        answer,
      )
      .toArray().length > 0
  );
}

function selectSessionMachine(
  sql: SqlStorage,
  accountId: number,
  session: string,
): Machine.Session | undefined {
  return sql
    .exec<Machine.Session>(
      "SELECT session, machineId, name, transcripts, askedId FROM SessionMachine " +
        "WHERE accountId = ? AND session = ?",
      accountId,
      session,
    )
    .toArray()[0];
}

/** Which machine an agent's session runs on, and its transcripts' answer (1 W when it changed). */
function upsertSessionMachine(
  sql: SqlStorage,
  accountId: number,
  row: Machine.Session,
): void {
  sql.exec(
    "INSERT INTO SessionMachine (accountId, session, machineId, name, transcripts, askedId) " +
      "VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, session) DO UPDATE SET " +
      "transcripts = excluded.transcripts WHERE transcripts <> excluded.transcripts",
    accountId,
    row.session,
    row.machineId,
    row.name,
    row.transcripts,
    row.askedId,
  );
}

/**
 * One person's answer for the machine, for every session of the agent's there they were asked about
 * (a write for each whose answer changes: at most the sessions the agent keeps, once per answer).
 */
function setMachineAnswer(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  askedId: number,
  transcripts: Machine.Answer,
): void {
  sql.exec(
    "UPDATE SessionMachine SET transcripts = ? " +
      "WHERE accountId = ? AND machineId = ? AND askedId = ? AND transcripts <> ?",
    transcripts,
    accountId,
    machineId,
    askedId,
    transcripts,
  );
}

/** The answer `askedId` gave for this agent alone on the machine, if they gave one. */
function selectChoice(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  askedId: number,
): "githost" | "machine" | undefined {
  return sql
    .exec<{ answer: "githost" | "machine" }>(
      "SELECT answer FROM MachineChoice WHERE accountId = ? AND machineId = ? AND askedId = ?",
      accountId,
      machineId,
      askedId,
    )
    .toArray()[0]?.answer;
}

/** Set (or, null, take back) the answer `askedId` gives for this agent alone on the machine. */
function setChoice(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  askedId: number,
  answer: "githost" | "machine" | null,
  now: number,
): void {
  if (answer === null)
    sql.exec(
      "DELETE FROM MachineChoice WHERE accountId = ? AND machineId = ? AND askedId = ?",
      accountId,
      machineId,
      askedId,
    );
  else
    sql.exec(
      "INSERT INTO MachineChoice (accountId, machineId, askedId, answer, at) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, machineId, askedId) DO UPDATE SET answer = excluded.answer, " +
        "at = excluded.at",
      accountId,
      machineId,
      askedId,
      answer,
      now,
    );
}

/**
 * The machines this agent's kept sessions ran on that `askedId` answers for, each with its latest
 * name, their answer as its sessions last had it, and their choice for this agent (null: none). At
 * most the sessions the agent keeps are read.
 */
function selectChoices(
  sql: SqlStorage,
  accountId: number,
  askedId: number,
): Machine.Choice[] {
  // Bare columns beside max() are SQLite's, taken from the row with the max: the latest session's.
  return sql
    .exec<Machine.Choice & { latest: number }>(
      "SELECT m.machineId, m.name, m.transcripts, c.answer AS choice, max(m.rowid) AS latest " +
        "FROM SessionMachine m LEFT JOIN MachineChoice c ON c.accountId = m.accountId " +
        "AND c.machineId = m.machineId AND c.askedId = m.askedId " +
        "WHERE m.accountId = ? AND m.askedId = ? GROUP BY m.machineId ORDER BY m.name",
      accountId,
      askedId,
    )
    .toArray()
    .map(({ machineId, name, transcripts, choice }) => ({
      machineId,
      name,
      transcripts,
      choice,
    }));
}

/** Sessions let go take their machine rows. */
function deleteSessionMachines(
  sql: SqlStorage,
  accountId: number,
  sessions: readonly string[],
): void {
  for (const session of sessions)
    sql.exec(
      "DELETE FROM SessionMachine WHERE accountId = ? AND session = ?",
      accountId,
      session,
    );
}

export type { Ensured };
export {
  deleteSessionMachines,
  selectChoice,
  selectChoices,
  setChoice,
  ensureMachine,
  listMachines,
  machineMigrations as migrations,
  selectMachine,
  selectSessionMachine,
  setAnswer,
  setMachineAnswer,
  upsertSessionMachine,
};

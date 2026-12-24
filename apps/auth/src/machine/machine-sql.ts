// The machine aspect's DO SQL (migrations/session-machines). At a person's object: their
// machines and answers (MachineAnswer); at an agent's: which machine each of its own sessions runs on
// (SessionMachine). Every statement reads by a key.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0003 from "../../migrations/session-machines/0003-tables.sql";
import migration0004 from "../../migrations/session-machines/0004-asked-always.sql";
import migration0005 from "../../migrations/session-machines/0005-earlier.sql";
import migration0006 from "../../migrations/session-machines/0006-live.sql";
import migration0007 from "../../migrations/session-machines/0007-mark.sql";
import migration0008 from "../../migrations/session-machines/0008-old-plugin.sql";
import migration0009 from "../../migrations/session-machines/0009-pictures.sql";
import migration0010 from "../../migrations/session-machines/0010-subagents.sql";
import migration0011 from "../../migrations/session-machines/0011-used.sql";
import migration0012 from "../../migrations/session-machines/0012-given-name.sql";
import migration0013 from "../../migrations/session-machines/0013-called.sql";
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
  {
    aspect: "session-machines",
    version: 5,
    name: "earlier",
    sql: migration0005,
  },
  {
    aspect: "session-machines",
    version: 6,
    name: "live",
    sql: migration0006,
  },
  {
    aspect: "session-machines",
    version: 7,
    name: "mark",
    sql: migration0007,
  },
  {
    aspect: "session-machines",
    version: 8,
    name: "old-plugin",
    sql: migration0008,
  },
  {
    aspect: "session-machines",
    version: 9,
    name: "pictures",
    sql: migration0009,
  },
  {
    aspect: "session-machines",
    version: 10,
    name: "subagents",
    sql: migration0010,
  },
  {
    aspect: "session-machines",
    version: 11,
    name: "used",
    sql: migration0011,
  },
  {
    aspect: "session-machines",
    version: 12,
    name: "given-name",
    sql: migration0012,
  },
  {
    aspect: "session-machines",
    version: 13,
    name: "called",
    sql: migration0013,
  },
];

/** The row's `name` is what the computer calls itself; Machine.Val's is its person's where they gave one. */
const COLUMNS =
  "machineId, COALESCE(givenName, name) AS name, IIF(givenName IS NULL, NULL, name) AS callsItself, answer, earlier, pictures, subagents, askedAt, answeredAt, used, usedAll";

/** A MachineAnswer row as SQL has it: what a yes covers is 0 or 1, and who used it JSON. */
type MachineRow = Omit<
  Machine.Val,
  "earlier" | "pictures" | "subagents" | "used" | "usedAll"
> & {
  used: string;
  usedAll: number;
  earlier: number;
  pictures: number;
  subagents: number;
};

/** A mark no yes has had: made by SQLite, in the statement that keeps the answer. */
const NEW_MARK = "lower(hex(randomblob(12)))";

const machineOf = ({
  earlier,
  pictures,
  subagents,
  used,
  usedAll,
  ...row
}: MachineRow): Machine.Val => ({
  ...row,
  earlier: earlier === 1,
  pictures: pictures === 1,
  subagents: subagents === 1,
  // Written only by setUsed.
  used: JSON.parse(used) as Machine.Use[],
  usedAll: usedAll === 1,
});

function selectMachine(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
): Machine.Val | undefined {
  const row = sql
    .exec<MachineRow>(
      "SELECT " +
        COLUMNS +
        " FROM MachineAnswer WHERE accountId = ? AND machineId = ?",
      accountId,
      machineId,
    )
    .toArray()[0];
  return row === undefined ? undefined : machineOf(row);
}

/**
 * A person's machines, those waiting for their answer first, then the newest. At most MAX_MACHINES,
 * by the key, sorted here: no index gives this order, and so few rows cost less to sort in memory.
 */
function listMachines(sql: SqlStorage, accountId: number): Machine.Val[] {
  return sql
    .exec<MachineRow>(
      "SELECT " + COLUMNS + " FROM MachineAnswer WHERE accountId = ? LIMIT ?",
      accountId,
      Machine.MAX_MACHINES,
    )
    .toArray()
    .map(machineOf)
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
    if (evicted !== undefined) deleteMachine(sql, accountId, evicted.machineId);
  }
  sql.exec(
    "INSERT INTO MachineAnswer (accountId, machineId, name, answer, askedAt, answeredAt, usedAll) " +
      "VALUES (?, ?, ?, 'unasked', ?, NULL, 1)",
    accountId,
    machine.id,
    machine.name,
    now,
  );
  return {
    kept: {
      machineId: machine.id,
      name: machine.name,
      callsItself: null,
      answer: "unasked",
      earlier: false,
      pictures: false,
      subagents: false,
      askedAt: now,
      answeredAt: null,
      used: [],
      usedAll: true,
    },
    stored: true,
    evicted,
  };
}

/**
 * An agent of theirs is at work on `machine`, as just read, now: kept once in USED_EVERY for each agent (1 W then), and
 * the one that was there longest ago let go past MAX_USED.
 */
function setUsed(
  sql: SqlStorage,
  accountId: number,
  machine: Machine.Val,
  agentId: number,
  now: number,
): void {
  const last = machine.used.find((u) => u.agentId === agentId);
  if (last !== undefined && last.at > now - Machine.USED_EVERY) return;
  const used: Machine.Use[] = [
    { agentId, at: now },
    ...machine.used.filter((u) => u.agentId !== agentId),
  ];
  sql.exec(
    "UPDATE MachineAnswer SET used = ?, usedAll = ? WHERE accountId = ? AND machineId = ?",
    JSON.stringify(used.slice(0, Machine.MAX_USED)),
    machine.usedAll && used.length <= Machine.MAX_USED ? 1 : 0,
    accountId,
    machine.machineId,
  );
}

/** What its person calls it (1 W): what it calls itself, and it goes by that again. */
function renameMachine(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  name: string,
): void {
  sql.exec(
    "UPDATE MachineAnswer SET givenName = NULLIF(?, name) WHERE accountId = ? AND machineId = ?",
    name,
    accountId,
    machineId,
  );
}

/** The machine and its answer go (1 W): one that connects again is a new one, unasked. */
function deleteMachine(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
): void {
  sql.exec(
    "DELETE FROM MachineAnswer WHERE accountId = ? AND machineId = ?",
    accountId,
    machineId,
  );
}

/** Which yes the machine's answer is, or last was: null where there's been none. */
function selectMark(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
): string | null {
  return (
    sql
      .exec<{ mark: string | null }>(
        "SELECT mark FROM MachineAnswer WHERE accountId = ? AND machineId = ?",
        accountId,
        machineId,
      )
      .toArray()[0]?.mark ?? null
  );
}

/**
 * The person's answer, and with `githost` whether earlier conversations, pictures and subagents' work go
 * too (only then). A yes after any other answer has a new mark, and so has one that takes pictures or
 * subagents back: turned on again, they'd otherwise seem agreed to all along. One that only changes
 * `earlier`, or adds either, is the same yes. False when no such machine is kept, or it already said that.
 */
function setAnswer(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  answer: "githost" | "machine",
  earlier: boolean,
  pictures: boolean,
  subagents: boolean,
  now: number,
): boolean {
  const early = answer === "githost" && earlier ? 1 : 0;
  const seen = answer === "githost" && pictures ? 1 : 0;
  const helped = answer === "githost" && subagents ? 1 : 0;
  return (
    sql
      .exec(
        // The right-hand sides read the row as it was: `answer` there is the answer before this one.
        "UPDATE MachineAnswer SET mark = CASE WHEN ? = 'githost' AND (answer <> 'githost' OR pictures > ? OR subagents > ?) THEN " +
          NEW_MARK +
          " ELSE mark END, answer = ?, earlier = ?, pictures = ?, subagents = ?, answeredAt = ? " +
          "WHERE accountId = ? AND machineId = ? AND (answer <> ? OR earlier <> ? OR pictures <> ? OR subagents <> ?) RETURNING machineId",
        answer,
        seen,
        helped,
        answer,
        early,
        seen,
        helped,
        now,
        accountId,
        machineId,
        answer,
        early,
        seen,
        helped,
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
      "SELECT session, machineId, name, called, transcripts, askedId FROM SessionMachine " +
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
  subagents: boolean,
): void {
  sql.exec(
    "INSERT INTO SessionMachine (accountId, session, machineId, name, called, transcripts, askedId, subagents) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, session) DO UPDATE SET " +
      "transcripts = excluded.transcripts, subagents = excluded.subagents " +
      "WHERE transcripts <> excluded.transcripts OR subagents <> excluded.subagents",
    accountId,
    row.session,
    row.machineId,
    row.name,
    row.called,
    row.transcripts,
    row.askedId,
    subagents ? 1 : 0,
  );
}

/** Whether their answer covered subagents when the session last asked; undefined where it ran on no such machine. */
function selectSubagentsGo(
  sql: SqlStorage,
  accountId: number,
  session: string,
): boolean | undefined {
  const row = sql
    .exec<{ subagents: number }>(
      "SELECT subagents FROM SessionMachine WHERE accountId = ? AND session = ?",
      accountId,
      session,
    )
    .toArray()[0];
  return row === undefined ? undefined : row.subagents === 1;
}

/** Whether the plugin on the session's computer was too old for githost when it last sent something. */
function selectPluginOld(
  sql: SqlStorage,
  accountId: number,
  session: string,
): boolean {
  return (
    sql
      .exec<{ pluginOld: number }>(
        "SELECT pluginOld FROM SessionMachine WHERE accountId = ? AND session = ?",
        accountId,
        session,
      )
      .toArray()[0]?.pluginOld === 1
  );
}

/** Whether it is, as it sends something (1 W when that changed). */
function setPluginOld(
  sql: SqlStorage,
  accountId: number,
  session: string,
  old: boolean,
): void {
  const value = old ? 1 : 0;
  sql.exec(
    "UPDATE SessionMachine SET pluginOld = ? WHERE accountId = ? AND session = ? AND pluginOld <> ?",
    value,
    accountId,
    session,
    value,
  );
}

/** The generation at which the session last became the agent's live one; 0 for none (githost#315). */
function selectLive(
  sql: SqlStorage,
  accountId: number,
  session: string,
): number {
  return (
    sql
      .exec<{ live: number }>(
        "SELECT live FROM SessionMachine WHERE accountId = ? AND session = ?",
        accountId,
        session,
      )
      .toArray()[0]?.live ?? 0
  );
}

/**
 * The session is the agent's live one from now: a generation newer than any of its sessions has, and
 * never behind the clock, so it still grows after the newest ones are pruned (1 W). Returns it.
 */
function makeLive(
  sql: SqlStorage,
  accountId: number,
  session: string,
  now: number,
): number {
  return sql
    .exec<{ live: number }>(
      "UPDATE SessionMachine SET live = max(?, (SELECT coalesce(max(live), 0) + 1 FROM SessionMachine " +
        "WHERE accountId = ?)) WHERE accountId = ? AND session = ? RETURNING live",
      now,
      accountId,
      accountId,
      session,
    )
    .one().live;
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
  subagents: boolean,
): void {
  const helped = subagents ? 1 : 0;
  sql.exec(
    "UPDATE SessionMachine SET transcripts = ?, subagents = ? " +
      "WHERE accountId = ? AND machineId = ? AND askedId = ? AND (transcripts <> ? OR subagents <> ?)",
    transcripts,
    helped,
    accountId,
    machineId,
    askedId,
    transcripts,
    helped,
  );
}

/** What one person calls the machine, for every session of the agent's there that's theirs (a write for each it changes). */
function setCalled(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  askedId: number,
  called: string | null,
): void {
  sql.exec(
    "UPDATE SessionMachine SET called = ? " +
      "WHERE accountId = ? AND machineId = ? AND askedId = ? AND called IS NOT ?",
    called,
    accountId,
    machineId,
    askedId,
    called,
  );
}

/** The answer `askedId` gives for this agent alone on a machine: null once it's taken back. */
interface Chosen {
  readonly answer: "githost" | "machine" | null;
  readonly earlier: boolean;
  readonly pictures: boolean;
  readonly subagents: boolean;
  /** New with each change of the answer, taking back it, its pictures or its subagents included. */
  readonly mark: string;
  /** When the machine it's about was kept, or, where that isn't known, when it was given or taken back. */
  readonly at: number;
}

/** The answer `askedId` gave for this agent alone on the machine, if they ever gave one. */
function selectChoice(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  askedId: number,
): Chosen | undefined {
  const row = sql
    .exec<{
      answer: "githost" | "machine" | null;
      earlier: number;
      pictures: number;
      subagents: number;
      mark: string;
      at: number;
    }>(
      "SELECT answer, earlier, pictures, subagents, mark, at FROM MachineChoice WHERE accountId = ? AND machineId = ? AND askedId = ?",
      accountId,
      machineId,
      askedId,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        answer: row.answer,
        earlier: row.earlier === 1,
        pictures: row.pictures === 1,
        subagents: row.subagents === 1,
        mark: row.mark,
        at: row.at,
      };
}

/**
 * Set (or, null, take back) the answer `askedId` gives for this agent alone on the machine. One taken
 * back keeps its row, for its mark: the machine's yes they follow again isn't one that stood all along.
 */
function setChoice(
  sql: SqlStorage,
  accountId: number,
  machineId: string,
  askedId: number,
  answer: "githost" | "machine" | null,
  earlier: boolean,
  pictures: boolean,
  subagents: boolean,
  now: number,
): void {
  if (answer === null)
    sql.exec(
      "UPDATE MachineChoice SET answer = NULL, earlier = 0, pictures = 0, subagents = 0, mark = " +
        NEW_MARK +
        ", at = ? WHERE accountId = ? AND machineId = ? AND askedId = ? AND answer IS NOT NULL",
      now,
      accountId,
      machineId,
      askedId,
    );
  else
    sql.exec(
      "INSERT INTO MachineChoice (accountId, machineId, askedId, answer, earlier, pictures, subagents, mark, at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, " +
        NEW_MARK +
        ", ?) ON CONFLICT (accountId, machineId, askedId) DO UPDATE SET " +
        "mark = CASE WHEN answer IS excluded.answer AND pictures <= excluded.pictures AND subagents <= excluded.subagents THEN mark ELSE excluded.mark END, " +
        "answer = excluded.answer, earlier = excluded.earlier, pictures = excluded.pictures, subagents = excluded.subagents, at = excluded.at",
      accountId,
      machineId,
      askedId,
      answer,
      answer === "githost" && earlier ? 1 : 0,
      answer === "githost" && pictures ? 1 : 0,
      answer === "githost" && subagents ? 1 : 0,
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
    .exec<
      Omit<Machine.Choice, "earlier" | "pictures" | "subagents"> & {
        earlier: number | null;
        pictures: number | null;
        subagents: number | null;
        latest: number;
      }
    >(
      "SELECT m.machineId, m.name, m.transcripts, c.answer AS choice, c.earlier, c.pictures, c.subagents, max(m.rowid) AS latest " +
        "FROM SessionMachine m LEFT JOIN MachineChoice c ON c.accountId = m.accountId " +
        "AND c.machineId = m.machineId AND c.askedId = m.askedId " +
        "WHERE m.accountId = ? AND m.askedId = ? GROUP BY m.machineId ORDER BY m.name",
      accountId,
      askedId,
    )
    .toArray()
    .map(
      ({
        machineId,
        name,
        transcripts,
        choice,
        earlier,
        pictures,
        subagents,
      }) => ({
        machineId,
        name,
        transcripts,
        choice,
        earlier: earlier === 1,
        pictures: pictures === 1,
        subagents: subagents === 1,
      }),
    );
}

/** The machine rows of sessions moved to the past, which keep whose computer it was themselves. */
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

export type { Chosen, Ensured };
export {
  deleteMachine,
  deleteSessionMachines,
  makeLive,
  selectLive,
  selectPluginOld,
  selectChoice,
  selectChoices,
  setChoice,
  ensureMachine,
  listMachines,
  machineMigrations as migrations,
  selectMachine,
  selectMark,
  selectSessionMachine,
  selectSubagentsGo,
  setAnswer,
  renameMachine,
  setUsed,
  setMachineAnswer,
  setCalled,
  setPluginOld,
  upsertSessionMachine,
};

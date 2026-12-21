// The codespace aspect's SQL (migrations/codespace/), at a person's object: the codespaces they made.
// Nothing limits how many, so every read goes by a key or an index and stops at a count of its own.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type { MachineState } from "@githost/lib/machine-state";
import migration0001 from "../../migrations/codespace/0001-initial.sql";
import migration0002 from "../../migrations/codespace/0002-told.sql";
import migration0003 from "../../migrations/codespace/0003-ask.sql";
import migration0004 from "../../migrations/codespace/0004-setup.sql";
import type { MachineSetup } from "@githost/lib/machine-setup";
import * as Codespace from "./codespace.ts";

const migrations: readonly Migration[] = [
  { aspect: "codespace", version: 1, name: "initial", sql: migration0001 },
  { aspect: "codespace", version: 2, name: "told", sql: migration0002 },
  { aspect: "codespace", version: 3, name: "ask", sql: migration0003 },
  { aspect: "codespace", version: 4, name: "setup", sql: migration0004 },
];

const COLUMNS =
  "id, number, name, displayName, repoId, repoOwnerId, ref, devcontainerPath, setupCommit, size, " +
  "idleMinutes, retentionMinutes, createdAt, lastUsedAt, expiresAt, state, stateAt, stateWhy, " +
  "stoppedBy, signedIn, everSignedIn, standingBy, choice, agents, gitRef, gitAhead, gitBehind, gitUncommitted, gitAt, seq, accessEndedAt, orgSecrets, setup";

const one = (rows: readonly Codespace.Row[]): Codespace.Val | undefined =>
  rows[0] === undefined ? undefined : Codespace.fromRow(rows[0]);

function select(sql: SqlStorage, name: string): Codespace.Val | undefined {
  return one(
    sql
      .exec<Codespace.Row>(
        "SELECT " + COLUMNS + " FROM Codespace WHERE name = ?",
        name,
      )
      .toArray(),
  );
}

/** One by its runner's id, as its queue and its machine know it. */
function selectById(sql: SqlStorage, id: string): Codespace.Val | undefined {
  return one(
    sql
      .exec<Codespace.Row>(
        "SELECT " + COLUMNS + " FROM Codespace WHERE id = ?",
        id,
      )
      .toArray(),
  );
}

/** Those one press made, in the order it made them. */
function selectMade(sql: SqlStorage, key: string): readonly Codespace.Val[] {
  return sql
    .exec<Codespace.Row>(
      "SELECT " + COLUMNS + " FROM Codespace WHERE madeKey = ? ORDER BY rowid",
      key,
    )
    .toArray()
    .map(Codespace.fromRow);
}

/** A page of them, last used first: all, one repository's, or those standing by that wait for a sign-in. */
function list(
  sql: SqlStorage,
  of: {
    readonly repoId: number | null;
    readonly waiting: boolean;
    readonly after: Codespace.After | null;
    readonly limit: number;
  },
): readonly Codespace.Val[] {
  const where: string[] = [];
  const values: (string | number)[] = [];
  if (of.repoId !== null) {
    where.push("repoId = ?");
    values.push(of.repoId);
  }
  if (of.waiting) where.push("standingBy = 1 AND signedIn = 0");
  if (of.after !== null) {
    where.push("(lastUsedAt, number) < (?, ?)");
    values.push(of.after.lastUsedAt, of.after.number);
  }
  return sql
    .exec<Codespace.Row>(
      "SELECT " +
        COLUMNS +
        " FROM Codespace" +
        (where.length === 0 ? "" : " WHERE " + where.join(" AND ")) +
        " ORDER BY lastUsedAt DESC, number DESC LIMIT ?",
      ...values,
      of.limit,
    )
    .toArray()
    .map(Codespace.fromRow);
}

/** How many there are, or are so far: it reads one past COUNTED at most. */
function count(
  sql: SqlStorage,
  which: "all" | "waiting" | "up",
): Codespace.Count {
  const from = {
    all: "Codespace",
    waiting: "Codespace WHERE standingBy = 1 AND signedIn = 0",
    up: "Codespace WHERE state NOT IN ('Shutdown', 'Failed')",
  }[which];
  const n =
    sql
      .exec<{ readonly n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM " + from + " LIMIT ?)",
        Codespace.COUNTED + 1,
      )
      .toArray()[0]?.n ?? 0;
  return {
    count: Math.min(n, Codespace.COUNTED),
    more: n > Codespace.COUNTED,
  };
}

/** How many there are, counted no further than one past `most`. */
function countTo(sql: SqlStorage, most: number): number {
  return (
    sql
      .exec<{ readonly n: number }>(
        "SELECT count(*) AS n FROM (SELECT 1 FROM Codespace LIMIT ?)",
        most + 1,
      )
      .toArray()[0]?.n ?? 0
  );
}

/** A codespace made now: queued for its first machine. */
function insert(
  sql: SqlStorage,
  c: Codespace.Settings & {
    readonly id: string;
    readonly number: number;
    readonly name: string;
    readonly on: Codespace.On | null;
    readonly standingBy: boolean;
    readonly key: string | null;
  },
  now: number,
): void {
  sql.exec(
    "INSERT INTO Codespace (id, number, name, displayName, repoId, repoOwnerId, ref, devcontainerPath, " +
      "setupCommit, size, idleMinutes, retentionMinutes, createdAt, lastUsedAt, state, stateAt, standingBy, madeKey) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Queued', ?, ?, ?)",
    c.id,
    c.number,
    c.name,
    c.displayName,
    c.on?.repoId ?? null,
    c.on?.ownerId ?? null,
    c.on?.ref ?? null,
    c.on?.devcontainerPath ?? null,
    c.on?.setupCommit ?? null,
    c.size,
    c.idleMinutes,
    c.retentionMinutes,
    now,
    now,
    now,
    c.standingBy ? 1 : 0,
    c.key,
  );
}

/**
 * How long one is kept from when it went down: the minutes it's set to, never under KEPT_LEAST_MS when its
 * person didn't choose that moment, and never past KEPT_MS. Binds the two limits, in that order.
 */
const keptMs = (minutes: string, notTheirs: string): string =>
  `min(max(${minutes} * 60000, CASE WHEN ${notTheirs} THEN ? ELSE 0 END), ?)`;

/** What its person changed. */
function setSettings(
  sql: SqlStorage,
  id: string,
  settings: Codespace.Settings,
): void {
  sql.exec(
    "UPDATE Codespace SET seq = seq + 1, displayName = ?, size = ?, idleMinutes = ?, retentionMinutes = ?, " +
      // One asleep goes when the new time says, counted from when it fell asleep.
      "expiresAt = CASE WHEN expiresAt IS NOT NULL THEN stateAt + " +
      keptMs("?", "state = 'Failed' OR stoppedBy IS NOT NULL") +
      " END WHERE id = ?",
    settings.displayName,
    settings.size,
    settings.idleMinutes,
    settings.retentionMinutes,
    settings.retentionMinutes,
    Codespace.KEPT_LEAST_MS,
    Codespace.KEPT_MS,
    id,
  );
}

/**
 * Its machine's state as told at `at`; an older word than the one kept changes nothing. Asleep or failed,
 * the time it's kept runs from here; anything else ends that. Only coming up is a use of it.
 */
function setState(
  sql: SqlStorage,
  id: string,
  told: {
    readonly state: MachineState;
    readonly at: number;
    readonly why: string | null;
    readonly stoppedBy: number | null;
  },
): boolean {
  const down = told.state === "Shutdown" || told.state === "Failed";
  return (
    sql.exec(
      "UPDATE Codespace SET seq = seq + 1, state = ?, stateAt = ?, stateWhy = ?, " +
        "stoppedBy = CASE WHEN ? THEN coalesce(?, stoppedBy) END, " +
        "expiresAt = CASE WHEN ? THEN ? + " +
        keptMs("retentionMinutes", "? OR coalesce(?, stoppedBy) IS NOT NULL") +
        " END, " +
        "lastUsedAt = CASE WHEN ? AND state <> 'Available' THEN max(lastUsedAt, ?) ELSE lastUsedAt END " +
        "WHERE id = ? AND stateAt <= ?",
      told.state,
      told.at,
      told.state === "Failed" ? told.why : null,
      down || told.state === "ShuttingDown" ? 1 : 0,
      told.stoppedBy,
      down ? 1 : 0,
      told.at,
      told.state === "Failed" ? 1 : 0,
      told.stoppedBy,
      Codespace.KEPT_LEAST_MS,
      Codespace.KEPT_MS,
      told.state === "Available" ? 1 : 0,
      told.at,
      id,
      told.at,
    ).rowsWritten > 0
  );
}

/** Whether Claude Code says it's signed in there, as its machine last reported; null: it can't say. */
function setSignedIn(
  sql: SqlStorage,
  id: string,
  signedIn: boolean | null,
): void {
  const value = signedIn === null ? null : signedIn ? 1 : 0;
  sql.exec(
    "UPDATE Codespace SET signedIn = ?, everSignedIn = max(everSignedIn, coalesce(?, 0)) " +
      "WHERE id = ? AND signedIn IS NOT ?",
    value,
    value,
    id,
    value,
  );
}

/** How its setup stands, as its machine said. */
function setSetup(sql: SqlStorage, id: string, setup: MachineSetup): void {
  sql.exec(
    "UPDATE Codespace SET setup = ?1 WHERE id = ?2 AND setup IS NOT ?1",
    JSON.stringify(setup),
    id,
  );
}

/**
 * Its person chose whether their agents may work there, as its queue took it: `choice` is that choice's
 * number, and one no newer than the one kept changes nothing.
 */
function setStandingBy(
  sql: SqlStorage,
  id: string,
  told: { readonly standingBy: boolean; readonly choice: number },
): void {
  sql.exec(
    "UPDATE Codespace SET standingBy = ?, choice = ? WHERE id = ? AND choice < ?",
    told.standingBy ? 1 : 0,
    told.choice,
    id,
    told.choice,
  );
}

/** What git said of its clone when its machine last looked. */
function setGit(sql: SqlStorage, id: string, git: Codespace.Git): void {
  sql.exec(
    "UPDATE Codespace SET seq = seq + 1, gitRef = ?, gitAhead = ?, gitBehind = ?, gitUncommitted = ?, gitAt = ? WHERE id = ?",
    git.ref,
    git.ahead,
    git.behind,
    git.uncommitted ? 1 : 0,
    git.at,
    id,
  );
}

/**
 * Whether its person may use codespaces on its repository, as the repository's owner said at `now`, and
 * whose the repository is. When access ended stays as it was first heard.
 */
function setAccess(
  sql: SqlStorage,
  id: string,
  said: { readonly may: boolean; readonly ownerId: number },
  now: number,
): void {
  sql.exec(
    "UPDATE Codespace SET seq = seq + (repoOwnerId <> ?1), repoOwnerId = ?1, " +
      "accessEndedAt = CASE WHEN ?2 THEN NULL ELSE coalesce(accessEndedAt, ?3) END " +
      "WHERE id = ?4 AND repoId IS NOT NULL AND (repoOwnerId <> ?1 OR (accessEndedAt IS NULL) <> ?2)",
    said.ownerId,
    said.may ? 1 : 0,
    now,
    id,
  );
}

/** It has been given these of its repository's organization's secrets too, by name. */
function addOrgSecrets(
  sql: SqlStorage,
  id: string,
  names: readonly string[],
): void {
  const had = selectById(sql, id)?.orgSecrets;
  if (had === undefined || names.every((n) => had.includes(n))) return;
  sql.exec(
    "UPDATE Codespace SET seq = seq + 1, orgSecrets = ? WHERE id = ?",
    JSON.stringify([...new Set([...had, ...names])].sort()),
    id,
  );
}

/** One whose repository's owner is still to hear of it. */
type Untold = {
  readonly id: string;
  /** Whose Tenant has it on its list now; null: nobody's. */
  readonly toldId: number | null;
  readonly due: number;
};

function selectUntold(sql: SqlStorage, limit: number): readonly Untold[] {
  return sql
    .exec<Untold>(
      "SELECT id, toldId, due FROM CodespaceTold WHERE due > 0 ORDER BY id LIMIT ?",
      limit,
    )
    .toArray();
}

/** `ownerId` has it on their list as it was at `one.due`; what changed since is still to tell. */
function setTold(sql: SqlStorage, one: Untold, ownerId: number | null): void {
  sql.exec(
    "UPDATE CodespaceTold SET toldId = ?, due = due - ? WHERE id = ?",
    ownerId,
    one.due,
    one.id,
  );
}

/** It's deleted, and nobody has it on a list any more. */
function removeTold(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM CodespaceTold WHERE id = ?", id);
}

function remove(sql: SqlStorage, id: string): void {
  sql.exec("DELETE FROM Codespace WHERE id = ?", id);
}

/** Add an act to what its queue is still to be asked: the newest press of each kind is the one it hears. */
function ask(
  sql: SqlStorage,
  id: string,
  of: Partial<Pick<Codespace.Ask, "up" | "standing">>,
): void {
  const flag = (value: boolean | null | undefined): number | null =>
    value === undefined || value === null ? null : value ? 1 : 0;
  sql.exec(
    "INSERT INTO CodespaceAsk (id, up, standing, asks) VALUES (?, ?, ?, 1) ON CONFLICT DO UPDATE SET " +
      "up = coalesce(excluded.up, up), standing = coalesce(excluded.standing, standing), asks = asks + 1",
    id,
    flag(of.up),
    flag(of.standing),
  );
}

function selectAsk(sql: SqlStorage, id: string): Codespace.Ask | undefined {
  const row = sql
    .exec<{ up: number | null; standing: number | null; asks: number }>(
      "SELECT up, standing, asks FROM CodespaceAsk WHERE id = ?",
      id,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        up: row.up === null ? null : row.up === 1,
        standing: row.standing === null ? null : row.standing === 1,
        asks: row.asks,
      };
}

/** Its queue has heard `asked`. Whether that's all: an act made meanwhile is still to be asked. */
function heard(sql: SqlStorage, id: string, asked: Codespace.Ask): boolean {
  sql.exec(
    "DELETE FROM CodespaceAsk WHERE id = ? AND asks = ?",
    id,
    asked.asks,
  );
  return selectAsk(sql, id) === undefined;
}

/** When the next is deleted for age, or its person told it's soon, ms; null: none is asleep. */
function nextExpiry(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly at: number | null }>(
      "SELECT min(at) AS at FROM (SELECT min(expiresAt) AS at FROM Codespace WHERE expiresAt IS NOT NULL " +
        "UNION ALL SELECT min(warnAt) FROM Codespace WHERE warnAt IS NOT NULL)",
    )
    .one().at;
}

/** The next whose person is to be told that it's deleted soon, which this says they were. */
function takeWarned(sql: SqlStorage, now: number): Codespace.Val | undefined {
  const c = one(
    sql
      .exec<Codespace.Row>(
        "SELECT " +
          COLUMNS +
          " FROM Codespace WHERE warnAt IS NOT NULL AND warnAt <= ? ORDER BY warnAt LIMIT 1",
        now,
      )
      .toArray(),
  );
  if (c !== undefined)
    sql.exec("UPDATE Codespace SET warnAt = NULL WHERE id = ?", c.id);
  return c;
}

/** Those asleep past the time they're kept, the longest past first. */
function listExpired(
  sql: SqlStorage,
  now: number,
  limit: number,
): readonly Codespace.Val[] {
  return sql
    .exec<Codespace.Row>(
      "SELECT " +
        COLUMNS +
        " FROM Codespace WHERE expiresAt IS NOT NULL AND expiresAt <= ? ORDER BY expiresAt LIMIT ?",
      now,
      limit,
    )
    .toArray()
    .map(Codespace.fromRow);
}

export type { Untold };
export {
  addOrgSecrets,
  ask,
  count,
  countTo,
  heard,
  insert,
  list,
  listExpired,
  migrations,
  nextExpiry,
  remove,
  removeTold,
  select,
  selectAsk,
  selectById,
  selectMade,
  selectUntold,
  setAccess,
  setGit,
  setSettings,
  setSetup,
  setSignedIn,
  setStandingBy,
  setState,
  setTold,
  takeWarned,
};

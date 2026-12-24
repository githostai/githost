// The codespace aspect's one row: what a person's own codespace has beside its runner row. Only this
// module writes it, and only for a runner of kind `codespace`.
import {
  type CodespaceShut,
  isCodespaceShut,
} from "@githost/lib/codespace-shut";
import { type AgentFolders, agentFoldersOf } from "@githost/lib/agent-folders";
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import migration0001 from "../../../migrations/runner-queue/codespace/0001-tables.sql";
import migration0002 from "../../../migrations/runner-queue/codespace/0002-standing-by.sql";
import migration0003 from "../../../migrations/runner-queue/codespace/0003-sandbox.sql";
import migration0004 from "../../../migrations/runner-queue/codespace/0004-setup.sql";
import migration0005 from "../../../migrations/runner-queue/codespace/0005-display.sql";
import migration0006 from "../../../migrations/runner-queue/codespace/0006-keep.sql";
import migration0007 from "../../../migrations/runner-queue/codespace/0007-unpushed.sql";
import migration0008 from "../../../migrations/runner-queue/codespace/0008-stopped.sql";
import migration0009 from "../../../migrations/runner-queue/codespace/0009-crashes.sql";
import migration0010 from "../../../migrations/runner-queue/codespace/0010-locked.sql";
import migration0011 from "../../../migrations/runner-queue/codespace/0011-ending.sql";
import migration0012 from "../../../migrations/runner-queue/codespace/0012-up.sql";
import migration0013 from "../../../migrations/runner-queue/codespace/0013-folders.sql";
import migration0014 from "../../../migrations/runner-queue/codespace/0014-unused.sql";
import migration0015 from "../../../migrations/runner-queue/codespace/0015-shut.sql";
import migration0016 from "../../../migrations/runner-queue/codespace/0016-shut-stop.sql";
import migration0017 from "../../../migrations/runner-queue/codespace/0017-keeping.sql";
import { machineSetupOf, type MachineSetup } from "@githost/lib/machine-setup";
import {
  machineUnpushedOf,
  type MachineUnpushed,
} from "@githost/lib/machine-unpushed";
import type * as RunnerQueue from "../runner-queue.ts";

const codespaceMigrations: readonly Migration[] = [
  { aspect: "codespace", version: 1, name: "tables", sql: migration0001 },
  { aspect: "codespace", version: 2, name: "standing-by", sql: migration0002 },
  { aspect: "codespace", version: 3, name: "sandbox", sql: migration0003 },
  { aspect: "codespace", version: 4, name: "setup", sql: migration0004 },
  { aspect: "codespace", version: 5, name: "display", sql: migration0005 },
  { aspect: "codespace", version: 6, name: "keep", sql: migration0006 },
  { aspect: "codespace", version: 7, name: "unpushed", sql: migration0007 },
  { aspect: "codespace", version: 8, name: "stopped", sql: migration0008 },
  { aspect: "codespace", version: 9, name: "crashes", sql: migration0009 },
  { aspect: "codespace", version: 10, name: "locked", sql: migration0010 },
  { aspect: "codespace", version: 11, name: "ending", sql: migration0011 },
  { aspect: "codespace", version: 12, name: "up", sql: migration0012 },
  { aspect: "codespace", version: 13, name: "folders", sql: migration0013 },
  { aspect: "codespace", version: 14, name: "unused", sql: migration0014 },
  { aspect: "codespace", version: 15, name: "shut", sql: migration0015 },
  { aspect: "codespace", version: 16, name: "shut-stop", sql: migration0016 },
  { aspect: "codespace", version: 17, name: "keeping", sql: migration0017 },
];

interface CodespaceVal {
  readonly idleMinutes: number;
  /** Since when its person wants it up though no job waits, ms; null: they don't. */
  readonly wantedAt: number | null;
  /** When its person stopped it, ms, while that holds; null: it isn't stopped, or fell asleep by itself. */
  readonly stoppedAt: number | null;
  /** Whether it's locked (auth's codespace.ts), and when it last stopped being, ms. */
  readonly locked: boolean;
  readonly unlockedAt: number | null;
  /** Why it's locked; null while it isn't, or where its Account hasn't said. */
  readonly shut: CodespaceShut | null;
  /** When it was stopped as its person's access ended, ms, until it's unlocked; null: it wasn't. */
  readonly shutStop: number | null;
  /** Whether the machine that was up as it was locked is still to end (standing-by.ts). */
  readonly ending: boolean;
  /** When its githostd first asked for work since it last came up, ms; null while it's down. */
  readonly upAt: number | null;
  /** Whether Claude Code is signed in there; null: githostd hasn't said. */
  readonly signedIn: boolean | null;
  /** Whether it's standing by for its person's agents, as they last chose, and how many times they have. */
  readonly standingBy: boolean;
  readonly choice: number;
  /** How its setup stands; null: githostd hasn't said. */
  readonly setup: MachineSetup | null;
  /** The work there that no remote has, as it came to rest; null: it's up, or nobody has looked. */
  readonly unpushed: MachineUnpushed | null;
  /** The name its person gave it; null: auth hasn't said since it was made. */
  readonly displayName: string | null;
}

function selectCodespace(sql: SqlStorage): CodespaceVal | undefined {
  const row = sql
    .exec<{
      readonly idleMinutes: number;
      readonly wantedAt: number | null;
      readonly stoppedAt: number | null;
      readonly locked: number;
      readonly unlockedAt: number | null;
      readonly shut: string | null;
      readonly shutStop: number | null;
      readonly ending: number;
      readonly upAt: number | null;
      readonly signedIn: number | null;
      readonly standingBy: number;
      readonly choice: number;
      readonly setup: string | null;
      readonly unpushed: string | null;
      readonly displayName: string | null;
    }>(
      "SELECT idle_minutes AS idleMinutes, wanted_at AS wantedAt, stopped_at AS stoppedAt, locked, unlocked_at AS unlockedAt, shut, shut_stop AS shutStop, ending, up_at AS upAt, signed_in AS signedIn, standing_by AS standingBy, choice, setup, unpushed, display_name AS displayName FROM codespace WHERE k = 1",
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        ...row,
        locked: row.locked === 1,
        shut: isCodespaceShut(row.shut) ? row.shut : null,
        ending: row.ending === 1,
        signedIn: row.signedIn === null ? null : row.signedIn === 1,
        standingBy: row.standingBy === 1,
        setup:
          row.setup === null
            ? null
            : (machineSetupOf(JSON.parse(row.setup)) ?? null),
        unpushed:
          row.unpushed === null
            ? null
            : (machineUnpushedOf(JSON.parse(row.unpushed)) ?? null),
      };
}

/** Its settings and name, as its person has them now; made with the choice their record of it has. */
function putSettings(
  sql: SqlStorage,
  settings: { readonly idleMinutes: number; readonly displayName: string },
  made: RunnerQueue.StandingBy,
): void {
  sql.exec(
    "INSERT INTO codespace (k, idle_minutes, display_name, standing_by, choice) VALUES (1, ?, ?, ?, ?) " +
      "ON CONFLICT (k) DO UPDATE SET idle_minutes = excluded.idle_minutes, display_name = excluded.display_name",
    settings.idleMinutes,
    settings.displayName,
    made.on ? 1 : 0,
    made.choice,
  );
}

function setStanding(sql: SqlStorage, to: RunnerQueue.StandingBy): void {
  sql.exec(
    "UPDATE codespace SET standing_by = ?, choice = ? WHERE k = 1",
    to.on ? 1 : 0,
    to.choice,
  );
}

/** Its person wants it up, from `now` unless they already did; null: nobody waits for it any more. */
function setWanted(sql: SqlStorage, now: number | null): void {
  if (now === null)
    sql.exec(
      "UPDATE codespace SET wanted_at = NULL WHERE k = 1 AND wanted_at IS NOT NULL",
    );
  else
    sql.exec(
      "UPDATE codespace SET wanted_at = ? WHERE k = 1 AND wanted_at IS NULL",
      now,
    );
}

/** Its machine stopped with nobody asking, so many times in a row; null: it isn't started again by itself. */
function setCrashes(sql: SqlStorage, crashes: number | null): void {
  sql.exec(
    "UPDATE codespace SET crashes = ?1 WHERE k = 1 AND crashes IS NOT ?1",
    crashes,
  );
}

function selectCrashes(sql: SqlStorage): number | null {
  return (
    sql
      .exec<{ readonly crashes: number | null }>(
        "SELECT crashes FROM codespace WHERE k = 1",
      )
      .toArray()[0]?.crashes ?? null
  );
}

/** Its person stopped it at `at`; null: that no longer holds. */
function setStopped(sql: SqlStorage, at: number | null): void {
  if (at === null)
    sql.exec(
      "UPDATE codespace SET stopped_at = NULL WHERE k = 1 AND stopped_at IS NOT NULL",
    );
  else sql.exec("UPDATE codespace SET stopped_at = ? WHERE k = 1", at);
}

/** It's locked; or isn't any more, from `at`. */
function setLocked(sql: SqlStorage, locked: boolean, at: number): void {
  if (locked) sql.exec("UPDATE codespace SET locked = 1 WHERE k = 1");
  else
    sql.exec(
      "UPDATE codespace SET locked = 0, unlocked_at = ? WHERE k = 1",
      at,
    );
}

/** Why it's locked now; null: it isn't. */
function setShut(sql: SqlStorage, shut: CodespaceShut | null): void {
  sql.exec(
    "UPDATE codespace SET shut = ?1 WHERE k = 1 AND shut IS NOT ?1",
    shut,
  );
}

/** It's stopped as its person's access ended, at `at`; null: that's over. */
function setShutStop(sql: SqlStorage, at: number | null): void {
  sql.exec("UPDATE codespace SET shut_stop = ? WHERE k = 1", at);
}

/** It's locked, and its machine is asked to stop. */
function setEnding(sql: SqlStorage): void {
  sql.exec("UPDATE codespace SET ending = 1 WHERE k = 1 AND ending = 0");
}

/** Its machine is up since `at`; null: it's down. */
function setUp(sql: SqlStorage, at: number | null): void {
  if (at === null)
    sql.exec(
      "UPDATE codespace SET up_at = NULL WHERE k = 1 AND up_at IS NOT NULL",
    );
  else sql.exec("UPDATE codespace SET up_at = ? WHERE k = 1", at);
}

/** Its machine has ended, or none was there to stop. */
function setEnded(sql: SqlStorage): void {
  sql.exec("UPDATE codespace SET ending = 0 WHERE k = 1 AND ending = 1");
}

function setSignedIn(sql: SqlStorage, signedIn: boolean): void {
  sql.exec("UPDATE codespace SET signed_in = ? WHERE k = 1", signedIn ? 1 : 0);
}

function setSetup(sql: SqlStorage, setup: MachineSetup): void {
  sql.exec("UPDATE codespace SET setup = ? WHERE k = 1", JSON.stringify(setup));
}

function setUnpushed(sql: SqlStorage, unpushed: MachineUnpushed | null): void {
  sql.exec(
    "UPDATE codespace SET unpushed = ? WHERE k = 1",
    unpushed === null ? null : JSON.stringify(unpushed),
  );
}

/** The folders agents have there, as githostd last said (1 R); undefined: it never has. */
function selectFolders(sql: SqlStorage): AgentFolders | undefined {
  const kept = sql
    .exec<{ readonly folders: string | null }>(
      "SELECT folders FROM codespace WHERE k = 1",
    )
    .toArray()[0]?.folders;
  return kept == null ? undefined : agentFoldersOf(JSON.parse(kept));
}

function setFolders(sql: SqlStorage, folders: AgentFolders): void {
  sql.exec(
    "UPDATE codespace SET folders = ? WHERE k = 1",
    JSON.stringify(folders),
  );
}

/** It's deleted: what its last looks found there is nobody's to read any more, and names files (1 W). */
function clearFound(sql: SqlStorage): void {
  sql.exec("UPDATE codespace SET unpushed = NULL, folders = NULL WHERE k = 1");
}

/** What it's to keep, as its githostd takes it; undefined: nothing (1 R). */
function selectKeep(sql: SqlStorage): RunnerQueue.KeepJob | undefined {
  const row = sql
    .exec<{ readonly keep: string | null }>(
      "SELECT keep FROM codespace WHERE k = 1",
    )
    .toArray()[0];
  return row === undefined || row.keep === null
    ? undefined
    : keepJobOf(JSON.parse(row.keep));
}

/** A stored keep, read back: what PUT /codespace/keep took, so only its own fields. */
function keepJobOf(value: unknown): RunnerQueue.KeepJob | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const id: unknown = Reflect.get(value, "id");
  const ref: unknown = Reflect.get(value, "ref");
  const token: unknown = Reflect.get(value, "token");
  const downloads: unknown = Reflect.get(value, "downloads");
  const author: unknown = Reflect.get(value, "author");
  if (typeof id !== "string" || typeof author !== "object" || author === null)
    return undefined;
  const name: unknown = Reflect.get(author, "name");
  const email: unknown = Reflect.get(author, "email");
  if (typeof name !== "string" || typeof email !== "string") return undefined;
  const whose = { id, kind: "keep" as const, author: { name, email } };
  if (typeof downloads === "string") return { ...whose, downloads };
  return typeof ref === "string" && typeof token === "string"
    ? { ...whose, ref, token }
    : undefined;
}

/** What to keep now, replacing what was; null once it's handed (1 W). */
function setKeep(sql: SqlStorage, keep: RunnerQueue.KeepJob | null): void {
  sql.exec(
    "UPDATE codespace SET keep = ? WHERE k = 1",
    keep === null ? null : JSON.stringify(keep),
  );
}

/** Handed what to keep: nothing waits to be, and until its machine ends it's up for it, `unasked` where githost brought it up by itself (1 W). */
function setKeeping(sql: SqlStorage, unasked: boolean): void {
  sql.exec(
    "UPDATE codespace SET keep = NULL, keeping = ? WHERE k = 1",
    unasked ? 2 : 1,
  );
}

/** Another machine than one that took a keep is up (1 W, only where that changes anything). */
function notKeeping(sql: SqlStorage): void {
  sql.exec("UPDATE codespace SET keeping = 0 WHERE k = 1 AND keeping <> 0");
}

/** The machine that started at `start` ended: the next is up for something else (1 W). */
function endKeeping(sql: SqlStorage, start: number): void {
  sql.exec(
    "UPDATE codespace SET uncharged = CASE WHEN keeping = 2 THEN ? ELSE uncharged END, keeping = 0 WHERE k = 1 AND keeping <> 0",
    start,
  );
}

/** Whether its machine is up, or asked up, for what it's to keep (1 R). */
function isKeeping(sql: SqlStorage): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM codespace WHERE k = 1 AND (keep IS NOT NULL OR keeping <> 0)",
      )
      .toArray().length > 0
  );
}

/** Whether the machine that started at `start` ran only because githost meant to delete its codespace (1 R). */
function isUncharged(sql: SqlStorage, start: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM codespace WHERE k = 1 AND (keeping = 2 OR uncharged = ?)",
        start,
      )
      .toArray().length > 0
  );
}

export type { CodespaceVal as Val };
export {
  codespaceMigrations as migrations,
  putSettings,
  selectCodespace as select,
  setSetup,
  setUnpushed,
  clearFound,
  selectFolders,
  setFolders,
  selectCrashes,
  selectKeep,
  setKeeping,
  endKeeping,
  notKeeping,
  isKeeping,
  isUncharged,
  setCrashes,
  setEnded,
  setKeep,
  setEnding,
  setLocked,
  setShut,
  setShutStop,
  setSignedIn,
  setStanding,
  setStopped,
  setUp,
  setWanted,
};

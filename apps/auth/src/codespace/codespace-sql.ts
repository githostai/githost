// The codespace aspect's SQL (migrations/codespace/), at a person's object: the codespaces they made.
// Nothing limits how many, so every read goes by a key or an index and stops at a count of its own.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Migration } from "@githost/lib/migrate";
import type { MachineState } from "@githost/lib/machine-state";
import migration0001 from "../../migrations/codespace/0001-initial.sql";
import migration0002 from "../../migrations/codespace/0002-told.sql";
import migration0003 from "../../migrations/codespace/0003-ask.sql";
import migration0004 from "../../migrations/codespace/0004-setup.sql";
import migration0005 from "../../migrations/codespace/0005-credential.sql";
import migration0006 from "../../migrations/codespace/0006-keep.sql";
import migration0007 from "../../migrations/codespace/0007-image.sql";
import migration0008 from "../../migrations/codespace/0008-image-asked.sql";
import migration0009 from "../../migrations/codespace/0009-unpushed.sql";
import migration0010 from "../../migrations/codespace/0010-made-with.sql";
import migration0011 from "../../migrations/codespace/0011-locked.sql";
import migration0012 from "../../migrations/codespace/0012-let-go.sql";
import migration0013 from "../../migrations/codespace/0013-crashes.sql";
import migration0014 from "../../migrations/codespace/0014-connection-line-kept.sql";
import migration0015 from "../../migrations/codespace/0015-signed-out.sql";
import migration0016 from "../../migrations/codespace/0016-save.sql";
import migration0017 from "../../migrations/codespace/0017-folders.sql";
import migration0018 from "../../migrations/codespace/0018-unused.sql";
import migration0019 from "../../migrations/codespace/0019-look.sql";
import migration0020 from "../../migrations/codespace/0020-kept-stop.sql";
import migration0021 from "../../migrations/codespace/0021-unsaved.sql";
import migration0022 from "../../migrations/codespace/0022-last.sql";
import type * as Inbound from "@githost/lib/inbound";
import type { MachineCrash } from "@githost/lib/machine-crash";
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import type { MachineSetup } from "@githost/lib/machine-setup";
import { type AgentFolders, agentFoldersOf } from "@githost/lib/agent-folders";
import { hasWork, type MachineUnpushed } from "@githost/lib/machine-unpushed";
import type { Maker } from "../audit/audit-acts.ts";
import * as WaitingStartQueue from "../waiting-start/waiting-start-queue.ts";
import * as Codespace from "./codespace.ts";

const migrations: readonly Migration[] = [
  { aspect: "codespace", version: 1, name: "initial", sql: migration0001 },
  { aspect: "codespace", version: 2, name: "told", sql: migration0002 },
  { aspect: "codespace", version: 3, name: "ask", sql: migration0003 },
  { aspect: "codespace", version: 4, name: "setup", sql: migration0004 },
  {
    aspect: "codespace",
    version: 5,
    name: "credential",
    sql: migration0005,
  },
  { aspect: "codespace", version: 6, name: "keep", sql: migration0006 },
  { aspect: "codespace", version: 7, name: "image", sql: migration0007 },
  {
    aspect: "codespace",
    version: 8,
    name: "image-asked",
    sql: migration0008,
  },
  { aspect: "codespace", version: 9, name: "unpushed", sql: migration0009 },
  { aspect: "codespace", version: 10, name: "made-with", sql: migration0010 },
  { aspect: "codespace", version: 11, name: "locked", sql: migration0011 },
  { aspect: "codespace", version: 12, name: "let-go", sql: migration0012 },
  { aspect: "codespace", version: 13, name: "crashes", sql: migration0013 },
  {
    aspect: "codespace",
    version: 14,
    name: "connection-line-kept",
    sql: migration0014,
  },
  {
    aspect: "codespace",
    version: 15,
    name: "signed-out",
    sql: migration0015,
  },
  { aspect: "codespace", version: 16, name: "save", sql: migration0016 },
  { aspect: "codespace", version: 17, name: "folders", sql: migration0017 },
  { aspect: "codespace", version: 18, name: "unused", sql: migration0018 },
  { aspect: "codespace", version: 19, name: "look", sql: migration0019 },
  { aspect: "codespace", version: 20, name: "kept-stop", sql: migration0020 },
  { aspect: "codespace", version: 21, name: "unsaved", sql: migration0021 },
  { aspect: "codespace", version: 22, name: "last", sql: migration0022 },
];

// Its agents are those whose live session is placed there: Account has this object's one row, so each count goes
// by RunnerPlacement's index. Those running are its runner's last word, and any placed since (as Runner's own room is
// counted); null until it has said.
const COLUMNS =
  "id, number, name, displayName, repoId, repoOwnerId, ref, devcontainerPath, setupCommit, image, imageAsked, size, " +
  "idleMinutes, retentionMinutes, createdAt, lastUsedAt, expiresAt, state, stateAt, stateWhy, " +
  "stoppedBy, signedIn, everSignedIn, standingBy, choice, gitRef, gitAhead, gitBehind, gitUncommitted, gitAt, seq, accessEndedAt, lockedAt, lockedWith, lockedBy, lockedStood, lockedUp, orgSecrets, setup, unpushed, held, crashes, unsaved, savedAs, " +
  "(SELECT count(*) FROM Account a CROSS JOIN RunnerPlacement p WHERE p.accountId = a.accountId " +
  "AND p.runnerId = Codespace.id) AS agents, " +
  "(SELECT r.taken + (SELECT count(*) FROM RunnerPlacement p WHERE p.accountId = r.accountId AND p.runnerId = r.id " +
  "AND p.since > r.saidAt) FROM Account a CROSS JOIN Runner r WHERE r.accountId = a.accountId " +
  "AND r.id = Codespace.id) AS working, " +
  "(SELECT k.id FROM CodespaceKeep k WHERE k.codespaceId = Codespace.id) AS keepId, " +
  "(SELECT k.failed FROM CodespaceKeep k WHERE k.codespaceId = Codespace.id) AS keepFailed, " +
  "(SELECT k.clones FROM CodespaceKeep k WHERE k.codespaceId = Codespace.id) AS keepClones, " +
  "(SELECT l.askedUntil FROM CodespaceLast l WHERE l.codespaceId = Codespace.id) AS lastAskedUntil, " +
  "(SELECT l.closingUntil FROM CodespaceLast l WHERE l.codespaceId = Codespace.id) AS lastClosingUntil";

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

/** Every display name the person's codespaces have: at most as many as an account keeps (its cap). */
function displayNamesTaken(sql: SqlStorage): ReadonlySet<string> {
  return new Set(
    sql
      .exec<{ readonly displayName: string }>(
        "SELECT displayName FROM Codespace",
      )
      .toArray()
      .map((r) => r.displayName),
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
  } & Maker,
  now: number,
): void {
  sql.exec(
    "INSERT INTO Codespace (id, number, name, displayName, repoId, repoOwnerId, ref, devcontainerPath, " +
      "setupCommit, image, imageAsked, size, idleMinutes, retentionMinutes, createdAt, lastUsedAt, state, stateAt, upAt, standingBy, madeKey, madeWith, madeWithId) " +
      "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Queued', ?, ?, ?, ?, ?, ?)",
    c.id,
    c.number,
    c.name,
    c.displayName,
    c.on?.repoId ?? null,
    c.on?.ownerId ?? null,
    c.on?.ref ?? null,
    c.on?.devcontainerPath ?? null,
    c.on?.setupCommit ?? null,
    c.on?.image ?? null,
    c.on === null || c.on.imageAsked === null
      ? null
      : JSON.stringify(c.on.imageAsked),
    c.size,
    c.idleMinutes,
    c.retentionMinutes,
    now,
    now,
    now,
    now,
    c.standingBy ? 1 : 0,
    c.key,
    c.madeWith,
    c.madeWithId,
  );
}

/**
 * When it's deleted, from its row as it is now: the minutes it's kept after it went down, never under
 * KEPT_LEAST_MS when its person didn't choose that moment, and never past KEPT_MS from when it was last up,
 * which is as long as its saved disk lasts. Null unless it's down.
 */
function setExpiry(sql: SqlStorage, id: string): void {
  // Once its person's access ended, which they didn't choose, it's kept ENDED_KEPT_MS from then whatever they
  // keep it for, when its work is kept (CodespaceKeep's keptAt), and sooner if its saved disk goes sooner. Not
  // kept, its disk is held KEPT_MS from then, the longest any saved disk lasts, while its work is asked for
  // again, and then it goes, kept or not; its person and its repository's owners are told as it couldn't be,
  // two days before, and as it goes (codespace-keep-ops.ts).
  sql.exec(
    "UPDATE Codespace SET expiresAt = CASE " +
      "WHEN accessEndedAt IS NOT NULL THEN CASE WHEN (SELECT keptAt FROM CodespaceKeep WHERE codespaceId = Codespace.id) IS NULL " +
      "THEN accessEndedAt + ?2 ELSE min(accessEndedAt + ?3, upAt + ?2) END ELSE " +
      ASLEEP_EXPIRY +
      " END WHERE id = ?4",
    Codespace.KEPT_LEAST_MS,
    Codespace.KEPT_MS,
    Codespace.ENDED_KEPT_MS,
    id,
  );
}

/**
 * When one asleep goes, as its person keeps it ([?1, ?2]: KEPT_LEAST_MS, KEPT_MS), and no sooner than KEPT_LEAST_MS
 * after it was locked, or after its person's access came back; null while it's up.
 */
const ASLEEP_EXPIRY =
  "CASE WHEN state IN ('Shutdown', 'Failed') THEN min(max(coalesce(lockedAt + ?1, 0), coalesce(backAt + ?1, 0), stateAt + " +
  "max(retentionMinutes * 60000, CASE WHEN state = 'Failed' OR stoppedBy IS NOT NULL OR limited = 1 " +
  "OR stateAt - wantedAt < idleMinutes * 60000 THEN ?1 ELSE 0 END)), upAt + ?2) END";

/** What its person changed. One asleep goes when the new time says, counted from when it fell asleep. */
function setSettings(
  sql: SqlStorage,
  id: string,
  settings: Codespace.Settings,
): void {
  sql.exec(
    "UPDATE Codespace SET seq = seq + 1, displayName = ?, size = ?, idleMinutes = ?, retentionMinutes = ? WHERE id = ?",
    settings.displayName,
    settings.size,
    settings.idleMinutes,
    settings.retentionMinutes,
    id,
  );
  setExpiry(sql, id);
}

/**
 * Its machine's state as told at `at`; an older word than the one kept changes nothing but when it was last
 * up. Asleep or failed, the time it's kept runs from here; anything else ends that. Only coming up is a use
 * of it.
 */
function setState(
  sql: SqlStorage,
  id: string,
  told: {
    readonly state: MachineState;
    readonly at: number;
    readonly why: string | null;
    readonly stoppedBy: number | null;
    /** It went down at its account's limit for the month. */
    readonly limited: boolean;
  },
): boolean {
  const up = told.state === "Available";
  const down = told.state === "Shutdown" || told.state === "Failed";
  const look = told.at + (down ? Codespace.LOOK_DOWN_MS : Codespace.LOOK_MS);
  const kept =
    sql.exec(
      "UPDATE Codespace SET seq = seq + 1, state = ?, stateAt = ?, " +
        // Told again, it's down for the reason it was.
        "stateWhy = CASE WHEN ? THEN coalesce(?, stateWhy) END, " +
        "stoppedBy = CASE WHEN ? THEN coalesce(?, stoppedBy) END, " +
        "limited = CASE WHEN state = ? THEN max(limited, ?) ELSE ? END, " +
        // It was up until it said otherwise.
        "upAt = CASE WHEN ? OR state = 'Available' THEN max(upAt, ?) ELSE upAt END, " +
        "lastUsedAt = CASE WHEN ? AND state <> 'Available' THEN max(lastUsedAt, ?) ELSE lastUsedAt END, " +
        // Coming up brings forward when its person's access is asked about.
        "lookAt = CASE WHEN repoId IS NOT NULL THEN min(coalesce(lookAt, ?), ?) END " +
        "WHERE id = ? AND stateAt <= ?",
      told.state,
      told.at,
      told.state === "Failed" ? 1 : 0,
      told.why,
      down || told.state === "ShuttingDown" ? 1 : 0,
      told.stoppedBy,
      told.state,
      told.limited ? 1 : 0,
      told.limited ? 1 : 0,
      up ? 1 : 0,
      told.at,
      up ? 1 : 0,
      told.at,
      look,
      look,
      id,
      told.at,
    ).rowsWritten > 0;
  if (!kept && up)
    sql.exec(
      "UPDATE Codespace SET upAt = ? WHERE id = ? AND upAt < ?",
      told.at,
      id,
      told.at,
    );
  if (kept || up) setExpiry(sql, id);
  return kept;
}

/** Whether its person asked for it up so lately that what's heard of its going down is from before. */
function isWanted(sql: SqlStorage, id: string, now: number): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM Codespace WHERE id = ? AND ? - wantedAt < idleMinutes * 60000",
        id,
        now,
      )
      .toArray().length > 0
  );
}

/** Whether Claude Code says it's signed in there, as its machine last reported; null: it can't say. */
function setSignedIn(
  sql: SqlStorage,
  id: string,
  signedIn: boolean | null,
): void {
  const value = signedIn === null ? null : signedIn ? 1 : 0;
  const changed = sql
    .exec(
      "UPDATE Codespace SET signedIn = ?, everSignedIn = max(everSignedIn, coalesce(?, 0)) " +
        "WHERE id = ? AND signedIn IS NOT ? RETURNING id",
      value,
      value,
      id,
      value,
    )
    .toArray();
  // An agent's first start waits for the sign-in, wherever nobody chose its place (githost#870).
  if (signedIn === true && changed.length > 0) WaitingStartQueue.look(sql);
}

/** How its setup stands, as its machine said. */
function setSetup(sql: SqlStorage, id: string, setup: MachineSetup): void {
  sql.exec(
    "UPDATE Codespace SET setup = ?1 WHERE id = ?2 AND setup IS NOT ?1",
    JSON.stringify(setup),
    id,
  );
}

/** The same as they pressed it, before its queue has it: the number is its queue's to give. */
function pressStandingBy(sql: SqlStorage, id: string, on: boolean): void {
  const standing = on ? 1 : 0;
  const changed = sql
    .exec(
      "UPDATE Codespace SET standingBy = ? WHERE id = ? AND standingBy <> ? RETURNING id",
      standing,
      id,
      standing,
    )
    .toArray();
  if (on && changed.length > 0) WaitingStartQueue.look(sql);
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
  // Agents may work there now, where they couldn't: one that has nowhere to run may start (githost#870).
  if (
    told.standingBy &&
    sql
      .exec(
        "SELECT 1 FROM Codespace WHERE id = ? AND choice < ? AND standingBy = 0",
        id,
        told.choice,
      )
      .toArray().length > 0
  )
    WaitingStartQueue.look(sql);
  sql.exec(
    "UPDATE Codespace SET standingBy = ?, choice = ? WHERE id = ? AND choice < ?",
    told.standingBy ? 1 : 0,
    told.choice,
    id,
    told.choice,
  );
}

/**
 * What a repository's owner may hear of its own clones there. Null unless they have work or all of them were looked
 * at, since an owner reads none as clean.
 */
function gitOf(u: MachineUnpushed): Codespace.Git | null {
  const own = u.clones.filter((c) => c.own);
  const first = own[0];
  const whole =
    u.more === 0 && u.unread === 0 && !u.cut && !own.some((c) => c.unsure);
  if (first === undefined || !(whole || own.some(hasWork))) return null;
  return {
    ref: first.branch,
    ahead: own.reduce((n, c) => n + c.commits, 0),
    behind: first.behind,
    uncommitted: own.some((c) => c.files + c.stashes > 0),
    at: u.at,
  };
}

/**
 * The work there that no remote has, as its machine last said; null: nobody knows now. A look that found the same
 * of its own repository as the last is no change to tell that repository's owner of.
 */
function setHeld(
  sql: SqlStorage,
  id: string,
  held: Inbound.CodespaceHeldBy,
  at: number,
): void {
  sql.exec(
    "UPDATE Codespace SET held = ?, heldAt = ?, seq = seq + 1 WHERE id = ? AND heldAt <= ?",
    held.count === 0 ? null : JSON.stringify(held),
    at,
    id,
    at,
  );
}

/** Whether its disk can be saved, as the engine last said; an older word changes nothing (1 W). */
function setUnsaved(
  sql: SqlStorage,
  id: string,
  unsaved: MachineUnsaved | null,
  at: number,
): void {
  sql.exec(
    "UPDATE Codespace SET unsaved = ?1, unsavedAt = ?2 WHERE id = ?3 AND unsavedAt <= ?2",
    unsaved === null ? null : JSON.stringify(unsaved),
    at,
    id,
  );
}

/** What its machine last found unpushed there; null as it comes up, when only the branch it was on is kept. */
function setUnpushed(
  sql: SqlStorage,
  id: string,
  unpushed: MachineUnpushed | null,
): void {
  const git = unpushed === null ? null : gitOf(unpushed);
  sql.exec(
    "UPDATE Codespace SET seq = seq + (gitAhead IS NOT ?1 OR gitUncommitted IS NOT ?2), gitAhead = ?1, " +
      "gitUncommitted = ?2, gitRef = CASE WHEN ?6 IS NULL THEN gitRef ELSE ?3 END, gitBehind = ?4, gitAt = ?5, unpushed = ?6 WHERE id = ?7 AND unpushed IS NOT ?6",
    git?.ahead ?? null,
    git === null ? null : git.uncommitted ? 1 : 0,
    git?.ref ?? null,
    git?.behind ?? null,
    git?.at ?? null,
    unpushed === null ? null : JSON.stringify(unpushed),
    id,
  );
}

/** The folders agents have in it, as last said: read for one alone, never a list (1 R). */
function selectFolders(sql: SqlStorage, id: string): AgentFolders | undefined {
  const kept = sql
    .exec<{ readonly folders: string | null }>(
      "SELECT folders FROM Codespace WHERE id = ?",
      id,
    )
    .toArray()[0]?.folders;
  return kept == null ? undefined : agentFoldersOf(JSON.parse(kept));
}

function setFolders(sql: SqlStorage, id: string, folders: AgentFolders): void {
  sql.exec(
    "UPDATE Codespace SET folders = ?1 WHERE id = ?2 AND folders IS NOT ?1",
    JSON.stringify(folders),
    id,
  );
}

/** Most crashes kept until its person puts them away: the newest. */
const MAX_CRASHES = 5;

/** It stopped with nobody asking. One told twice is kept once. */
function addCrash(sql: SqlStorage, id: string, crash: MachineCrash): void {
  const kept = selectById(sql, id)?.crashes ?? [];
  if (kept.some((c) => c.at === crash.at)) return;
  setCrashes(
    sql,
    id,
    [...kept, crash].sort((a, b) => a.at - b.at).slice(-MAX_CRASHES),
  );
}

/** Its person has been told of those up to `at`: a later one they haven't seen stays. */
function putCrashesAway(sql: SqlStorage, id: string, at: number): void {
  const kept = selectById(sql, id)?.crashes ?? [];
  setCrashes(
    sql,
    id,
    kept.filter((c) => c.at > at),
  );
}

function setCrashes(
  sql: SqlStorage,
  id: string,
  crashes: readonly MachineCrash[],
): void {
  sql.exec(
    "UPDATE Codespace SET crashes = ?1 WHERE id = ?2 AND crashes <> ?1",
    JSON.stringify(crashes),
    id,
  );
}

/**
 * Whether its person may use codespaces on its repository, as the repository's owner said at `now`, and
 * whose the repository is. When access ended stays as it was first heard. The secrets it was given are the
 * organization's that gave them, so another that comes to own the repository isn't told their names.
 */
function setAccess(
  sql: SqlStorage,
  id: string,
  said: { readonly may: boolean; readonly ownerId: number },
  now: number,
): void {
  sql.exec(
    "UPDATE Codespace SET seq = seq + 1, repoOwnerId = ?1, " +
      "orgSecrets = CASE WHEN repoOwnerId = ?1 THEN orgSecrets ELSE '[]' END, " +
      "backAt = CASE WHEN ?2 AND accessEndedAt IS NOT NULL THEN ?3 ELSE backAt END, " +
      "accessEndedAt = CASE WHEN ?2 THEN NULL ELSE coalesce(accessEndedAt, ?3) END " +
      "WHERE id = ?4 AND repoId IS NOT NULL AND (repoOwnerId <> ?1 OR (accessEndedAt IS NULL) <> ?2)",
    said.ownerId,
    said.may ? 1 : 0,
    now,
    id,
  );
  setExpiry(sql, id);
  setLook(sql, id, now);
}

/** It was just asked whether its person may still use it: again LOOK_MS on while it's up, LOOK_DOWN_MS while it isn't. */
function setLook(sql: SqlStorage, id: string, now: number): void {
  sql.exec(
    "UPDATE Codespace SET lookAt = CASE WHEN state IN ('Shutdown', 'Failed') THEN ?1 ELSE ?2 END " +
      "WHERE id = ?3 AND repoId IS NOT NULL",
    now + Codespace.LOOK_DOWN_MS,
    now + Codespace.LOOK_MS,
    id,
  );
}

/** When the next is to be asked about, ms; null: none is. */
function nextLook(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly at: number | null }>(
      "SELECT min(lookAt) AS at FROM Codespace WHERE lookAt IS NOT NULL",
    )
    .one().at;
}

/** The one that has waited longest to be asked about, if one is due; it's asked again at `again` if this can't be. */
function takeLook(
  sql: SqlStorage,
  now: number,
  again: number,
): Codespace.Val | undefined {
  const c = one(
    sql
      .exec<Codespace.Row>(
        "SELECT " +
          COLUMNS +
          " FROM Codespace WHERE lookAt IS NOT NULL AND lookAt <= ? ORDER BY lookAt LIMIT 1",
        now,
      )
      .toArray(),
  );
  if (c !== undefined)
    sql.exec("UPDATE Codespace SET lookAt = ? WHERE id = ?", again, c.id);
  return c;
}

/**
 * Whether a codespace is up, or on its way, at the time bound as ?1: one its person has just asked for is, whatever
 * its last machine's end says (isWanted), and one they stopped isn't.
 */
const WAS_UP =
  "coalesce((SELECT a.up FROM CodespaceAsk a WHERE a.id = Codespace.id), state NOT IN ('Shutdown', 'Failed', 'ShuttingDown') " +
  "OR (state = 'Shutdown' AND coalesce(?1 - wantedAt < idleMinutes * 60000, 0)))";

/**
 * Every codespace the tokens `tokenIds` made is locked since `now`, but one that already is; answers their ids. The
 * credentials of their terminals end with it. As many as the person has at most (their cap), by index.
 */
function lock(
  sql: SqlStorage,
  accountId: number,
  tokenIds: readonly string[],
  now: number,
  /** Codespaces by their own ids, which came from something that leaked by way of a browser. */
  own: readonly string[] = [],
): readonly string[] {
  const ids = sql
    .exec<{ readonly id: string }>(
      "UPDATE Codespace SET lockedAt = ?1, lockedBy = 'token', lockedStood = standingBy, lockedUp = " +
        WAS_UP +
        ", lockedWith = coalesce((SELECT name FROM Token " +
        "WHERE accountId = ?2 AND tokenId = Codespace.madeWithId), " +
        "(SELECT clientName FROM ConnectorGrant WHERE id = Codespace.madeWithId), '') " +
        "WHERE (madeWithId IN (SELECT value FROM json_each(?3)) OR id IN (SELECT value FROM json_each(?4))) " +
        "AND lockedAt IS NULL RETURNING id",
      now,
      accountId,
      JSON.stringify(tokenIds),
      JSON.stringify(own),
    )
    .toArray()
    .map((r) => r.id);
  for (const id of ids) {
    sql.exec("DELETE FROM CodespaceToken WHERE codespaceId = ?", id);
    sql.exec("DELETE FROM CodespaceSave WHERE codespaceId = ?", id);
  }
  return ids;
}

/**
 * Its person signed out everywhere at `now`: every codespace of theirs is locked since then, but one that already
 * is, which keeps its own reason; answers their ids. As many as they have at most (their cap).
 */
function lockAll(sql: SqlStorage, now: number): readonly string[] {
  sql.exec(
    "INSERT INTO CodespaceSignedOut (k, at) VALUES (1, ?) ON CONFLICT (k) DO UPDATE SET at = excluded.at",
    now,
  );
  const ids = sql
    .exec<{ readonly id: string }>(
      "UPDATE Codespace SET lockedAt = ?1, lockedBy = 'signed-out', lockedStood = standingBy, lockedWith = '', lockedUp = " +
        WAS_UP +
        " " +
        "WHERE lockedAt IS NULL RETURNING id",
      now,
    )
    .toArray()
    .map((r) => r.id);
  sql.exec("DELETE FROM CodespaceToken");
  sql.exec("DELETE FROM CodespaceSave");
  return ids;
}

/** When they last signed out everywhere, ms; undefined: never, that githost has kept. */
function selectSignedOut(sql: SqlStorage): number | undefined {
  return sql
    .exec<{ readonly at: number }>("SELECT at FROM CodespaceSignedOut")
    .toArray()[0]?.at;
}

/** Its person starts it: it isn't locked any more. */
function release(sql: SqlStorage, id: string): void {
  sql.exec(
    "UPDATE Codespace SET lockedAt = NULL, lockedWith = NULL, lockedBy = NULL, lockedStood = NULL, lockedUp = NULL WHERE id = ?",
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

/** What's told of each from here on is under a number above `past`, and each is told again. */
function numberPast(sql: SqlStorage, past: number): void {
  sql.exec("UPDATE Codespace SET seq = max(seq + 1, CAST(? AS INTEGER))", past);
}

/** In order of id, past `after`. */
function selectUntold(
  sql: SqlStorage,
  limit: number,
  after = "",
): readonly Untold[] {
  return sql
    .exec<Untold>(
      "SELECT id, toldId, due FROM CodespaceTold WHERE due > 0 AND id > ? ORDER BY id LIMIT ?",
      after,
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

/**
 * Add an act to what its queue is still to be asked: the newest press of each kind is the one it hears. A
 * start that lets what was held go on and one that only opens it, neither heard yet, let it go.
 */
function ask(
  sql: SqlStorage,
  id: string,
  of: Partial<Pick<Codespace.Ask, "up" | "standing" | "letGo" | "kept">>,
  now: number,
): void {
  const flag = (value: boolean | null | undefined): number | null =>
    value === undefined || value === null ? null : value ? 1 : 0;
  sql.exec(
    "INSERT INTO CodespaceAsk (id, up, standing, letGo, kept, asks) VALUES (?, ?, ?, ?, ?, 1) ON CONFLICT DO UPDATE SET " +
      "letGo = CASE WHEN excluded.up = 0 THEN 0 ELSE max(letGo, excluded.letGo) END, " +
      "kept = CASE WHEN excluded.up IS NULL THEN kept ELSE excluded.kept END, " +
      "up = coalesce(excluded.up, up), standing = coalesce(excluded.standing, standing), asks = asks + 1",
    id,
    flag(of.up),
    flag(of.standing),
    of.letGo === true ? 1 : 0,
    of.kept === true ? 1 : 0,
  );
  if (of.up !== undefined && of.up !== null)
    sql.exec(
      "UPDATE Codespace SET wantedAt = ? WHERE id = ?",
      of.up ? now : null,
      id,
    );
}

/** Those down, or going down, since someone pressed Stop, with nobody asking for them up since. */
function selectStopped(sql: SqlStorage): ReadonlySet<string> {
  return new Set(
    sql
      .exec<{ id: string }>(
        "SELECT id FROM Codespace WHERE wantedAt IS NULL AND state IN ('ShuttingDown', 'Shutdown')",
      )
      .toArray()
      .map((row) => row.id),
  );
}

/** The name its person gave it; undefined for none here. */
const selectNamed = (sql: SqlStorage, id: string): string | undefined =>
  sql
    .exec<{ name: string }>(
      "SELECT displayName AS name FROM Codespace WHERE id = ?",
      id,
    )
    .toArray()[0]?.name;

function selectAsk(sql: SqlStorage, id: string): Codespace.Ask | undefined {
  const row = sql
    .exec<{
      up: number | null;
      standing: number | null;
      letGo: number;
      kept: number;
      asks: number;
    }>(
      "SELECT up, standing, letGo, kept, asks FROM CodespaceAsk WHERE id = ?",
      id,
    )
    .toArray()[0];
  return row === undefined
    ? undefined
    : {
        up: row.up === null ? null : row.up === 1,
        standing: row.standing === null ? null : row.standing === 1,
        letGo: row.letGo === 1,
        kept: row.kept === 1,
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

/** When the next is deleted for age, or its person told it's soon, ms; null: none is asleep. One whose files are still to be saved waits (codespace-last-ops.ts). */
function nextExpiry(sql: SqlStorage): number | null {
  return sql
    .exec<{ readonly at: number | null }>(
      "SELECT min(at) AS at FROM (SELECT min(max(c.expiresAt, coalesce(l.dueAt + ?, 0))) + ? AS at FROM Codespace c " +
        "LEFT JOIN CodespaceLast l ON l.codespaceId = c.id AND l.doneAt IS NULL WHERE c.expiresAt IS NOT NULL " +
        "UNION ALL SELECT min(warnAt) FROM Codespace WHERE warnAt IS NOT NULL)",
      Codespace.LAST_MOST_MS,
      Codespace.EXPIRE_GRACE_MS,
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

/** Whether its person's access came back only once its saved disk was past keeping. */
function cameBackLate(sql: SqlStorage, id: string): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM Codespace WHERE id = ? AND accessEndedAt IS NULL AND backAt >= upAt + ?",
        id,
        Codespace.KEPT_MS,
      )
      .toArray().length > 0
  );
}

/** One that's due to be deleted is left until `at`; its person hears nothing more of it. */
function postpone(sql: SqlStorage, c: Codespace.Val, at: number): void {
  sql.exec("UPDATE Codespace SET expiresAt = ? WHERE id = ?", at, c.id);
  // The new time would have them told again that it goes in two days.
  sql.exec("UPDATE Codespace SET warnAt = NULL WHERE id = ?", c.id);
}

/**
 * Those asleep past the time they're kept, and the grace after it, the longest past first; but not one whose files are
 * still to be saved, for LAST_MOST_MS at most.
 */
function listExpired(
  sql: SqlStorage,
  now: number,
  limit: number,
): readonly Codespace.Val[] {
  return sql
    .exec<Codespace.Row>(
      "SELECT " +
        COLUMNS +
        " FROM Codespace WHERE expiresAt IS NOT NULL AND expiresAt <= ? AND lastAt IS NULL AND NOT EXISTS (SELECT 1 " +
        "FROM CodespaceLast l WHERE l.codespaceId = Codespace.id AND l.doneAt IS NULL AND l.dueAt > ?) ORDER BY expiresAt LIMIT ?",
      now - Codespace.EXPIRE_GRACE_MS,
      now - Codespace.EXPIRE_GRACE_MS - Codespace.LAST_MOST_MS,
      limit,
    )
    .toArray()
    .map(Codespace.fromRow);
}

/** Keep a credential's hash. Its codespace keeps the newest few: a githostd that asks and forgets adds none. */
function insertToken(
  sql: SqlStorage,
  token: {
    readonly hash: string;
    readonly codespaceId: string;
    readonly expiresAt: number;
  },
): void {
  sql.exec(
    "DELETE FROM CodespaceToken WHERE hash IN (SELECT hash FROM CodespaceToken WHERE codespaceId = ? " +
      "ORDER BY expiresAt DESC LIMIT -1 OFFSET ?)",
    token.codespaceId,
    Codespace.TOKENS_KEPT - 1,
  );
  sql.exec(
    "INSERT INTO CodespaceToken (hash, codespaceId, expiresAt) VALUES (?, ?, ?)",
    token.hash,
    token.codespaceId,
    token.expiresAt,
  );
}

/** A keep, as CodespaceKeep has it. */
type Keep = {
  readonly id: string;
  readonly codespaceId: string;
  readonly ref: string;
  readonly tokenEndsAt: number | null;
  readonly keptAt: number | null;
  readonly failed: string | null;
  readonly failedAt: number | null;
  readonly ownersTold: number | null;
};

const KEEP_COLUMNS =
  "id, codespaceId, ref, tokenEndsAt, keptAt, failed, failedAt, ownersTold";

/** Codespace `codespaceId`'s keep, if it has one. */
function selectKeepOf(sql: SqlStorage, codespaceId: string): Keep | undefined {
  return sql
    .exec<Keep>(
      "SELECT " + KEEP_COLUMNS + " FROM CodespaceKeep WHERE codespaceId = ?",
      codespaceId,
    )
    .toArray()[0];
}

/** One to keep codespace `codespaceId`'s work at `ref`, unless it has one; whether this made it. */
function openKeep(
  sql: SqlStorage,
  keep: {
    readonly id: string;
    readonly codespaceId: string;
    readonly ref: string;
  },
): boolean {
  return (
    sql
      .exec(
        "INSERT INTO CodespaceKeep (id, codespaceId, ref) VALUES (?, ?, ?) " +
          "ON CONFLICT (codespaceId) DO NOTHING RETURNING id",
        keep.id,
        keep.codespaceId,
        keep.ref,
      )
      .toArray().length > 0
  );
}

function selectKeep(sql: SqlStorage, id: string): Keep | undefined {
  return sql
    .exec<Keep>(
      "SELECT " + KEEP_COLUMNS + " FROM CodespaceKeep WHERE id = ?",
      id,
    )
    .toArray()[0];
}

/** Its person's access came back: nothing is to be kept, and where it was is still said (savedAs). */
function dropKeep(sql: SqlStorage, codespaceId: string): void {
  sql.exec("DELETE FROM CodespaceKeep WHERE codespaceId = ?", codespaceId);
}

/** Its credential now: one given replaces the last. */
function setKeepToken(
  sql: SqlStorage,
  id: string,
  hash: string,
  endsAt: number,
): void {
  sql.exec(
    "UPDATE CodespaceKeep SET hash = ?, tokenEndsAt = ? WHERE id = ? AND keptAt IS NULL",
    hash,
    endsAt,
    id,
  );
}

/** Its githostd answered: no credential of it is good after; `keptAt` when every clone was kept or had nothing. */
function answerKeep(
  sql: SqlStorage,
  id: string,
  clones: string,
  keptAt?: number,
): void {
  sql.exec(
    "UPDATE CodespaceKeep SET hash = NULL, tokenEndsAt = NULL, clones = ?, keptAt = ? WHERE id = ? AND keptAt IS NULL",
    clones,
    keptAt ?? null,
    id,
  );
}

/**
 * It couldn't be kept, `why`; when it first couldn't stays, and so does when its owners were first told,
 * which is now if `owners` (a clone of their own repository couldn't be kept) and they weren't yet.
 */
function failKeep(
  sql: SqlStorage,
  id: string,
  why: string,
  owners: boolean,
  now: number,
): void {
  sql.exec(
    "UPDATE CodespaceKeep SET failed = ?, failedAt = coalesce(failedAt, ?), " +
      "ownersTold = coalesce(ownersTold, ?) WHERE id = ? AND keptAt IS NULL",
    why,
    now,
    owners ? now : null,
    id,
  );
}

/** Where its work was kept, as its person and its page are told. */
function setSavedAs(sql: SqlStorage, id: string, ref: string | null): void {
  sql.exec("UPDATE Codespace SET savedAs = ? WHERE id = ?", ref, id);
}

/** The keep a credential is for, while it's good, and its codespace; undefined when none has this hash. */
function selectKeepToken(
  sql: SqlStorage,
  hash: string,
): { readonly keep: Keep; readonly codespace: Codespace.Val } | undefined {
  const keep = sql
    .exec<Keep>(
      "SELECT " +
        KEEP_COLUMNS +
        " FROM CodespaceKeep WHERE hash = ? AND keptAt IS NULL",
      hash,
    )
    .toArray()[0];
  const codespace =
    keep === undefined ? undefined : selectById(sql, keep.codespaceId);
  return keep === undefined || codespace === undefined
    ? undefined
    : { keep, codespace };
}

/** When a credential ends and the codespace it's for, live or not; undefined when none has this hash. */
function selectToken(
  sql: SqlStorage,
  hash: string,
):
  | { readonly expiresAt: number; readonly codespace: Codespace.Val }
  | undefined {
  const row = sql
    .exec<{ readonly codespaceId: string; readonly expiresAt: number }>(
      "SELECT codespaceId, expiresAt FROM CodespaceToken WHERE hash = ?",
      hash,
    )
    .toArray()[0];
  const codespace =
    row === undefined ? undefined : selectById(sql, row.codespaceId);
  return row === undefined || codespace === undefined
    ? undefined
    : { expiresAt: row.expiresAt, codespace };
}

/** End one by its hash; whether there was one. */
function removeToken(sql: SqlStorage, hash: string): boolean {
  return (
    sql
      .exec("DELETE FROM CodespaceToken WHERE hash = ? RETURNING hash", hash)
      .toArray().length > 0
  );
}

/** What saves a retired agent's work, as CodespaceSave has it. */
type Save = {
  readonly hash: string;
  readonly codespaceId: string;
  readonly agent: string;
  readonly ref: string;
  readonly expiresAt: number;
};

/** The agent's newest, in place of any before. */
function putSave(sql: SqlStorage, save: Save): void {
  sql.exec(
    "INSERT OR REPLACE INTO CodespaceSave (hash, codespaceId, agent, ref, expiresAt) VALUES (?, ?, ?, ?, ?)",
    save.hash,
    save.codespaceId,
    save.agent,
    save.ref,
    save.expiresAt,
  );
}

/** The one whose credential's hash is `hash`, and its codespace. */
function selectSave(
  sql: SqlStorage,
  hash: string,
): { readonly save: Save; readonly codespace: Codespace.Val } | undefined {
  const save = sql
    .exec<Save>(
      "SELECT hash, codespaceId, agent, ref, expiresAt FROM CodespaceSave WHERE hash = ?",
      hash,
    )
    .toArray()[0];
  const codespace =
    save === undefined ? undefined : selectById(sql, save.codespaceId);
  return save === undefined || codespace === undefined
    ? undefined
    : { save, codespace };
}

export type { Keep, Save, Untold };
export {
  addCrash,
  putCrashesAway,
  addOrgSecrets,
  answerKeep,
  dropKeep,
  failKeep,
  openKeep,
  selectKeep,
  selectKeepOf,
  selectKeepToken,
  setKeepToken,
  setSavedAs,
  ask,
  cameBackLate,
  count,
  countTo,
  displayNamesTaken,
  heard,
  lock,
  lockAll,
  insert,
  insertToken,
  isWanted,
  pressStandingBy,
  list,
  listExpired,
  migrations,
  nextExpiry,
  nextLook,
  numberPast,
  postpone,
  putSave,
  release,
  remove,
  removeToken,
  removeTold,
  select,
  selectAsk,
  selectNamed,
  selectStopped,
  selectById,
  selectMade,
  selectSave,
  selectSignedOut,
  selectToken,
  selectUntold,
  setAccess,
  setExpiry,
  setHeld,
  setUnsaved,
  setUnpushed,
  selectFolders,
  setFolders,
  setSettings,
  setSetup,
  setSignedIn,
  setStandingBy,
  setState,
  setTold,
  takeLook,
  takeWarned,
};

// The runner aspect's DO SQL (migrations/runner/), at an owner's object: its computers, each with its
// credential's hash, its agents' containers, one each, and where its agents' live sessions run. Every
// statement reads by a key or an index and touches at most MAX_RUNNERS live runners: the lists and
// counts are of computers, since there's a container for every agent that has run in one.
import type {
  DurableObjectStorage,
  SqlStorage,
} from "@cloudflare/workers-types";
import * as AuditSql from "@githost/lib/audit-sql";
import type { Migration } from "@githost/lib/migrate";
import migration0004 from "../../migrations/runner/0004-tables.sql";
import migration0005 from "../../migrations/runner/0005-revoked-by.sql";
import migration0006 from "../../migrations/runner/0006-ends.sql";
import migration0007 from "../../migrations/runner/0007-let-in.sql";
import back0001 from "../../migrations/runner-back/0001-by-agents.sql";
import said0001 from "../../migrations/runner-said/0001-columns.sql";
import said0002 from "../../migrations/runner-said/0002-taken.sql";
import said0003 from "../../migrations/runner-said/0003-cannot-start.sql";
import said0004 from "../../migrations/runner-said/0004-calls-itself.sql";
import said0005 from "../../migrations/runner-said/0005-version.sql";
import keyFound0001 from "../../migrations/runner-key-found/0001-initial.sql";
import keepUpdated0001 from "../../migrations/runner-keep-updated/0001-initial.sql";
import * as AuditActor from "../audit/audit-actor.ts";
import * as AuditStart from "../audit/audit-start.ts";
import * as Runner from "./runner.ts";

/** The runner aspect's migrations, spread into the Domain's list. Append only. */
const runnerMigrations: readonly Migration[] = [
  { aspect: "runner", version: 4, name: "tables", sql: migration0004 },
  { aspect: "runner", version: 5, name: "revoked-by", sql: migration0005 },
  { aspect: "runner", version: 6, name: "ends", sql: migration0006 },
  { aspect: "runner", version: 7, name: "let-in", sql: migration0007 },
  // Where a computer's credential was found leaked: a table, and an aspect, of its own.
  {
    aspect: "runner-key-found",
    version: 1,
    name: "initial",
    sql: keyFound0001,
  },
  // Which computers keep their githost-runner up to date by themselves: a table, and an aspect, of its own.
  {
    aspect: "runner-keep-updated",
    version: 1,
    name: "initial",
    sql: keepUpdated0001,
  },
  // The owner's own runner/back goes, now that the agents a computer stopped are told it's back: an
  // aspect of its own, so it orders against no other change to the runner's tables.
  {
    aspect: "runner-back",
    version: 1,
    name: "by-agents",
    sql: back0001,
  },
  // What a computer says of itself: columns of Runner, an aspect of its own for the same reason.
  { aspect: "runner-said", version: 1, name: "columns", sql: said0001 },
  { aspect: "runner-said", version: 2, name: "taken", sql: said0002 },
  { aspect: "runner-said", version: 3, name: "cannot-start", sql: said0003 },
  { aspect: "runner-said", version: 4, name: "calls-itself", sql: said0004 },
  { aspect: "runner-said", version: 5, name: "version", sql: said0005 },
  // What stood before adding and removing a computer were recorded (join-ops.ts, runner-ops.ts revoke): an aspect
  // of its own, after runner 6 gave each computer how it was added.
  {
    aspect: "runner-audit",
    version: 1,
    name: "already-there",
    run: startAudit,
  },
  // Who may start agents on a computer: each change was kept in a table nothing read, and goes to the log.
  {
    aspect: "runner-audit",
    version: 2,
    name: "who-may-use-one",
    run: moveListChanges,
  },
];

/**
 * The computers added before that was recorded, each live one once, as its adding is: by whom and with
 * what. A container is githost's own, made as its agent first starts, so it's no one's change.
 */
function startAudit(storage: DurableObjectStorage): void {
  const { sql } = storage;
  const [owner] = sql
    .exec<{ accountId: number }>(
      "SELECT accountId FROM Runner WHERE kind = 'local' AND revokedAt IS NULL LIMIT 1",
    )
    .toArray();
  if (owner === undefined) return;
  AuditStart.alreadyThere(storage, owner.accountId, Date.now(), () => {
    sql.exec(
      "INSERT INTO audit_entry (what, who_kind, who_id, on_kind, on_id, before, after) " +
        "SELECT 'computer', NULL, NULL, 'computer', id, NULL, " +
        "json_object('kind', kind, 'createdBy', createdBy, 'madeWith', madeWith) " +
        "FROM Runner WHERE kind = 'local' AND revokedAt IS NULL ORDER BY createdAt",
    );
  });
}

/**
 * Every change to a computer's list so far, into its owner's log as it was made: by whom, when, and through what (a
 * connected app's connection was kept as a token's id is, so it reads as one). Its table goes with it.
 */
function moveListChanges(storage: DurableObjectStorage): void {
  const { sql } = storage;
  const changes = sql
    .exec<{
      readonly accountId: number;
      readonly runnerId: string;
      readonly allowedId: number;
      readonly change: Runner.AllowedChange["change"];
      readonly changedBy: number;
      readonly through: string;
      readonly at: number;
      readonly name: string | null;
    }>(
      "SELECT c.accountId, c.runnerId, c.allowedId, c.change, c.changedBy, c.through, c.at, r.name " +
        "FROM RunnerAllowedChange c LEFT JOIN Runner r ON r.accountId = c.accountId AND r.id = c.runnerId " +
        "ORDER BY c.seq",
    )
    .toArray();
  for (const c of changes) {
    const on = c.name === null ? {} : { name: c.name };
    AuditSql.act(
      storage,
      {
        actor: {
          by: { kind: "user", id: c.changedBy, owner: null, chain: [] },
          through:
            c.through === "session"
              ? { kind: "signed-in", id: null, session: null }
              : { kind: "token", id: c.through, session: null },
          login: null,
        },
        now: c.at,
        homes: [c.accountId],
      },
      () => {
        AuditSql.entry(sql, {
          what: "computer-use",
          who: { kind: "account", id: c.allowedId },
          on: { kind: "computer", id: c.runnerId },
          before: c.change === "added" ? null : on,
          after: c.change === "added" ? on : null,
        });
        AuditActor.queue(sql, Date.now());
      },
    );
  }
  sql.exec("DROP TABLE RunnerAllowedChange");
}

/** The same finding of a runner's credential is recorded again after this long. */
const KEY_FOUND_AGAIN_MS = 24 * 3600_000;

const RUNNER_COLUMNS =
  "accountId, id, name, kind, capacity, hash, agentId, createdBy, createdAt, lastUsedAt, revokedAt, revokedBy, linked, linkedAt, madeWith, endsAt, claudeSignedIn, conditions, cannotStart, version, callsItself";
const PLACEMENT_COLUMNS =
  "accountId, agentId, runnerId, since, startedBy, letIn";

function selectRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND id = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** A runner by its credential's hash, removed or not; undefined when no row has it. */
function selectRunnerByHash(
  sql: SqlStorage,
  hash: string,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "SELECT " + RUNNER_COLUMNS + " FROM Runner WHERE hash = ?",
      hash,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** An agent's container, if it has had one. */
function selectRunnerByAgent(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND agentId = ?",
      accountId,
      agentId,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** The owner's computers not removed, by name. */
function listLiveRunners(sql: SqlStorage, accountId: number): Runner.Val[] {
  return sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt IS NULL ORDER BY name, id LIMIT ?",
      accountId,
      Runner.MAX_RUNNERS,
    )
    .toArray()
    .map(Runner.fromRow);
}

/** The owner's computers removed since `since`, newest first. */
function listRemovedRunners(
  sql: SqlStorage,
  accountId: number,
  since: number,
): Runner.Val[] {
  return sql
    .exec<Runner.Row>(
      "SELECT " +
        RUNNER_COLUMNS +
        " FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt >= ? ORDER BY revokedAt DESC, id LIMIT ?",
      accountId,
      since,
      Runner.MAX_RUNNERS,
    )
    .toArray()
    .map(Runner.fromRow);
}

/** How many computers the owner has not removed. */
function countLiveRunners(sql: SqlStorage, accountId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM Runner WHERE accountId = ? AND kind = 'local' AND revokedAt IS NULL",
      accountId,
    )
    .one().n;
}

function insertRunner(
  sql: SqlStorage,
  params: Runner.Def & Partial<Runner.Val>,
): Runner.Val {
  const row = sql
    .exec<Runner.Row>(
      "INSERT INTO Runner (" +
        RUNNER_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, NULL, NULL, NULL, NULL, ?) RETURNING " +
        RUNNER_COLUMNS,
      params.accountId,
      params.id,
      params.name,
      params.kind,
      params.capacity,
      params.hash,
      params.agentId,
      params.createdBy,
      params.createdAt ?? Date.now(),
      params.lastUsedAt ?? null,
      params.revokedAt ?? null,
      params.revokedBy ?? null,
      params.madeWith ?? null,
      params.endsAt ?? null,
      params.callsItself ?? null,
    )
    .one();
  return Runner.fromRow(row);
}

/**
 * Give a computer that hasn't used its credential another in its place: false once it has, or it's removed.
 */
function replaceUnusedHash(
  sql: SqlStorage,
  ref: Runner.Ref,
  hash: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE Runner SET hash = ? WHERE accountId = ? AND id = ? AND revokedAt IS NULL AND " +
          "lastUsedAt IS NULL RETURNING id",
        hash,
        ref.accountId,
        ref.id,
      )
      .toArray().length === 1
  );
}

/**
 * Remove a live runner, recording who did: its credential stops at once. Undefined when there's no
 * such live runner.
 */
function revokeRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
  now: number,
  by: Runner.RevokedBy,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "UPDATE Runner SET revokedAt = ?, revokedBy = ? WHERE accountId = ? AND id = ? AND revokedAt IS NULL RETURNING " +
        RUNNER_COLUMNS,
      now,
      by,
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** A live computer's name, given by its owner: what it calls itself is kept beside the first one given. */
function renameRunner(sql: SqlStorage, ref: Runner.Ref, name: string): void {
  sql.exec(
    "UPDATE Runner SET callsItself = COALESCE(callsItself, name), name = ? " +
      "WHERE accountId = ? AND id = ? AND kind = 'local' AND revokedAt IS NULL",
    name,
    ref.accountId,
    ref.id,
  );
}

/** A live computer's end, moved to `endsAt` (the caller keeps the earlier). */
function setRunnerEnd(sql: SqlStorage, ref: Runner.Ref, endsAt: number): void {
  sql.exec(
    "UPDATE Runner SET endsAt = ? WHERE accountId = ? AND id = ? AND revokedAt IS NULL",
    endsAt,
    ref.accountId,
    ref.id,
  );
}

/** A page of the live computers `createdBy` added here by `by`, by RunnerAddedBy. */
function listAddedBy(
  sql: SqlStorage,
  accountId: number,
  createdBy: number,
  by: number,
  limit: number,
): string[] {
  return sql
    .exec<{ id: string }>(
      "SELECT id FROM Runner INDEXED BY RunnerAddedBy WHERE accountId = ? AND createdBy = ? AND " +
        "kind = 'local' AND revokedAt IS NULL AND createdAt <= ? LIMIT ?",
      accountId,
      createdBy,
      by,
      limit,
    )
    .toArray()
    .map((row) => row.id);
}

/** A page of the owner's live computers, by RunnerLive. */
function listLiveIds(
  sql: SqlStorage,
  accountId: number,
  limit: number,
): string[] {
  return sql
    .exec<{ id: string }>(
      "SELECT id FROM Runner INDEXED BY RunnerLive WHERE accountId = ? AND kind = 'local' AND revokedAt IS NULL LIMIT ?",
      accountId,
      limit,
    )
    .toArray()
    .map((row) => row.id);
}

/** What was registered here or made for an agent, removed ones too, from `after` on, in the order kept. */
function selectEvery(
  sql: SqlStorage,
  accountId: number,
  after: number,
  limit: number,
): readonly { readonly place: number; readonly id: string }[] {
  return sql
    .exec<{ place: number; id: string }>(
      "SELECT rowid AS place, id FROM Runner WHERE rowid > ? AND accountId = ? ORDER BY rowid LIMIT ?",
      after,
      accountId,
      limit,
    )
    .toArray();
}

/** One whose queue is gone for good, with its organization. */
function deleteRunner(sql: SqlStorage, ref: Runner.Ref): void {
  sql.exec(
    "DELETE FROM Runner WHERE accountId = ? AND id = ?",
    ref.accountId,
    ref.id,
  );
}

/** Its socket opened or closed at `link.at`: kept unless what's kept is as new. Whether it was. */
function linkRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
  link: { readonly online: boolean; readonly at: number },
): boolean {
  const cursor = sql.exec(
    "UPDATE Runner SET linked = ?, linkedAt = ? WHERE accountId = ? AND id = ? " +
      "AND (linkedAt IS NULL OR linkedAt < ? OR (linkedAt = ? AND linked != ?))",
    link.online ? 1 : 0,
    link.at,
    ref.accountId,
    ref.id,
    link.at,
    link.at,
    link.online ? 1 : 0,
  );
  return cursor.rowsWritten > 0;
}

/** What it says of itself, told at `said.at`: kept unless what's kept is as new. */
function saidRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
  said: Pick<
    Runner.Val,
    "claudeSignedIn" | "conditions" | "cannotStart" | "capacity"
  > & {
    readonly taken: number;
    readonly version?: string | undefined;
    readonly at: number;
  },
): void {
  sql.exec(
    "UPDATE Runner SET claudeSignedIn = ?, conditions = ?, cannotStart = ?, capacity = ?, taken = ?, version = ?, saidAt = ? WHERE accountId = ? " +
      "AND id = ? AND kind IN ('local', 'codespace') AND (saidAt IS NULL OR saidAt < ?)",
    said.claudeSignedIn === null ? null : said.claudeSignedIn ? 1 : 0,
    JSON.stringify(said.conditions),
    said.cannotStart,
    said.capacity,
    said.taken,
    said.version ?? null,
    said.at,
    ref.accountId,
    ref.id,
    said.at,
  );
}

/**
 * Record where a live runner's credential was found, and whether that told anything new. One that may
 * still be there to read (`kept`) replaces one that was only seen, never the other way; one like the
 * last, only from another place or a day later, so an agent printing it every turn writes nothing.
 */
function setKeyFound(
  sql: SqlStorage,
  ref: Runner.Ref,
  found: Runner.KeyFound,
): boolean {
  const written = sql
    .exec(
      "INSERT INTO RunnerKeyFound (accountId, runnerId, at, place, kept) VALUES (?, ?, ?, ?, ?) " +
        "ON CONFLICT (accountId, runnerId) DO UPDATE SET at = excluded.at, place = excluded.place, kept = excluded.kept " +
        "WHERE excluded.kept > kept OR (excluded.kept = kept AND (excluded.place <> place OR excluded.at >= at + ?)) " +
        "RETURNING runnerId",
      ref.accountId,
      ref.id,
      found.at,
      found.where,
      found.kept ? 1 : 0,
      KEY_FOUND_AGAIN_MS,
    )
    .toArray();
  return written.length > 0;
}

/** Where a runner's credential was last found; null: never. */
function selectKeyFound(
  sql: SqlStorage,
  ref: Runner.Ref,
): Runner.KeyFound | null {
  const row = sql
    .exec<{
      readonly at: number;
      readonly place: string;
      readonly kept: number;
    }>(
      "SELECT at, place, kept FROM RunnerKeyFound WHERE accountId = ? AND runnerId = ?",
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined
    ? null
    : { at: row.at, where: row.place, kept: row.kept === 1 };
}

/** A removed runner's credential is nothing to end any more. */
function dropKeyFound(sql: SqlStorage, ref: Runner.Ref): void {
  sql
    .exec(
      "DELETE FROM RunnerKeyFound WHERE accountId = ? AND runnerId = ? RETURNING runnerId",
      ref.accountId,
      ref.id,
    )
    .toArray();
}

/** Who had a computer keep itself up to date, and when; null: it doesn't. */
function selectKeepUpdated(
  sql: SqlStorage,
  ref: Runner.Ref,
): Runner.KeepUpdated | null {
  return (
    sql
      .exec<{ readonly by: number; readonly at: number }>(
        "SELECT turnedOnBy AS by, turnedOnAt AS at FROM RunnerKeepUpdated WHERE accountId = ? AND runnerId = ?",
        ref.accountId,
        ref.id,
      )
      .toArray()[0] ?? null
  );
}

/** Have a computer keep itself up to date, by `keep.by`. */
function setKeepUpdated(
  sql: SqlStorage,
  ref: Runner.Ref,
  keep: Runner.KeepUpdated,
): void {
  sql.exec(
    "INSERT INTO RunnerKeepUpdated (accountId, runnerId, turnedOnBy, turnedOnAt) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT (accountId, runnerId) DO UPDATE SET turnedOnBy = excluded.turnedOnBy, turnedOnAt = excluded.turnedOnAt",
    ref.accountId,
    ref.id,
    keep.by,
    keep.at,
  );
}

/** Record the version a computer that keeps itself up to date is offered, and whether that's another than the last. */
function setOffered(
  sql: SqlStorage,
  ref: Runner.Ref,
  version: string,
): boolean {
  return (
    sql.exec(
      "UPDATE RunnerKeepUpdated SET offered = ? WHERE accountId = ? AND runnerId = ? AND offered IS NOT ?",
      version,
      ref.accountId,
      ref.id,
      version,
    ).rowsWritten > 0
  );
}

/** A computer doesn't keep itself up to date any more. */
function dropKeepUpdated(sql: SqlStorage, ref: Runner.Ref): void {
  sql.exec(
    "DELETE FROM RunnerKeepUpdated WHERE accountId = ? AND runnerId = ?",
    ref.accountId,
    ref.id,
  );
}

/** Record a use of the runner at `now`. */
function touchRunner(
  sql: SqlStorage,
  ref: Runner.Ref,
  now: number,
): Runner.Val | undefined {
  const row = sql
    .exec<Runner.Row>(
      "UPDATE Runner SET lastUsedAt = ? WHERE accountId = ? AND id = ? RETURNING " +
        RUNNER_COLUMNS,
      now,
      ref.accountId,
      ref.id,
    )
    .toArray()[0];
  return row === undefined ? undefined : Runner.fromRow(row);
}

/** The owner's computers not removed, each with how many of its agents are on it. */
function selectRunnerLoads(sql: SqlStorage, accountId: number): Runner.Load[] {
  return selectLoadsOf(sql, accountId, "local");
}

/**
 * A person's own codespaces not deleted, as starts see them (program#474): each a computer of theirs,
 * with how many of its agents are on it.
 */
function selectCodespaceLoads(
  sql: SqlStorage,
  accountId: number,
): Runner.Load[] {
  return selectLoadsOf(sql, accountId, "codespace");
}

/**
 * What its queue said counts every start that had reached it. One placed there since is counted with those: agents
 * started together would otherwise all go to the same computer. One that has never said has every agent there
 * counted.
 */
function selectLoadsOf(
  sql: SqlStorage,
  accountId: number,
  kind: "local" | "codespace",
): Runner.Load[] {
  const there = new Map<string, number[]>();
  for (const { runnerId, since } of sql.exec<
    Pick<Runner.Placement, "runnerId" | "since">
  >(
    "SELECT runnerId, since FROM RunnerPlacement WHERE accountId = ?1 AND runnerId IN " +
      "(SELECT id FROM Runner WHERE accountId = ?1 AND kind = ?2 AND revokedAt IS NULL)",
    accountId,
    kind,
  )) {
    const at = there.get(runnerId);
    if (at === undefined) there.set(runnerId, [since]);
    else at.push(since);
  }
  return sql
    .exec<
      Runner.Row & {
        readonly taken: number | null;
        readonly saidAt: number | null;
      }
    >(
      "SELECT " +
        RUNNER_COLUMNS +
        ", taken, saidAt FROM Runner WHERE accountId = ? AND kind = ? AND revokedAt IS NULL LIMIT ?",
      accountId,
      kind,
      Runner.MAX_RUNNERS,
    )
    .toArray()
    .map((row) => {
      const placed = there.get(row.id) ?? [];
      const { taken, saidAt } = row;
      return {
        runner: Runner.fromRow(row),
        shown: row.name,
        live:
          taken === null || saidAt === null
            ? placed.length
            : taken + placed.filter((since) => since > saidAt).length,
        placed: placed.length,
      };
    });
}

/** Say where an agent's live session runs (it has one at most): the session aspect's write. */
function placeSession(
  sql: SqlStorage,
  placement: Runner.Placement,
): Runner.Placement {
  return sql
    .exec<Runner.Placement>(
      "INSERT INTO RunnerPlacement (" +
        PLACEMENT_COLUMNS +
        ") VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (accountId, agentId) DO UPDATE SET " +
        "runnerId = excluded.runnerId, since = excluded.since, startedBy = excluded.startedBy, " +
        "letIn = excluded.letIn RETURNING " +
        PLACEMENT_COLUMNS,
      placement.accountId,
      placement.agentId,
      placement.runnerId,
      placement.since,
      placement.startedBy,
      placement.letIn,
    )
    .one();
}

/** The runner where the agent's live session runs, if it has one. */
function selectPlacement(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Runner.Placement | undefined {
  return sql
    .exec<Runner.Placement>(
      "SELECT " +
        PLACEMENT_COLUMNS +
        " FROM RunnerPlacement WHERE accountId = ? AND agentId = ?",
      accountId,
      agentId,
    )
    .toArray()[0];
}

/** The agent's session ended: it runs nowhere. */
function unplaceSession(
  sql: SqlStorage,
  accountId: number,
  agentId: number,
): Runner.Placement | undefined {
  return sql
    .exec<Runner.Placement>(
      "DELETE FROM RunnerPlacement WHERE accountId = ? AND agentId = ? RETURNING " +
        PLACEMENT_COLUMNS,
      accountId,
      agentId,
    )
    .toArray()[0];
}

/** Who may start agents on a computer besides whoever registered it, oldest first. */
function selectAllowed(sql: SqlStorage, ref: Runner.Ref): Runner.Allowed[] {
  return sql
    .exec<Runner.Allowed>(
      "SELECT allowedId, addedBy, addedAt FROM RunnerAllowed WHERE accountId = ? AND runnerId = ? " +
        "ORDER BY addedAt, allowedId LIMIT ?",
      ref.accountId,
      ref.id,
      Runner.MAX_ALLOWED,
    )
    .toArray();
}

/** The agents with a live session on the computer, with who started each and on whose right (let-in.ts `on`). */
function selectPlaced(sql: SqlStorage, ref: Runner.Ref): Runner.Placement[] {
  return sql
    .exec<Runner.Placement>(
      "SELECT " +
        PLACEMENT_COLUMNS +
        " FROM RunnerPlacement WHERE accountId = ? AND runnerId = ? ORDER BY agentId LIMIT ?",
      ref.accountId,
      ref.id,
      Runner.MAX_ON_IT,
    )
    .toArray();
}

/** Whether `allowedId` is on the computer's list. */
function isAllowed(
  sql: SqlStorage,
  ref: Runner.Ref,
  allowedId: number,
): boolean {
  return (
    sql
      .exec(
        "SELECT 1 FROM RunnerAllowed WHERE accountId = ? AND runnerId = ? AND allowedId = ?",
        ref.accountId,
        ref.id,
        allowedId,
      )
      .toArray().length > 0
  );
}

/** The owner's computers that `allowedId` is on the list of. */
function selectAllowedRunners(
  sql: SqlStorage,
  accountId: number,
  allowedId: number,
): Set<string> {
  return new Set(
    sql
      .exec<{ runnerId: string }>(
        "SELECT runnerId FROM RunnerAllowed WHERE accountId = ? AND allowedId = ? LIMIT ?",
        accountId,
        allowedId,
        Runner.MAX_RUNNERS,
      )
      .toArray()
      .map((row) => row.runnerId),
  );
}

function countAllowed(sql: SqlStorage, ref: Runner.Ref): number {
  return sql
    .exec<{ n: number }>(
      "SELECT count(*) AS n FROM RunnerAllowed WHERE accountId = ? AND runnerId = ?",
      ref.accountId,
      ref.id,
    )
    .one().n;
}

/** A change to the list, which RunnerOps.changeList records: false when it changed nothing. */
function changeAllowed(
  sql: SqlStorage,
  ref: Runner.Ref,
  change: Runner.AllowedChange,
): boolean {
  return change.change === "added"
    ? sql.exec(
        "INSERT INTO RunnerAllowed (accountId, runnerId, allowedId, addedBy, addedAt) VALUES (?, ?, ?, ?, ?) " +
          "ON CONFLICT DO NOTHING",
        ref.accountId,
        ref.id,
        change.allowedId,
        change.changedBy,
        change.at,
      ).rowsWritten > 0
    : sql.exec(
        "DELETE FROM RunnerAllowed WHERE accountId = ? AND runnerId = ? AND allowedId = ?",
        ref.accountId,
        ref.id,
        change.allowedId,
      ).rowsWritten > 0;
}

export {
  selectAllowed,
  isAllowed,
  selectAllowedRunners,
  countAllowed,
  changeAllowed,
  runnerMigrations as migrations,
  replaceUnusedHash as replaceUnused,
  selectRunner as select,
  selectRunnerByHash as selectByHash,
  selectRunnerByAgent as selectByAgent,
  listLiveRunners as listLive,
  listRemovedRunners as listRemoved,
  countLiveRunners as countLive,
  insertRunner as insert,
  setRunnerEnd as setEnd,
  listAddedBy,
  listLiveIds,
  selectEvery,
  deleteRunner as delete,
  renameRunner as rename,
  revokeRunner as revoke,
  linkRunner as link,
  saidRunner as said,
  setKeyFound,
  selectKeyFound,
  dropKeyFound,
  selectKeepUpdated,
  setKeepUpdated,
  setOffered,
  dropKeepUpdated,
  touchRunner as touch,
  selectRunnerLoads as selectLoads,
  selectCodespaceLoads,
  placeSession as place,
  selectPlaced,
  selectPlacement,
  unplaceSession as unplace,
};

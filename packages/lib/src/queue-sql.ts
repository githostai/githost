// A Domain's actor queue: its DO SQL (the owner's backend-sql), and what the object holds of it in
// memory (the wiki's What-githost-may-cost, rules 2 and 6).
//
// One row waits per message, its type and payload: the table's key. A trigger while one like it
// waits joins it and writes nothing, unless it moves it earlier, raises its priority, or (enqueue)
// asks for a later time than it will run by. A trigger while one like it runs is held in memory and
// written when the run ends: the message runs again. If the invocation dies first, the row runs
// again anyway, which covers a trigger for now; one for later is put on the row at once (keepLater).
// The alarm is the queue's only consumer
// (backend-actor), so a claim is in memory and writes nothing; a message costs its insert and its
// delete, two rows each (the table and actor_queue_due), and attempts are written only on failure.
//
// What one transaction queues for now goes in one row (together): a group. Each of its steps runs when
// and as its own row would have it run, by its own priority, place in line, lane, cost and retries,
// and writes nothing; the group's row goes with its last. A step that fails, is asked for again as it
// runs, or is left when the drain stops gets a row of its own then. Should the invocation die, the
// group's row is whole: the steps that ended run again too, each in a row of its own (claim, apart),
// which every receiver allows for (queue.ts, at least once). A migration that deletes queued messages
// by their type doesn't see the ones in groups.
//
// Every statement is synchronous, so a producer enqueues inside the transaction of the change that
// causes the work.
import type {
  DurableObjectStorage,
  SqlStorage,
  SqlStorageValue,
} from "@cloudflare/workers-types";
import migration0003 from "../migrations/actor/0003-tables.sql";
import migration0004 from "../migrations/actor/0004-failing.sql";
import type { Migration } from "./migrate.ts";
import type * as Queue from "./queue.ts";
import { PRIORITIES, PRIORITY_IDLE } from "./queue.ts";
import { noteQueued } from "./row-meter-part.ts";

const queueMigrations: readonly Migration[] = [
  { aspect: "actor", version: 3, name: "tables", sql: migration0003 },
  { aspect: "actor", version: 4, name: "failing", sql: migration0004 },
];

const COLUMNS =
  "type, payload, messageId, priority, scheduled, latest, attempts, heldUntil, failing, lane";

/** A queue row as stored. */
interface QueueRow {
  readonly type: string;
  readonly payload: string;
  readonly messageId: number;
  readonly priority: number;
  readonly scheduled: number;
  readonly latest: number | null;
  readonly attempts: number;
  readonly heldUntil: number | null;
  readonly failing: number | null;
  readonly lane: string;
}

type QueueRowRecord = QueueRow & Record<string, SqlStorageValue>;

/** A group's row: its type is the queue's own, so no Domain's message is named it. */
const GROUP = "queue/group";
/** At most this many steps a group: past it, another. */
const GROUP_STEPS_MAX = 32;

/**
 * At most this many waiting groups are looked through for a message like one asked for: past it, it has
 * a row of its own, and runs once more than it would have.
 */
const JOIN_GROUPS_MAX = 8;

/** One message of a group. */
interface QueueStep {
  readonly message: Queue.Message;
  /** Its place in line, as a row's messageId: one kept for it when its group was written. */
  readonly messageId: number;
  /** The message as its own row would be keyed. */
  readonly key: string;
  readonly priority: Queue.Priority;
  /** Whether it was enqueued, which keeps a later time one like it waits for, or ensured. */
  readonly keepLatest: boolean;
}

/**
 * A group the drain has begun: its row stays, whole, until its last step ends, or a step's receiver
 * takes the steps that ended off it (finishQueueMessage).
 */
interface QueueGroup {
  /**
   * Its row's payload; with each one `finish` gave it, as a transaction rolled back leaves the one
   * before. One row has one of them.
   */
  readonly keys: string[];
  readonly scheduled: number;
  /** The steps not begun. */
  left: QueueStep[];
  /** Whether a step has ended, or was taken out, since its row was written. */
  changed: boolean;
}

/** A step, and the group it's in. */
interface QueueGroupStep {
  readonly group: QueueGroup;
  readonly step: QueueStep;
}

/** What triggers asked of a message while it ran: it runs again, by these. */
interface QueueRerun {
  readonly scheduled: number;
  readonly latest: number;
  readonly priority: Queue.Priority;
  /** A replace set its time: the later time the run had kept goes, as a replace's does on a row. */
  readonly replaced: boolean;
  /** Since when it has been failing, asked by a receiver that failed (EnqueueParams.failing). */
  readonly failing: number | null;
}

/** The message the drain is running: claimed in memory, and what's asked of it meanwhile. */
interface QueueRunning {
  readonly type: string;
  readonly key: string;
  /** Since when it had been failing as it was claimed: what it queues as its next try keeps that. */
  readonly failing: number | null;
  rerun: QueueRerun | undefined;
  /** Set for a group's step, which has no row of its own. */
  readonly of: QueueGroupStep | undefined;
  /** Its receiver finished it in a transaction of its own (finishQueueMessage). */
  finished: boolean;
}

/**
 * What an object holds of its queue in memory, for as long as it's awake. Lost on eviction, and
 * none of it is needed to be right: the rows are the queue, and a wake reads what it needs again.
 */
interface QueueMemory {
  running: QueueRunning | undefined;
  /** The groups the drain has begun: empty outside a drain. */
  groups: QueueGroup[];
  /** What the transaction running now has queued for now: undefined outside `together`. */
  together: QueueStep[] | undefined;
  /** A drain is running: it arms the alarm when it ends, and a request leaves the alarm alone. */
  draining: boolean;
  /** When the queue next has something due, as known: null when empty, undefined when not known. */
  next: number | null | undefined;
  /** The alarm as stored, as known: undefined until read this wake. */
  armed: number | null | undefined;
  /**
   * Each lane held (a message of it failed, and waits out its backoff), to when: undefined until read
   * this wake, and again after a hold is set or lifted.
   */
  held: Map<string, number> | undefined;
  /**
   * What the directory was last told is stuck here, and when (queue-ops.ts drain): undefined until it's
   * told this wake.
   */
  told:
    | {
        /** The kinds of step, or nothing once none was. */
        readonly what: string;
        readonly at: number;
        /** When the first of it stops counting. */
        readonly until: number;
      }
    | undefined;
  /** The last messageId given. */
  seq: number;
}

// Keyed by the object's SqlStorage: an isolate holds many objects, each with its own.
let memories = new WeakMap<SqlStorage, QueueMemory>();

/** This object's queue memory (made at its first use in a wake). */
function queueMemory(sql: SqlStorage): QueueMemory {
  let memory = memories.get(sql);
  if (memory === undefined) {
    memory = {
      running: undefined,
      groups: [],
      together: undefined,
      draining: false,
      next: undefined,
      armed: undefined,
      held: undefined,
      told: undefined,
      seq: 0,
    };
    memories.set(sql, memory);
  }
  return memory;
}

/**
 * Forget what's held in memory: for an object whose storage was deleted whole (its alarm with it),
 * which otherwise would believe its alarm still set.
 */
function forgetQueueMemory(sql: SqlStorage): void {
  memories.delete(sql);
}

/**
 * Forget every object's queue memory in this isolate: for a test pool that puts each test's storage
 * back under objects that stay alive (vitest-pool-workers' isolated storage), which nothing in
 * production does. Never called by a Worker.
 */
function forgetAllQueueMemory(): void {
  memories = new WeakMap<SqlStorage, QueueMemory>();
}

/**
 * A messageId: enqueue order, from the clock, so it climbs across wakes with nothing read. A
 * thousand a millisecond before it runs ahead of the clock, and then it still climbs.
 */
function nextMessageId(memory: QueueMemory, now: number): number {
  memory.seq = Math.max(memory.seq + 1, now * 1000);
  return memory.seq;
}

/** Whether `ref` is the message the drain is running. */
function isRunning(memory: QueueMemory, type: string, key: string): boolean {
  // One already finished is a message like any other again: asked for now, it's written anew.
  return (
    memory.running?.type === type &&
    memory.running.key === key &&
    !memory.running.finished
  );
}

/**
 * Whether a trigger for `key` is kept as another run of the one running: not one for later of a
 * group's step, whose row isn't its own to keep it on.
 */
function runsAgain(
  memory: QueueMemory,
  type: string,
  key: string,
  later: boolean,
): boolean {
  return (
    isRunning(memory, type, key) && !(later && memory.running?.of !== undefined)
  );
}

/** A trigger for the running message: it runs again, by the earliest asked and the latest. */
function askRerun(memory: QueueMemory, ask: QueueRerun): void {
  const running = memory.running;
  if (running === undefined) return;
  const was = running.rerun;
  running.rerun =
    was === undefined || ask.replaced
      ? { ...ask, failing: earlier(was?.failing ?? null, ask.failing) }
      : {
          scheduled: Math.min(was.scheduled, ask.scheduled),
          latest: Math.max(was.latest, ask.latest),
          priority: Math.min(was.priority, ask.priority) as Queue.Priority,
          replaced: was.replaced,
          failing: earlier(was.failing, ask.failing),
        };
}

/** The earlier of two times, either of which may be missing. */
function earlier(a: number | null, b: number | null): number | null {
  if (a === null) return b;
  return b === null ? a : Math.min(a, b);
}

/**
 * Since when a message queued with `params` has been failing: null for one that isn't the next try of
 * something that failed. Told only that it failed, it's since the running message began to, so a next
 * try with another payload goes on from the first failure.
 */
function failingSince(
  memory: QueueMemory,
  params: Queue.EnqueueParams,
  now: number,
): number | null {
  if (params.failing === undefined) return null;
  if (params.failing === "still") return memory.running?.failing ?? null;
  return params.failing === true
    ? (memory.running?.failing ?? now)
    : params.failing;
}

/**
 * Keep the later time a trigger asks of the running message on its row too, at once: should the
 * invocation die, or the run be put back, the row runs again now, and what's due later would be
 * forgotten. A replace's time takes the place of one kept before. The run's end settles the row
 * whole. `ensure` doesn't need it: its receiver, run early, ensures itself again from its mark.
 */
function keepLater(
  sql: SqlStorage,
  type: string,
  key: string,
  ask: QueueRerun,
): void {
  sql.exec(
    "UPDATE actor_queue SET latest = CASE WHEN ?1 AND attempts = 0 THEN ?2 " +
      "ELSE MAX(COALESCE(latest, ?2), ?2) END " +
      "WHERE type = ?3 AND payload = ?4 AND (latest IS NULL OR latest < ?2 OR (?1 AND attempts = 0 AND latest > ?2))",
    ask.replaced ? 1 : 0,
    ask.scheduled,
    type,
    key,
  );
}

/** The queue's next due time, as known, after a row's due time became `scheduled`. */
function noteDue(memory: QueueMemory, scheduled: number): void {
  if (memory.next !== undefined)
    memory.next =
      memory.next === null ? scheduled : Math.min(memory.next, scheduled);
}

// The join of a trigger with a message waiting like it (?1 type, ?2 payload, ?3 messageId,
// ?4 priority, ?5 scheduled, ?6 now, ?7 whether a later time is kept). A row that has failed
// (attempts > 0) keeps every trigger's time as `latest`, so that dropping it runs it once more
// for the triggers it swallowed. Otherwise:
// - earlier than a time still ahead: it's brought forward, and (?7) the time it had is kept. It
//   takes its place in line as a new message would: one waiting for later had no place among those
//   due, and keeping its old one would run it ahead of work queued before it in the same instant;
// - (?7) later than it will run by, and than any later time kept: kept as `latest`;
// - otherwise nothing is written.
// ?8 is since when it has been failing, or null: the earliest is kept, and a trigger that didn't fail
// leaves it.
const JOIN =
  "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled, failing) VALUES (?1, ?2, ?3, ?4, ?5, ?8) " +
  "ON CONFLICT (type, payload) DO UPDATE SET " +
  "priority = MIN(priority, excluded.priority), " +
  "scheduled = CASE WHEN attempts = 0 AND excluded.scheduled < scheduled AND scheduled > ?6 " +
  "THEN excluded.scheduled ELSE scheduled END, " +
  "messageId = CASE WHEN attempts = 0 AND excluded.scheduled < scheduled AND scheduled > ?6 " +
  "THEN excluded.messageId ELSE messageId END, " +
  "latest = CASE " +
  "WHEN attempts > 0 THEN MAX(COALESCE(latest, excluded.scheduled), excluded.scheduled) " +
  "WHEN NOT ?7 THEN latest " +
  "WHEN excluded.scheduled < scheduled AND scheduled > ?6 THEN MAX(COALESCE(latest, scheduled), scheduled) " +
  "WHEN excluded.scheduled > MAX(scheduled, ?6, COALESCE(latest, 0)) THEN excluded.scheduled " +
  "ELSE latest END, " +
  "failing = MIN(COALESCE(failing, ?8), COALESCE(?8, failing)) " +
  "WHERE excluded.priority < priority " +
  "OR (attempts > 0 AND (latest IS NULL OR excluded.scheduled > latest)) " +
  "OR (attempts = 0 AND excluded.scheduled < scheduled AND scheduled > ?6) " +
  "OR (attempts = 0 AND ?7 AND excluded.scheduled > MAX(scheduled, ?6, COALESCE(latest, 0))) " +
  "OR (?8 IS NOT NULL AND (failing IS NULL OR ?8 < failing)) " +
  "RETURNING scheduled";

function joinQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
  keepLatest: boolean,
): void {
  const memory = queueMemory(sql);
  const now = Date.now();
  const scheduled = params.scheduled ?? now;
  const failing = failingSince(memory, params, now);
  const key = JSON.stringify(message);
  noteQueued(message.type, key);
  // A step has no row to keep a later time on: one asked for waits in a row of its own.
  if (runsAgain(memory, message.type, key, scheduled > now)) {
    const ask: QueueRerun = {
      scheduled,
      latest: scheduled,
      priority: params.priority,
      replaced: false,
      failing,
    };
    askRerun(memory, ask);
    if (keepLatest && scheduled > now) keepLater(sql, message.type, key, ask);
    return;
  }
  // A group keeps no time for a step that has been failing: that one has a row of its own.
  if (scheduled <= now && failing === null) {
    if (memory.together !== undefined && params.priority !== PRIORITY_IDLE) {
      gather(memory.together, {
        message,
        messageId: 0, // given when its group is written
        key,
        priority: params.priority,
        keepLatest,
      });
      return;
    }
    if (
      joinsStep(sql, selectGroups(sql, JOIN_GROUPS_MAX), key, params.priority)
    )
      return;
  }
  writeQueueMessage(
    sql,
    message,
    key,
    { priority: params.priority, scheduled, failing },
    keepLatest,
  );
}

/**
 * Whether a group the drain has begun, or one of `waiting`, holds the message at `key`, yet to run: it
 * covers a trigger at `priority` then. Wanted sooner than it waits, it's moved up in a group begun (in
 * memory, which a transaction rolled back leaves so: it only runs sooner), and taken out of one
 * waiting, for a row of its own.
 */
function joinsStep(
  sql: SqlStorage,
  waiting: readonly QueueGroup[],
  key: string,
  priority: Queue.Priority,
): boolean {
  for (const group of queueMemory(sql).groups) {
    if (!group.left.some((s) => s.key === key)) continue;
    group.left = group.left.map((s) =>
      s.key === key && s.priority > priority ? { ...s, priority } : s,
    );
    return true;
  }
  const step = waiting.flatMap((g) => g.left).find((s) => s.key === key);
  if (step === undefined) return false;
  if (step.priority <= priority) return true;
  takeOut(sql, key);
  return false;
}

/** Add `step` to `steps`, once, at the most urgent priority asked. */
function gather(steps: QueueStep[], step: QueueStep): void {
  const at = steps.findIndex((s) => s.key === step.key);
  const was = steps[at];
  if (was === undefined) steps.push(step);
  else
    steps[at] = {
      ...was,
      priority: Math.min(was.priority, step.priority) as Queue.Priority,
      keepLatest: was.keepLatest || step.keepLatest,
    };
}

/** `message` in a row of its own, or joined to the one waiting like it. */
function writeQueueMessage(
  sql: SqlStorage,
  message: Queue.Message,
  key: string,
  params: {
    readonly priority: Queue.Priority;
    readonly scheduled: number;
    /** Since when it has been failing, or null. */
    readonly failing: number | null;
    /** Its place in line, when it had one: else a new message's. */
    readonly messageId?: number | undefined;
  },
  keepLatest: boolean,
): void {
  const memory = queueMemory(sql);
  const now = Date.now();
  const written = sql
    .exec<{ scheduled: number }>(
      JOIN,
      message.type,
      key,
      params.messageId ?? nextMessageId(memory, now),
      params.priority,
      params.scheduled,
      now,
      keepLatest ? 1 : 0,
      params.failing,
    )
    .toArray()[0];
  if (written !== undefined) noteDue(memory, written.scheduled);
}

/**
 * Queue `message` to run at or after `scheduled` (now when undefined). One like it waiting (its type
 * and payload) is joined: it runs by the earliest time asked, and again by the latest if it ran
 * before it, so every trigger is followed by a run at or after its time; a trigger it covers
 * writes nothing. One like it running runs again after.
 */
function enqueueQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  joinQueueMessage(sql, message, params, true);
}

/**
 * Queue `message` unless one like it waits already, which is brought forward if it was due later
 * and raised if it was less urgent: for an aspect whose own mark says when its work is due, so the
 * message only wakes it. The one waiting keeps its place, where replacing it would send it to the
 * back each time, and a queue that's behind would never reach it. It only moves earlier, and keeps
 * no later time: a receiver whose mark says when it's due, run before then, ensures itself again for
 * that time. One that's running has read what it covers, so it runs again after.
 */
function ensureQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  joinQueueMessage(sql, message, params, false);
}

/**
 * Queue `message` for exactly `scheduled`, in place of one like it waiting (and in a new message's
 * place in line), in the caller's transaction (one in a group the drain has begun runs there too):
 * for an aspect whose mark says when the next is due,
 * where it may be later than the one waiting. One that failed keeps its backoff, and runs once more
 * if it's dropped.
 */
function replaceQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  params: Queue.EnqueueParams,
): void {
  const memory = queueMemory(sql);
  const now = Date.now();
  const scheduled = params.scheduled ?? now;
  const failing = failingSince(memory, params, now);
  const key = JSON.stringify(message);
  noteQueued(message.type, key);
  if (runsAgain(memory, message.type, key, scheduled > now)) {
    const ask: QueueRerun = {
      scheduled,
      latest: scheduled,
      priority: params.priority,
      replaced: true,
      failing,
    };
    askRerun(memory, ask);
    if (scheduled > now) keepLater(sql, message.type, key, ask);
    return;
  }
  takeOut(sql, key);
  const written = sql
    .exec<{ scheduled: number }>(
      "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled, failing) VALUES (?1, ?2, ?3, ?4, ?5, ?6) " +
        "ON CONFLICT (type, payload) DO UPDATE SET " +
        "scheduled = CASE WHEN attempts = 0 THEN excluded.scheduled ELSE scheduled END, " +
        "messageId = CASE WHEN attempts = 0 THEN excluded.messageId ELSE messageId END, " +
        "priority = CASE WHEN attempts = 0 THEN excluded.priority ELSE priority END, " +
        "latest = CASE WHEN attempts = 0 THEN NULL " +
        "ELSE MAX(COALESCE(latest, excluded.scheduled), excluded.scheduled) END, " +
        "failing = MIN(COALESCE(failing, ?6), COALESCE(?6, failing)) " +
        "WHERE attempts > 0 OR scheduled != excluded.scheduled OR priority != excluded.priority " +
        "OR latest IS NOT NULL OR (?6 IS NOT NULL AND (failing IS NULL OR ?6 < failing)) RETURNING scheduled",
      message.type,
      key,
      nextMessageId(memory, now),
      params.priority,
      scheduled,
      failing,
    )
    .toArray()[0];
  if (written === undefined) return;
  if (
    memory.next !== undefined &&
    memory.next !== null &&
    written.scheduled > memory.next
  )
    memory.next = undefined; // it may have been the earliest, and is later now
  else noteDue(memory, written.scheduled);
}

/**
 * Run `write` in one transaction, and queue what it queues for now in one row, a group: for a write
 * that sets several things off. Each step runs as its own message would; what's queued for later, or to wait for a burst to settle, has its own row still.
 * Inside another `together`, its messages join the outer one's. A transaction inside it that may throw
 * and be caught is `together` too: what a plain one queued would outlast its undoing, and run. `write` is synchronous: a
 * transaction's. If it throws, nothing it queued is.
 */
function togetherInQueue<T>(
  storage: Pick<DurableObjectStorage, "sql" | "transactionSync">,
  write: () => T,
): T {
  const { sql } = storage;
  const memory = queueMemory(sql);
  const outer = memory.together;
  const before = outer === undefined ? [] : [...outer];
  const steps = outer ?? [];
  return storage.transactionSync(() => {
    memory.together = steps;
    try {
      const value = write();
      memory.together = outer;
      if (outer === undefined) queueGathered(sql, steps, Date.now());
      return value;
    } catch (error) {
      steps.splice(0, steps.length, ...before);
      throw error;
    } finally {
      memory.together = outer;
    }
  });
}

/** A group's steps, as its row's payload holds them. */
function stepsOf(payload: string): QueueStep[] {
  const { steps } = JSON.parse(payload) as {
    readonly steps: readonly Pick<
      QueueStep,
      "message" | "messageId" | "priority"
    >[];
  };
  return steps.map(({ message, messageId, priority }) => ({
    message,
    messageId,
    key: JSON.stringify(message),
    priority,
    keepLatest: true,
  }));
}

/**
 * The groups waiting: not those the drain has begun, whose rows say more than what's left of them.
 * `due`: at most so many, and only those due, as one put off covers no trigger for now.
 */
function selectGroups(sql: SqlStorage, due?: number): QueueGroup[] {
  // Each has one row, whichever of its payloads that has.
  const { groups } = queueMemory(sql);
  const begun = new Set(groups.flatMap((g) => g.keys));
  return sql
    .exec<{ payload: string; scheduled: number }>(
      "SELECT payload, scheduled FROM actor_queue WHERE type = ?1 AND (?2 IS NULL OR scheduled <= ?2) LIMIT ?3",
      GROUP,
      due === undefined ? null : Date.now(),
      due === undefined ? -1 : due + groups.length,
    )
    .toArray()
    .filter((r) => !begun.has(r.payload))
    .map((r) => ({
      keys: [r.payload],
      scheduled: r.scheduled,
      left: stepsOf(r.payload),
      changed: false,
    }));
}

function deleteGroup(sql: SqlStorage, keys: readonly string[]): void {
  for (const key of keys)
    sql.exec(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ?",
      GROUP,
      key,
    );
}

/** A step in a row of its own, in its place in line, or joined to the one waiting like it. */
function writeStep(sql: SqlStorage, step: QueueStep, scheduled: number): void {
  const { message, key, priority, messageId, keepLatest } = step;
  writeQueueMessage(
    sql,
    message,
    key,
    { priority, scheduled, messageId, failing: null },
    keepLatest,
  );
}

/** A group's payload: its steps' places keep it apart from one of the same messages that's running. */
function groupPayload(steps: readonly QueueStep[]): string {
  return JSON.stringify({
    steps: steps.map(({ message, messageId, priority }) => ({
      message,
      messageId,
      priority,
    })),
  });
}

/** One row for `steps`, in their places in line: a group's, or, of one alone, its own. */
function writeSteps(
  sql: SqlStorage,
  steps: readonly QueueStep[],
  scheduled: number,
): void {
  const [first] = steps;
  if (first === undefined) return;
  if (steps.length === 1) {
    writeStep(sql, first, scheduled);
    return;
  }
  const messageId = Math.min(...steps.map((s) => s.messageId));
  sql.exec(
    "INSERT INTO actor_queue (type, payload, messageId, priority, scheduled) VALUES (?, ?, ?, ?, ?)",
    GROUP,
    groupPayload(steps),
    messageId,
    Math.min(...steps.map((s) => s.priority)),
    scheduled,
  );
  noteDue(queueMemory(sql), scheduled);
}

/** Queue what a transaction gathered: each that waits already, in a row, is joined there as ever. */
function queueGathered(
  sql: SqlStorage,
  gathered: readonly QueueStep[],
  now: number,
): void {
  if (gathered.length === 0) return;
  const memory = queueMemory(sql);
  const waiting = selectGroups(sql, JOIN_GROUPS_MAX);
  const fresh: QueueStep[] = [];
  for (const g of gathered) {
    if (joinsStep(sql, waiting, g.key, g.priority)) continue;
    const step = { ...g, messageId: nextMessageId(memory, now) };
    const waits =
      sql
        .exec(
          "SELECT 1 FROM actor_queue WHERE type = ? AND payload = ?",
          step.message.type,
          step.key,
        )
        .toArray().length > 0;
    if (waits) writeStep(sql, step, now);
    else fresh.push(step);
  }
  for (let i = 0; i < fresh.length; i += GROUP_STEPS_MAX)
    writeSteps(sql, fresh.slice(i, i + GROUP_STEPS_MAX), now);
}

/**
 * Take the message at `key` out of whatever waiting group holds it, unrun. One in a group the drain
 * has begun still runs, as one that's running does: what's left of such a group is in memory, where
 * taking a step out would outlast a transaction that's rolled back, and lose it.
 */
function takeOut(sql: SqlStorage, key: string): void {
  const memory = queueMemory(sql);
  const without = (steps: readonly QueueStep[]): QueueStep[] =>
    steps.filter((s) => s.key !== key);
  if (memory.together !== undefined) {
    const kept = without(memory.together);
    memory.together.splice(0, memory.together.length, ...kept);
  }
  for (const { keys, left, scheduled } of selectGroups(sql)) {
    const kept = without(left);
    if (kept.length === left.length) continue;
    deleteGroup(sql, keys);
    writeSteps(sql, kept, scheduled);
  }
}

/** A begun group's row goes once none of its steps is left or running. */
function endGroup(sql: SqlStorage, group: QueueGroup): void {
  const memory = queueMemory(sql);
  if (group.left.length > 0 || memory.running?.of?.group === group) return;
  deleteGroup(sql, group.keys);
  memory.groups = memory.groups.filter((g) => g !== group);
}

/** A step is over, or has a row of its own. */
function endStep(sql: SqlStorage, { group }: QueueGroupStep): void {
  group.changed = true;
  endGroup(sql, group);
}

/**
 * The drain stops: what's left of the groups it began waits for the next alarm, in rows without the
 * steps that ended.
 */
function leaveGroups(sql: SqlStorage): void {
  const memory = queueMemory(sql);
  const begun = memory.groups;
  memory.groups = [];
  for (const { keys, left, scheduled, changed } of begun) {
    if (!changed) continue;
    deleteGroup(sql, keys);
    writeSteps(sql, left, scheduled);
  }
}

/** The running step goes from its group's row, and those that ended with it: the row goes with the last. */
function finishStep(sql: SqlStorage, { group }: QueueGroupStep): void {
  if (group.left.length === 0) {
    deleteGroup(sql, group.keys);
    return;
  }
  const payload = groupPayload(group.left);
  for (const key of group.keys)
    if (key !== payload)
      sql.exec(
        "UPDATE actor_queue SET payload = ? WHERE type = ? AND payload = ?",
        payload,
        GROUP,
        key,
      );
  if (!group.keys.includes(payload)) group.keys.push(payload);
}

/** The first step of `priority` in the groups begun, in order: due time, then place in line. */
function firstStep(
  memory: QueueMemory,
  priority: number,
): QueueGroupStep | undefined {
  let first: QueueGroupStep | undefined;
  for (const group of memory.groups)
    for (const step of group.left)
      if (
        step.priority === priority &&
        (first === undefined ||
          group.scheduled < first.group.scheduled ||
          (group.scheduled === first.group.scheduled &&
            step.messageId < first.step.messageId))
      )
        first = { group, step };
  return first;
}

/** Begin `head`, a group's row: its steps are claimed from here on, or (`apart`) have rows of their own. */
function beginGroup(sql: SqlStorage, head: QueueRow, apart: boolean): void {
  const left = stepsOf(head.payload);
  if (apart) {
    deleteGroup(sql, [head.payload]);
    for (const step of left) writeStep(sql, step, head.scheduled);
    return;
  }
  queueMemory(sql).groups.push({
    keys: [head.payload],
    scheduled: head.scheduled,
    left,
    changed: false,
  });
}

/** The first message of `priority` in order: due time, then enqueue order. */
function selectQueueHead(
  sql: SqlStorage,
  priority: number,
): QueueRow | undefined {
  // The rows of groups the drain has begun are passed over: their steps are in memory.
  // Each has one row, whichever of its payloads that has.
  const { groups } = queueMemory(sql);
  const begun = new Set(groups.flatMap((g) => g.keys));
  return sql
    .exec<QueueRowRecord>(
      "SELECT " +
        COLUMNS +
        " FROM actor_queue WHERE priority = ? ORDER BY scheduled, messageId LIMIT ?",
      priority,
      groups.length + 1,
    )
    .toArray()
    .find((r) => r.type !== GROUP || !begun.has(r.payload));
}

/** Each lane a message holds (it failed, and waits out its backoff), to when: its hold's end. */
function selectHeldLanes(sql: SqlStorage): Map<string, number> {
  const held = new Map<string, number>();
  for (const r of sql
    .exec<{ lane: string; heldUntil: number }>(
      "SELECT lane, heldUntil FROM actor_queue INDEXED BY actor_queue_held WHERE heldUntil IS NOT NULL",
    )
    .toArray())
    held.set(r.lane, Math.max(held.get(r.lane) ?? 0, r.heldUntil));
  return held;
}

/** At most this many messages of held lanes put back a claim: past it the claim leaves the rest to the next. */
const HELD_SKIP_MAX = 20;

/**
 * When the queue next has something due: the soonest of each priority's first message (one row each);
 * null when it's empty. A message due now in a held lane makes it now: the drain then moves it to its
 * lane's hold's end.
 */
function selectNextQueueDue(sql: SqlStorage): number | null {
  let next: number | null = null;
  for (const priority of PRIORITIES) {
    const head = selectQueueHead(sql, priority);
    if (head !== undefined && (next === null || head.scheduled < next))
      next = head.scheduled;
  }
  return next;
}

/** A claim: the message claimed, if one was due; and when the queue next has something due. */
interface QueueClaim<M extends Queue.Message> {
  readonly claimed: Queue.Claimed<M> | undefined;
  /** `now` when a message was claimed; null when the queue is empty. */
  readonly next: number | null;
}

/**
 * The next message, claimed in memory (nothing written): the first due by `now` in order (priority,
 * then due time, then enqueue order) whose lane, its aspect, has nothing held. Its first message per
 * priority is all a claim reads. A message due in a held lane is moved to the hold's end, so the
 * lane keeps its order and the alarm comes for it then: the only write, and only while a lane is
 * held. When nothing is due, the claim says when something will be, for the alarm.
 *
 * A group whose turn comes is begun, and its steps are claimed in their turn among the rows. With
 * `apart` (a retried alarm, where the last invocation may have died on a step) they get rows of their
 * own instead, so each one's attempts are counted, and one that kills its invocation is dropped alone.
 */
function claimQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  now: number,
  apart = false,
): QueueClaim<M> {
  const memory = queueMemory(sql);
  let next: number | null = null;
  let skipped = 0;
  for (const priority of PRIORITIES) {
    for (;;) {
      const head = selectQueueHead(sql, priority);
      const of = firstStep(memory, priority);
      if (
        of !== undefined &&
        (head === undefined ||
          of.group.scheduled < head.scheduled ||
          (of.group.scheduled === head.scheduled &&
            of.step.messageId < head.messageId))
      ) {
        const claimed = claimStep<M>(sql, of, now);
        if (claimed === undefined) continue;
        return { claimed, next: now };
      }
      if (head === undefined) break;
      if (head.scheduled > now) {
        if (next === null || head.scheduled < next) next = head.scheduled;
        break;
      }
      memory.held ??= selectHeldLanes(sql);
      const until = memory.held.get(head.lane);
      if (until !== undefined && until > now) {
        if (++skipped > HELD_SKIP_MAX) {
          memory.next = now;
          return { claimed: undefined, next: now };
        }
        sql.exec(
          "UPDATE actor_queue SET scheduled = ? WHERE type = ? AND payload = ?",
          until,
          head.type,
          head.payload,
        );
        continue;
      }
      if (head.type === GROUP) {
        beginGroup(sql, head, apart);
        continue;
      }
      memory.running = {
        type: head.type,
        key: head.payload,
        failing: head.failing,
        rerun: undefined,
        of: undefined,
        finished: false,
      };
      return {
        claimed: {
          type: head.type as M["type"],
          key: head.payload,
          messageId: head.messageId,
          // Written by enqueue from a message of this Domain's union: taken back at its type (a type
          // the running code doesn't know has no policy, and the drain bounds it: queue.ts).
          payload: JSON.parse(head.payload) as M,
          attempts: head.attempts,
          priority: head.priority as Queue.Priority,
          claimedAt: now,
          latest: head.latest,
          heldUntil: head.heldUntil,
          failing: head.failing,
        },
        next: now,
      };
    }
  }
  memory.next = next;
  return { claimed: undefined, next };
}

/** Claim a step whose turn it is: undefined when its lane is held, and it waits for that in its own row. */
function claimStep<M extends Queue.Message>(
  sql: SqlStorage,
  of: QueueGroupStep,
  now: number,
): Queue.Claimed<M> | undefined {
  const memory = queueMemory(sql);
  const { group, step } = of;
  const { type } = step.message;
  group.left = group.left.filter((s) => s !== step);
  memory.held ??= selectHeldLanes(sql);
  const until = memory.held.get(type.slice(0, type.indexOf("/")));
  if (until !== undefined && until > now) {
    writeStep(sql, step, until);
    endStep(sql, of);
    return undefined;
  }
  memory.running = {
    type,
    key: step.key,
    failing: null,
    rerun: undefined,
    of,
    finished: false,
  };
  return {
    type,
    key: step.key,
    messageId: step.messageId,
    // Written by `together` from messages of this Domain's union, as a row's payload is.
    payload: step.message as M,
    attempts: 0,
    priority: step.priority,
    claimedAt: now,
    latest: null,
    heldUntil: null,
    failing: null,
  };
}

/** Give the running step a row of its own, for what happens to it next; nothing for one that has it. */
function ownRow(sql: SqlStorage, running: QueueRunning | undefined): void {
  if (running?.of === undefined) return;
  writeStep(sql, running.of.step, running.of.group.scheduled);
  endStep(sql, running.of);
}

/** What runs the claimed message again: triggers while it ran, and a later time it was asked for. */
function rerunOf(
  memory: QueueMemory,
  claimed: Queue.Claimed<Queue.Message>,
): QueueRerun | undefined {
  const asked = memory.running?.rerun;
  const later =
    claimed.latest !== null && claimed.latest > claimed.claimedAt
      ? claimed.latest
      : null;
  if (later === null || asked?.replaced === true) return asked;
  if (asked === undefined)
    return {
      scheduled: later,
      latest: later,
      priority: claimed.priority,
      replaced: false,
      failing: null,
    };
  // Both run: the time asked as it ran, and the later one it kept, whichever comes first.
  return {
    scheduled: Math.min(asked.scheduled, later),
    latest: Math.max(asked.latest, later),
    priority: asked.priority,
    replaced: false,
    failing: asked.failing,
  };
}

/**
 * The running message's work is done: its row goes in the caller's transaction, with what it did. So
 * an invocation that dies after that transaction never runs it again, and one that dies before runs it
 * whole: for a receiver whose effects must happen once, in place of a table that remembers which
 * messages were applied, which costs two rows each and grows with them. One asked for again as it ran
 * keeps its row, and runs again as any does. One that waited with a later time of its own too
 * (enqueued twice, for two times) loses that later run: not for such a message. Called last, with
 * nothing that may throw after it: a group's step whose receiver throws once this has committed runs
 * again, as one rolled back does, since the throw doesn't say which it was. Outside a drain (a test that calls a receiver itself) it does nothing.
 */
function finishQueueMessage(sql: SqlStorage): void {
  const running = queueMemory(sql).running;
  if (running === undefined || running.rerun !== undefined) return;
  if (running.of === undefined)
    sql.exec(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ?",
      running.type,
      running.key,
    );
  else finishStep(sql, running.of);
  running.finished = true;
}

/**
 * Done: the claimed message goes, or, if it was asked for again while it ran or for a later time,
 * waits for that, in a new message's place in line: with its old one, a message that queues itself
 * again would run ahead of all others due at the same time, each time (the clock stands still
 * through a drain that waits on nothing).
 */
function ackQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
): void {
  const memory = queueMemory(sql);
  const finished = memory.running?.finished === true;
  const rerun = rerunOf(memory, claimed);
  const { running } = memory;
  memory.running = undefined;
  if (running?.of !== undefined) {
    const { message, key } = running.of.step;
    // Each time asked joins the row it may have by now, one asked for later among them.
    if (rerun !== undefined)
      for (const scheduled of new Set([rerun.scheduled, rerun.latest]))
        writeQueueMessage(
          sql,
          message,
          key,
          { priority: rerun.priority, scheduled, failing: rerun.failing },
          true,
        );
    endStep(sql, running.of);
    return;
  }
  if (claimed.heldUntil !== null) memory.held = undefined;
  // Its row went with its work; one like it queued since is another message. Where that transaction
  // rolled back, the row is still this one.
  if (finished) {
    sql.exec(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ? AND messageId = ?",
      claimed.type,
      claimed.key,
      claimed.messageId,
    );
    return;
  }
  if (rerun === undefined) {
    sql.exec(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ?",
      claimed.type,
      claimed.key,
    );
    return;
  }
  sql.exec(
    "UPDATE actor_queue SET messageId = ?, scheduled = ?, latest = ?, priority = ?, attempts = 0, heldUntil = NULL, failing = ? " +
      "WHERE type = ? AND payload = ?",
    nextMessageId(memory, Date.now()),
    rerun.scheduled,
    rerun.latest > rerun.scheduled ? rerun.latest : null,
    rerun.priority,
    rerun.failing,
    claimed.type,
    claimed.key,
  );
  noteDue(memory, rerun.scheduled);
}

/**
 * The claimed message goes back unrun: the drain stopped before it. Nothing written: a later time
 * asked of it meanwhile is on its row already.
 */
function unclaimQueueMessage(sql: SqlStorage): void {
  const memory = queueMemory(sql);
  // A trigger for now, while it was claimed, is covered by its run to come.
  const of = memory.running?.of;
  memory.running = undefined;
  if (of !== undefined) of.group.left = [of.step, ...of.group.left];
}

/** How a claimed message is held. */
interface QueueHoldParams {
  /** It and its lane wait until then. */
  readonly until: number;
  /** Its failures, with this one if it's one. */
  readonly attempts: number;
  /** When it failed, for one that says so when it's stuck (queue-ops.ts drain): undefined for another. */
  readonly failed?: number | undefined;
}

/**
 * Hold the claimed message, and its lane, until `until`: its receiver threw, or (a retried alarm)
 * it's about to run and an invocation that dies on it must count, or its type can never fit an
 * invocation's budget. Triggers while it ran are kept as its latest time, for if it's dropped.
 */
function holdQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  params: QueueHoldParams,
): void {
  const memory = queueMemory(sql);
  const { running } = memory;
  const asked = running?.rerun;
  memory.running = undefined;
  ownRow(sql, running);
  memory.held = undefined;
  sql.exec(
    "UPDATE actor_queue SET heldUntil = ?1, scheduled = MAX(scheduled, ?1), attempts = ?2, failing = COALESCE(failing, ?6), " +
      "latest = CASE WHEN ?3 IS NULL THEN latest ELSE MAX(COALESCE(latest, ?3), ?3) END " +
      "WHERE type = ?4 AND payload = ?5",
    params.until,
    params.attempts,
    asked?.latest ?? null,
    claimed.type,
    claimed.key,
    params.failed ?? null,
  );
  noteDue(memory, params.until);
}

/**
 * Put the claimed message off until `until`, its lane left free: its type is one this code doesn't
 * know, so it waits for code that does (queue.ts, unknown types); or it must not be lost and has
 * failed every attempt, so it's kept and tried again then, its failures so far in `failed`. A hold an
 * attempt marked goes; triggers while it was claimed are kept as its latest time.
 */
function postponeQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  until: number,
  /** Its failures so far, and when the last was: undefined for one that didn't run. */
  failed?: { readonly attempts: number; readonly at: number },
): void {
  const memory = queueMemory(sql);
  const { running } = memory;
  const asked = running?.rerun;
  memory.running = undefined;
  ownRow(sql, running);
  if (claimed.heldUntil !== null) memory.held = undefined;
  sql.exec(
    "UPDATE actor_queue SET heldUntil = NULL, scheduled = MAX(scheduled, ?1), attempts = ?2, failing = COALESCE(failing, ?6), " +
      "latest = CASE WHEN ?3 IS NULL THEN latest ELSE MAX(COALESCE(latest, ?3), ?3) END " +
      "WHERE type = ?4 AND payload = ?5",
    until,
    failed?.attempts ?? claimed.attempts,
    asked?.latest ?? null,
    claimed.type,
    claimed.key,
    failed?.at ?? null,
  );
  noteDue(memory, until);
}

/**
 * Mark the message about to run as an attempt, holding its lane for `until` should its invocation
 * die: on a retried alarm only, when the last one may have died on it. It stays claimed.
 */
function markQueueAttempt(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  params: Omit<QueueHoldParams, "failed">,
): void {
  queueMemory(sql).held = undefined;
  sql.exec(
    "UPDATE actor_queue SET heldUntil = ?, attempts = ? WHERE type = ? AND payload = ?",
    params.until,
    params.attempts,
    claimed.type,
    claimed.key,
  );
}

/**
 * Drop the claimed message at its last attempt. If it was asked for since it first failed, it runs
 * once more for those asks, its attempts started again, at `now` or the latest time asked: the work
 * they asked for is theirs, not the failed one's. Whether it went.
 */
function dropQueueMessage(
  sql: SqlStorage,
  claimed: Queue.Claimed<Queue.Message>,
  now: number,
): boolean {
  const memory = queueMemory(sql);
  const { running } = memory;
  const asked = running?.rerun;
  memory.running = undefined;
  ownRow(sql, running);
  memory.held = undefined;
  const again = sql
    .exec<{ scheduled: number }>(
      "UPDATE actor_queue SET messageId = ?5, attempts = 0, heldUntil = NULL, " +
        "scheduled = MAX(?1, COALESCE(latest, ?1), COALESCE(?2, ?1)), latest = NULL " +
        "WHERE type = ?3 AND payload = ?4 AND (latest IS NOT NULL OR ?2 IS NOT NULL) RETURNING scheduled",
      now,
      asked?.latest ?? null,
      claimed.type,
      claimed.key,
      nextMessageId(memory, now),
    )
    .toArray()[0];
  if (again !== undefined) {
    noteDue(memory, again.scheduled);
    return false;
  }
  sql.exec(
    "DELETE FROM actor_queue WHERE type = ? AND payload = ?",
    claimed.type,
    claimed.key,
  );
  return true;
}

/** At most this many failing messages are read for what's stuck, those failing longest first. */
const STUCK_READ_MAX = 200;

/** One kind of step that has been failing, here: since when, and when it's next tried. */
interface QueueFailing {
  readonly type: string;
  readonly since: number;
  readonly next: number;
}

/**
 * What has been failing since `by` or before, a kind of step each: the longest first. Reads no row
 * while nothing fails, and at most STUCK_READ_MAX otherwise.
 */
function selectQueueFailing(sql: SqlStorage, by: number): QueueFailing[] {
  const kinds = new Map<string, QueueFailing>();
  for (const row of sql.exec<{
    type: string;
    failing: number;
    scheduled: number;
  }>(
    "SELECT type, failing, scheduled FROM actor_queue WHERE failing <= ? ORDER BY failing LIMIT ?",
    by,
    STUCK_READ_MAX,
  )) {
    const was = kinds.get(row.type);
    kinds.set(row.type, {
      type: row.type,
      since: was?.since ?? row.failing,
      next: Math.min(was?.next ?? row.scheduled, row.scheduled),
    });
  }
  return [...kinds.values()];
}

/**
 * Whether a message of `type` waits or runs, held or not: for a saga that must not end, and drop it
 * with the object's storage, while another aspect's work it depends on is still being tried.
 */
function selectQueuePending(sql: SqlStorage, type: string): boolean {
  const memory = queueMemory(sql);
  const steps = [
    ...(memory.together ?? []),
    ...[...memory.groups, ...selectGroups(sql)].flatMap((g) => g.left),
  ];
  return (
    memory.running?.type === type ||
    steps.some((s) => s.message.type === type) ||
    sql
      .exec<{ one: number }>(
        "SELECT 1 AS one FROM actor_queue WHERE type = ? LIMIT 1",
        type,
      )
      .toArray().length > 0
  );
}

/** Every message of `type` that waits or runs, oldest first: for what one of them hasn't reached yet. */
function selectQueueMessages<M extends Queue.Message>(
  sql: SqlStorage,
  type: M["type"],
): M[] {
  return sql
    .exec<{ payload: string }>(
      "SELECT payload FROM actor_queue WHERE type = ? ORDER BY messageId",
      type,
    )
    .toArray()
    .map((row) => JSON.parse(row.payload) as M);
}

/**
 * Whether `message` is still to run: one waits, or the one running runs again after. One running
 * for the last time isn't: what's due after it has to be queued. With `by`, only one that runs by
 * then counts (a message in a group counts whenever it's due).
 */
function selectQueueWaits<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
  by?: number,
): boolean {
  const memory = queueMemory(sql);
  const key = JSON.stringify(message);
  if (isRunning(memory, message.type, key)) {
    const rerun = memory.running?.rerun;
    if (rerun !== undefined) return by === undefined || rerun.scheduled <= by;
    // Its own row stays until it ends; a group's step has none, so a row there is another run.
    if (memory.running?.of === undefined) return false;
  } else if (
    (memory.together ?? []).some((s) => s.key === key) ||
    [...memory.groups, ...selectGroups(sql)].some((g) =>
      g.left.some((s) => s.key === key),
    )
  )
    return true;
  return (
    sql
      .exec(
        "SELECT 1 FROM actor_queue WHERE type = ? AND payload = ? AND (?3 IS NULL OR scheduled <= ?3)",
        message.type,
        key,
        by ?? null,
      )
      .toArray().length > 0
  );
}

export type {
  QueueRow as Row,
  QueueMemory as Memory,
  QueueClaim as Claim,
  QueueHoldParams as HoldParams,
  QueueFailing as Failing,
};
/**
 * Take `message` back, if it waits: what it was for is over. Named by itself, as it was queued. One
 * that's running, or comes later in a group the drain has begun, finishes, and what was asked of it meanwhile goes: its row stays until then, since a
 * trigger after this one is kept on it (should the invocation die first, a later time asked before
 * this runs it once for nothing). The alarm isn't moved: at worst it finds nothing due.
 */
function deleteQueueMessage<M extends Queue.Message>(
  sql: SqlStorage,
  message: M,
): void {
  const memory = queueMemory(sql);
  const key = JSON.stringify(message);
  takeOut(sql, key);
  if (isRunning(memory, message.type, key)) {
    if (memory.running !== undefined) memory.running.rerun = undefined;
    // A step's row isn't its own: one that waits beside it was asked for later.
    if (memory.running?.of === undefined) return;
  }
  const gone = sql
    .exec<{ heldUntil: number | null }>(
      "DELETE FROM actor_queue WHERE type = ? AND payload = ? RETURNING heldUntil",
      message.type,
      key,
    )
    .toArray()[0];
  // Its lane waited on it: whether anything else holds the lane is read again.
  if (gone !== undefined && gone.heldUntil !== null) memory.held = undefined;
}

export {
  queueMigrations as migrations,
  queueMemory as memory,
  forgetQueueMemory as forget,
  forgetAllQueueMemory as forgetAll,
  enqueueQueueMessage as enqueue,
  ensureQueueMessage as ensure,
  togetherInQueue as together,
  leaveGroups,
  replaceQueueMessage as replace,
  deleteQueueMessage as delete,
  claimQueueMessage as claim,
  ackQueueMessage as ack,
  finishQueueMessage as finish,
  unclaimQueueMessage as unclaim,
  holdQueueMessage as hold,
  postponeQueueMessage as postpone,
  markQueueAttempt as markAttempt,
  dropQueueMessage as drop,
  selectNextQueueDue as nextDue,
  selectHeldLanes as heldLanes,
  selectQueuePending as pending,
  selectQueueMessages as messages,
  selectQueueWaits as waits,
  selectQueueFailing as failing,
};

// The runs of hooks that may call out (docs/contributing/mods.md, "Calling out"): each by itself, from
// the githost-mod-runs queue, so an answer it waits for holds up nothing of the repository's.
//
// `pushhooks/runs`, in this object's own actor queue: one send of the runs an event or a schedule set
// off, queued in the transaction that recorded them as `running`. A message holds ids alone; the event
// and the mod are read as the hook runs, so a file changed since runs as it is now.
//
// The consumer (pushhooks-queue.ts) then asks twice, either side of the run:
// - `begin`: whether it may run, what the hook sees, and the try's row, by which its calls are let
//   through (pushhooks-calls-sql.ts).
// - `end`: how it went, and what it asked for queued, in one transaction, once.
//
// Queues deliver at least once. A run that ended does nothing again. One that never ended goes again,
// unless it asked for a change: then it's `stopped`, since githost can't tell what it had done.
import type * as Acts from "../acts/acts.ts";
import type { EventRequest } from "@githost/hooks/contract";
import { CALLS_WALL_MS } from "@githost/hooks/contract";
import type { ModSecret } from "@githost/hooks/contract";
import {
  fileOf,
  type FetchTarget,
  type RegisteredHook,
} from "@githost/hooks/types";
import { CLAIMS_MS } from "@githost/lib/claims";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { scheduleCutOff } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { modLine } from "./pushhooks-about.ts";
import { carryOut, type After } from "./pushhooks-after.ts";
import * as CallsSql from "./pushhooks-calls-sql.ts";
import {
  againAt,
  messageOf,
  prepareEvent,
  readAnswer,
  requestOf,
  TRIES,
} from "./pushhooks-events.ts";
import { prepareSchedule } from "./pushhooks-schedule.ts";
import * as PushHooksSecrets from "./pushhooks-secrets.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import type { Landing, RunMessage, RunOf } from "./pushhooks.ts";

/** The actor queue's message: send these. */
interface RunsMessage {
  readonly type: "pushhooks/runs";
  readonly runs: readonly RunMessage[];
  readonly attempt: number;
}

/** The actor queue's message, a day on: any of these still running was lost, and ends here. */
interface LostMessage {
  readonly type: "pushhooks/lost";
  readonly runs: readonly number[];
}

/** What a hook is to be run on, or why it isn't run now. */
type Prepared =
  | { readonly input: EventRequest["input"]; readonly after: After }
  | { readonly why: string };

/** The hook as it's registered now, for a run of it. */
interface Now {
  readonly i: number;
  readonly hook: RegisteredHook;
  readonly landed: Landing & { readonly act: Acts.Val };
}

/** What `begin` answers: nothing to do, not yet, or the run. */
type Began =
  | { readonly state: "done" }
  | { readonly state: "later" }
  | {
      readonly state: "run";
      readonly attempt: number;
      /** Where it may call: empty once its file says it calls nowhere. */
      readonly to: readonly FetchTarget[];
      /** What it may send outside, opened: only for a hook that may call there. */
      readonly secrets: readonly ModSecret[];
      readonly request: EventRequest;
      readonly hook: Pick<RegisteredHook, "name" | "start">;
      readonly after: After;
    };

/** What `end` is told: how a try went, or that githost gave up trying. */
type Ended =
  | {
      readonly run: number;
      readonly attempt: number;
      readonly hook: Pick<RegisteredHook, "name" | "start">;
      readonly after: After;
      /** What the hooks Worker answered, unchecked. */
      readonly answer: Parameters<typeof readAnswer>[0];
    }
  | { readonly run: number; readonly gaveUp: string };

/** A try can be alive this long after it began: its seal's life, past CALLS_WALL_MS. */
const ALIVE_MS = Math.max(CLAIMS_MS, 2 * CALLS_WALL_MS);
/**
 * How long a run may go on, queued or running, before it's taken as lost: past every try the queue
 * makes (BACKOFF, about three hours) with room to spare.
 */
const LOST_MS = 24 * 3600_000;
/**
 * Runs of one repository going at once: another waits its turn in the queue, so one repository's
 * slow hooks can't take every consumer there is from the rest.
 */
const GOING_MAX = 10;

/**
 * Queue the sending of `runs`, in the transaction that recorded them, and their ending a day on if
 * nothing else ends them: a message lost, or an ending that couldn't be recorded, leaves no run
 * `running` for good.
 */
function queueRuns(
  sql: SqlStorage,
  runs: readonly RunMessage[],
  now: number,
): void {
  if (runs.length === 0) return;
  QueueSql.enqueue<RunsMessage>(
    sql,
    { type: "pushhooks/runs", runs, attempt: 1 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
  );
  QueueSql.enqueue<LostMessage>(
    sql,
    { type: "pushhooks/lost", runs: runs.map((r) => r.run) },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: now + LOST_MS },
  );
}

const LOST =
  "githost lost track of it, and never learned how it ended: it may not have run";

/** pushhooks/lost: end each run still going, as stopped if it asked for a change. Local SQL. */
function receiveLost(context: Repo.Context, m: LostMessage): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    for (const run of m.runs)
      if (PushHooksSql.selectOutcome(sql, run) === "running") {
        const wrote = CallsSql.selectTry(sql, run)?.wrote === true;
        finish(
          sql,
          run,
          wrote
            ? { outcome: "stopped", message: STOPPED }
            : { outcome: "threw", message: LOST },
        );
      }
    QueueSql.finish(sql);
  });
}

/** pushhooks/runs: one send. Never lets a throw out. */
async function receiveRuns(
  access: Repo.ContextAccess,
  m: RunsMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  try {
    if (context.ports.modRuns !== undefined)
      await context.ports.modRuns.send(m.runs);
    else
      await context.env.ModRunsQueue.sendBatch(
        m.runs.map((body) => ({ body, contentType: "json" as const })),
      );
  } catch (error) {
    context.storage.transactionSync(() => {
      if (m.attempt < TRIES)
        QueueSql.enqueue<RunsMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
            failing: true,
          },
        );
      else
        for (const { run } of m.runs)
          finish(sql, run, {
            outcome: "threw",
            message: `never ran: failed after ${String(TRIES)} tries: ${messageOf(error)}`,
          });
      QueueSql.finish(sql);
    });
  }
}

/** Record how run `run` ended, and end its calls. */
function finish(
  sql: SqlStorage,
  run: number,
  r: Pick<PushHooksSql.Finished, "outcome" | "message"> & {
    readonly ms?: number;
  },
): void {
  const wrote = CallsSql.selectTry(sql, run)?.wrote === true;
  PushHooksSql.finishRun(sql, run, { ms: 0, ...r, wrote });
  CallsSql.end(sql, run);
}

const STOPPED =
  "stopped partway, after it had asked githost for a change, so it isn't run again: check what it did";

/** Why run `run` can't begin now, having done what there was to do about it; undefined: it can. */
function held(
  sql: SqlStorage,
  run: number,
  now: number,
): Exclude<Began, { state: "run" }> | undefined {
  if (PushHooksSql.selectOutcome(sql, run) !== "running")
    return { state: "done" };
  const last = CallsSql.selectTry(sql, run);
  // Delivered twice, or the try before may still be going: look again once it can't be.
  if (last !== undefined && last.at > now - ALIVE_MS) return { state: "later" };
  if (last?.wrote === true) {
    finish(sql, run, { outcome: "stopped", message: STOPPED });
    return { state: "done" };
  }
  return CallsSql.countSince(sql, now - ALIVE_MS) >= GOING_MAX
    ? { state: "later" }
    : undefined;
}

/**
 * Begin a run: whether whoever landed the mod is suspended (their home, 1), and what the hook sees
 * (an event's ≤ 5, a schedule's 1). Throws when a call fails that may pass: the message comes again.
 */
async function begin(
  access: Repo.ContextAccess,
  m: RunMessage,
): Promise<Began> {
  const { context } = access;
  const { sql } = context;
  const first = context.storage.transactionSync(() =>
    held(sql, m.run, Date.now()),
  );
  if (first !== undefined) return first;
  const skip = (why: string): Began => {
    context.storage.transactionSync(() => {
      if (PushHooksSql.selectOutcome(sql, m.run) === "running")
        finish(sql, m.run, {
          outcome: "skipped",
          message: `didn't run: ${why}`,
        });
    });
    return { state: "done" };
  };
  // By the run's row, whose hook is named with its file.
  const name = PushHooksSql.selectHook(sql, m.run) ?? m.hook;
  const file = fileOf(name);
  const mod = PushHooksSql.selectMod(sql, file);
  const code = PushHooksSql.selectCode(sql, file);
  const landed = PushHooksSql.selectLanding(sql, file);
  const i = mod?.hooks.findIndex((h) => h.name === name) ?? -1;
  const hook = mod?.hooks[i];
  if (mod === null || code === null || hook === undefined)
    return skip(
      mod === null
        ? `${file} isn't here anymore`
        : `${file} has changed since, and has no such hook now`,
    );
  if (landed === null || landed.act.accountId === null)
    return skip(
      `githost has no record of who put ${file} in place, who answers for it; change it and push or merge it again`,
    );
  const cut = await scheduleCutOff(access, {
    accountId: landed.act.accountId,
    ownerId: landed.act.ownerId,
  });
  if (cut !== undefined)
    return skip(
      `${landed.act.login ?? "an agent"}, who put ${file} in place, ${cut}`,
    );
  const at: Now = { i, hook, landed };
  const got =
    m.of.kind === "event"
      ? await prepareEvent(access, mod, at, m.of)
      : await prepareSchedule(access, at, m.of.at);
  if ("why" in got) return skip(got.why);
  // Opened before the transaction, which can't wait: a grant changed meanwhile goes with the next run.
  const secrets =
    hook.fetch?.includes("https") === true
      ? await PushHooksSecrets.forRun(context, file)
      : [];
  const now = Date.now();
  return context.storage.transactionSync((): Began => {
    // Asked again: another delivery may have begun it while this one read.
    const since = held(sql, m.run, now);
    if (since !== undefined) return since;
    const attempt = CallsSql.begin(
      sql,
      {
        run: m.run,
        hook: hook.name,
        landing: landed.act.id,
        cause: got.after.by,
        line: modLine(got.after.mod, hook.name),
      },
      now,
    );
    PushHooksSql.setRunBundle(sql, m.run, mod.bundle);
    // What it sends elsewhere githost can't see, so a hook that may call outside counts as having
    // asked for a change from the start: one githost loses track of ends stopped, never sent twice.
    if (hook.fetch?.includes("https") === true) CallsSql.markWrote(sql, m.run);
    return {
      state: "run",
      attempt,
      to: hook.fetch ?? [],
      secrets,
      request: requestOf(context, mod, code, got.input),
      hook: {
        name: hook.name,
        ...(hook.start === undefined ? {} : { start: hook.start }),
      },
      after: got.after,
    };
  });
}

/**
 * End a run: how it went, and what it asked for queued, in one transaction. A try another took the
 * place of changes nothing, nor does a run that ended already. No call.
 */
function end(context: Repo.Context, e: Ended): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    if ("gaveUp" in e) {
      if (PushHooksSql.selectOutcome(sql, e.run) !== "running") return;
      const last = CallsSql.selectTry(sql, e.run);
      // A try may still be going: its own end records it, or pushhooks/lost does.
      if (last !== undefined && last.at > Date.now() - ALIVE_MS) return;
      const wrote = last?.wrote === true;
      finish(
        sql,
        e.run,
        wrote
          ? { outcome: "stopped", message: STOPPED }
          : { outcome: "threw", message: e.gaveUp },
      );
      return;
    }
    if (CallsSql.select(sql, e.run, e.attempt) === undefined) return;
    const [r] = readAnswer(e.answer, [e.hook.name], CALLS_WALL_MS);
    if (r === undefined) return;
    finish(sql, e.run, r);
    carryOut(context, e.run, e.hook, r.effects, e.after, Date.now());
  });
}

const contract = (message: string): never => {
  throw new HttpError({ status: 400, type: "contract", message });
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isInt = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v);

/** Is `v` one of githost-mod-runs' messages? */
function isRunMessage(v: unknown): v is RunMessage {
  if (!isRecord(v) || v.kind !== "mod-run") return false;
  const { of } = v;
  return (
    isInt(v.repoId) &&
    isInt(v.run) &&
    typeof v.hook === "string" &&
    isRecord(of) &&
    (of.kind === "event"
      ? isInt(of.seq) &&
        typeof of.event === "string" &&
        (of.action === null || typeof of.action === "string") &&
        isInt(of.act) &&
        typeof of.foreign === "boolean"
      : of.kind === "schedule" && isInt(of.at))
  );
}

/** `end`'s body, which only repo's own consumer sends, holding what `begin` answered it. */
function isEnded(v: unknown): v is Ended {
  return (
    isRecord(v) &&
    isInt(v.run) &&
    (typeof v.gaveUp === "string" ||
      (isInt(v.attempt) &&
        isRecord(v.hook) &&
        typeof v.hook.name === "string" &&
        isRecord(v.after) &&
        isRecord(v.answer) &&
        typeof v.answer.ran === "boolean"))
  );
}

const parseMessage = (v: unknown): RunMessage =>
  isRunMessage(v) ? v : contract("not a mod's run");
const parseEnded = (v: unknown): Ended =>
  isEnded(v) ? v : contract("not how a mod's run went");

const runsPolicies: Queue.Policies<RunsMessage | LostMessage> = {
  "pushhooks/runs": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The runs of hooks that may call out, sent to githost-mod-runs off the transaction that recorded them: one send. Schedules its own retry, and records the runs as failed after the last; never throws.",
    cost: 1,
    // At most 64 hooks (MAX_MATCHERS): read and written only when it gives up.
    rows: { read: 260, written: 200 },
  },
  "pushhooks/lost": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "A day after runs were queued, ends any still running, which nothing else would: local SQL, in one transaction.",
    cost: 0,
    // At most 64 runs: each run's outcome and try, and a finished one's row, schedule and calls.
    rows: { read: 200, written: 260 },
  },
};

export type {
  Began,
  Ended,
  LostMessage,
  Now,
  Prepared,
  RunMessage,
  RunOf,
  RunsMessage,
};
export {
  begin,
  end,
  GOING_MAX,
  isRunMessage,
  parseEnded,
  parseMessage,
  queueRuns,
  receiveLost,
  receiveRuns,
  runsPolicies as policies,
};

// Mods' `schedule` hooks (docs/using/mods.md, "On a schedule"; program#361): a hook that runs
// because it's time, not because something happened, as the repository's mods bot.
//
// Planned when the mods are written (`plan`, in that write's transaction, from register()): one
// row a schedule hook, with when it's next due, and one `pushhooks/tick` waiting in this object's own
// actor queue for the earliest. Its alarm is the queue's.
//
// `pushhooks/tick`: local SQL only, no subrequest. Takes every hook due by now, moves each to its next
// due time after now (a late run isn't followed by the ones it missed), queues one `pushhooks/schedule`
// for each mod with some, and waits again for the earliest.
// `pushhooks/schedule`: one run of a mod's hooks due together: whether the agent that landed its file is
// suspended (its home, 1; a person isn't asked about), the names (1) and the leaf's /event (1). While it
// is, none runs, as no scheduled workflow it last changed does.
// A hook that may call out runs by itself instead, off the queue (pushhooks-runs.ts).
// Each hook's run is recorded once however often it runs; what it asked for is queued with it, as an
// event's is (pushhooks-effects.ts, pushhooks-start.ts), and costs what an event's does there.
import * as Acts from "../acts/acts.ts";
import { simpleUser } from "@githost/github-shapes/users";
import { orgListShape } from "@githost/github-shapes/orgs";
import { repositoryObject } from "@githost/github-shapes/webhooks";
import {
  fileOf,
  nextDue,
  type RegisteredHook,
  type Mod,
  type RunCause,
  type Schedule,
} from "@githost/hooks/types";
import { MODS_USER } from "@githost/github-shapes/users";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { scheduleCutOff } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { withNames } from "../webhooks/webhooks-body.ts";
import type { CheckedReaction } from "./pushhooks-check.ts";
import { modOf } from "./pushhooks-about.ts";
import { type After, carryOut, NO_MOVE } from "./pushhooks-after.ts";
import {
  againAt,
  messageOf,
  nothing,
  react,
  sandboxInput,
  TRIES,
  waiting,
  type LeafInput,
} from "./pushhooks-events.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksRuns from "./pushhooks-runs.ts";
import type { Landing, Scheduled } from "./pushhooks.ts";

interface TickMessage {
  readonly type: "pushhooks/tick";
}

interface ScheduleMessage {
  readonly type: "pushhooks/schedule";
  /** The mod they're in, at the version they're registered by: another registered since has its own plan. */
  readonly file: string;
  readonly bundle: string;
  /** The hooks due, by name, each with the time it was due. */
  readonly due: readonly { readonly hook: string; readonly at: number }[];
  readonly attempt: number;
}

const TICK: TickMessage = { type: "pushhooks/tick" };

/** Wait for the earliest due hook, in the caller's transaction: one tick waits, never more. */
function waitForEarliest(sql: SqlStorage): void {
  const next = PushHooksSql.selectSchedules(sql)[0]?.due;
  if (next === undefined) return;
  QueueSql.replace<TickMessage>(sql, TICK, {
    priority: Queue.PRIORITY_BACKGROUND,
    scheduled: next,
  });
}

/**
 * Plan the mods' schedule hooks, in the transaction that writes them. A hook
 * whose schedule is unchanged keeps its due time and its last run; a new or changed one is next due
 * after `now`; one gone is dropped. Local SQL only.
 */
function plan(sql: SqlStorage, mods: readonly Mod[], now: number): void {
  const want = new Map<string, Schedule>();
  for (const h of mods.flatMap((m) => m.hooks))
    if (h.event === "schedule" && h.schedule !== undefined)
      want.set(h.name, h.schedule);
  for (const p of PushHooksSql.selectSchedules(sql)) {
    const s = want.get(p.hook);
    if (s !== undefined && s.every === p.every && s.at === p.at)
      want.delete(p.hook);
    else PushHooksSql.deleteSchedule(sql, p.hook);
  }
  for (const [hook, s] of want)
    PushHooksSql.insertSchedule(sql, hook, s, nextDue(s, now));
  waitForEarliest(sql);
}

/** As workflows' schedules (ci/ci-default-ops.ts): none runs while its repository is deleted or archived. */
const runsSchedules = (repo: Repo.Val): boolean =>
  repo.state === "live" && !repo.settings.archived;

/** pushhooks/tick: local SQL only; never throws. */
function receiveTick(access: Repo.ContextAccess, _m: TickMessage): void {
  const { context } = access;
  const { sql } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const due = PushHooksSql.selectSchedules(sql).filter((p) => p.due <= now);
    for (const p of due)
      PushHooksSql.setScheduleDue(
        sql,
        p.hook,
        nextDue({ every: p.every, at: p.at }, now),
      );
    // Nothing runs in a deleted or archived one. Each next time is planned all the same, so a restore has only to wait.
    if (!runsSchedules(context.entity)) {
      waitForEarliest(sql);
      return;
    }
    for (const [file, theirs] of Map.groupBy(due, (p) => fileOf(p.hook))) {
      const mod = PushHooksSql.selectMod(sql, file);
      if (mod === null) continue;
      QueueSql.enqueue<ScheduleMessage>(
        sql,
        {
          type: "pushhooks/schedule",
          file,
          bundle: mod.bundle,
          due: theirs.map((p) => ({ hook: p.hook, at: p.due })),
          attempt: 1,
        },
        { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
      );
    }
    waitForEarliest(sql);
  });
}

const EVERY_WORD = { hour: "hourly", day: "daily", week: "weekly" } as const;

/** What a schedule's hooks see beside their own `schedule` and `due_at`: the names (1). */
const bodyOf = (
  context: Repo.Context,
): Promise<Readonly<Record<string, unknown>>> => {
  const { entity } = context;
  return withNames(context, (s) => {
    const owner = s.people(entity.ownerId);
    return {
      repository: repositoryObject(s, entity),
      ...(owner.type === "Organization"
        ? { organization: orgListShape(s.origin, owner) }
        : {}),
      // Nobody acted: the repository's own mods bot did.
      sender: simpleUser(s.origin, MODS_USER),
    };
  });
};

/** One schedule hook, due at `at`, by its place in the registration. */
interface Due {
  readonly i: number;
  readonly hook: string;
  readonly at: number;
  readonly schedule: Schedule;
  readonly start: RegisteredHook["start"];
}

const inputOf = (
  payload: Readonly<Record<string, unknown>>,
  due: readonly Due[],
): LeafInput => ({
  event: "schedule",
  key: "schedule",
  payload,
  changed: null,
  work: undefined,
  each: Object.fromEntries(
    due.map((d) => [
      String(d.i),
      { schedule: d.schedule, due_at: new Date(d.at).toISOString() },
    ]),
  ),
});

/** Who a schedule's runs are under: whoever landed the mod, who answers for what it does. */
interface Under {
  readonly sender: string;
  /** The act that landed it, and whose it is. */
  readonly landing: Acts.Id;
  readonly accountId: number | null;
  /** How it landed, read as the run began, which its acts name; null: unknown. */
  readonly landed: Landing | null;
}

/** Why a schedule's hook ran: "on schedule (due 2026-12-16T07:00:00.000Z) by ann". */
const causeOf = (at: number, u: Under): RunCause => ({
  event: "schedule",
  subject: { type: "due", id: new Date(at).toISOString() },
  by: { accountId: u.accountId ?? 0, login: u.sender },
});

/** What a schedule's run's asks are judged by and say of themselves. `body`: what it was given. */
function afterSchedule(
  context: Repo.Context,
  d: Pick<Due, "at" | "schedule">,
  u: Under,
  body: Readonly<Record<string, unknown>>,
): After {
  const when = `its ${EVERY_WORD[d.schedule.every]} schedule`;
  return {
    // Whoever landed it could push here when it landed; auth asks again at a start.
    standing: "writer",
    sender: u.sender,
    cause: causeOf(d.at, u),
    brought: false,
    landing: u.landing,
    by: null,
    url: `/repos/${String(context.entity.repoId)}`,
    credit: `on ${when}`,
    mod: modOf(when, body, null, u.landed),
    // Nobody acted: whoever landed it wants to hear what it says too.
    quiet: null,
    build: null,
  };
}

/** One hook's run on its schedule, from the queue (pushhooks-runs.ts): the names (1). */
async function prepareSchedule(
  access: Repo.ContextAccess,
  now: PushHooksRuns.Now,
  at: number,
): Promise<PushHooksRuns.Prepared> {
  const { context } = access;
  const { i, hook, landed } = now;
  const { schedule } = hook;
  if (hook.event !== "schedule" || schedule === undefined)
    return {
      why: "its file has changed since, and this hook has no schedule now",
    };
  // Never past its next time: that has its own run.
  if (Date.now() >= nextDue(schedule, at))
    return { why: "it waited until the hook was due again" };
  const payload = await bodyOf(context);
  const due: Due = { i, hook: hook.name, at, schedule, start: hook.start };
  return {
    input: sandboxInput([i], inputOf(payload, [due])),
    after: afterSchedule(
      context,
      due,
      {
        sender: landed.act.login ?? "githost",
        landing: landed.act.id,
        accountId: landed.act.accountId,
        landed,
      },
      payload,
    ),
  };
}

/** pushhooks/schedule: never lets a throw out. */
async function receiveSchedule(
  access: Repo.ContextAccess,
  m: ScheduleMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  // Deleted or archived since the tick.
  if (!runsSchedules(context.entity)) return;
  const mod = PushHooksSql.selectMod(sql, m.file);
  const code = PushHooksSql.selectCode(sql, m.file);
  if (mod === null || code === null || mod.bundle !== m.bundle) return;
  const { bundle } = mod;
  // Each still registered, as the same schedule hook.
  const due = m.due.flatMap((d): Due[] => {
    const i = mod.hooks.findIndex((h) => h.name === d.hook);
    const h = mod.hooks[i];
    return h?.event === "schedule" && h.schedule !== undefined
      ? [{ i, hook: d.hook, at: d.at, schedule: h.schedule, start: h.start }]
      : [];
  });
  if (due.length === 0) return;
  const landed = PushHooksSql.selectLanding(sql, m.file);
  const act = landed?.act;
  const landing = act?.id ?? Acts.NOBODY;
  const lander = act?.accountId ?? null;
  if (act === undefined || lander === null) {
    // Nothing to wait for: no one who'd answer for it.
    const why = `didn't run: githost has no record of who put ${m.file} in place, who answers for it; change it and push or merge it again`;
    record(
      context,
      due,
      due.map((d) => nothing(d.hook, "skipped", why)),
      { sender: "githost", landing, accountId: lander, landed },
      bundle,
    );
    return;
  }
  // Its runs are under whoever landed it, who answers for what it does.
  const sender = act.login ?? "githost";
  const under: Under = { sender, landing, accountId: lander, landed };
  // One that may call out runs by itself (pushhooks-runs.ts); the rest here, together.
  const own = due.filter((d) => mod.hooks[d.i]?.fetch !== undefined);
  const here = due.filter((d) => !own.includes(d));
  let body: Readonly<Record<string, unknown>> = {};
  let runs: CheckedReaction[];
  try {
    const cut = await scheduleCutOff(access, {
      accountId: lander,
      ownerId: act.ownerId,
    });
    if (cut !== undefined) {
      const why = `didn't run: ${sender}, who put ${m.file} in place, ${cut}, and its schedules wait until that's lifted or someone else pushes or merges the file`;
      record(
        context,
        due,
        due.map((d) => nothing(d.hook, "skipped", why)),
        under,
        bundle,
      );
      return;
    }
    if (here.length > 0) body = await bodyOf(context);
    runs = [
      ...own.map((d) => waiting(d.hook)),
      ...(await react(
        context,
        mod,
        code,
        here.map((d) => d.i),
        inputOf(body, here),
      )),
    ];
  } catch (error) {
    // Tried again while it's still worth it: never past the hook's next due time.
    const next = Math.min(...due.map((d) => nextDue(d.schedule, d.at)));
    if (m.attempt < TRIES && againAt(m.attempt) < next) {
      context.storage.transactionSync(() => {
        QueueSql.enqueue<ScheduleMessage>(
          sql,
          { ...m, attempt: m.attempt + 1 },
          {
            priority: Queue.PRIORITY_BACKGROUND,
            scheduled: againAt(m.attempt),
            failing: true,
          },
        );
        QueueSql.finish(sql);
      });
      return;
    }
    runs = due.map((d) =>
      nothing(
        d.hook,
        "threw",
        `didn't run when due, after ${String(m.attempt)} ${m.attempt === 1 ? "try" : "tries"}: ${messageOf(error)}`,
      ),
    );
  }
  record(context, due, runs, under, bundle, body);
}

/** Record each hook's run, with its last run on its row, and queue what it asked for, or its run. */
function record(
  context: Repo.Context,
  due: readonly Due[],
  runs: readonly CheckedReaction[],
  under: Under,
  bundle: string,
  /** The body the hooks were given, whose `repository` their acts name; {} before it was read. */
  body: Readonly<Record<string, unknown>> = {},
): void {
  const { sql, entity } = context;
  const now = Date.now();
  context.storage.transactionSync(() => {
    const queued: PushHooksRuns.RunMessage[] = [];
    for (const r of runs) {
      const d = due.find((x) => x.hook === r.hook);
      if (d === undefined) continue;
      const [run] = PushHooksSql.insertRuns(
        sql,
        under.sender,
        [
          {
            ...r,
            ...NO_MOVE,
            event: "schedule",
            bundle,
            cause: causeOf(d.at, under),
          },
        ],
        now,
      );
      if (run === undefined) continue;
      PushHooksSql.setScheduleRun(sql, r.hook, {
        due: d.at,
        run,
        at: now,
        outcome: r.outcome,
      });
      if (r.outcome === "running")
        queued.push({
          kind: "mod-run",
          repoId: entity.repoId,
          run,
          hook: r.hook,
          of: { kind: "schedule", at: d.at },
        });
      else
        carryOut(
          context,
          run,
          { name: r.hook, start: d.start },
          r.effects,
          afterSchedule(context, d, under, body),
          now,
        );
    }
    PushHooksRuns.queueRuns(sql, queued, now);
    QueueSql.finish(sql);
  });
}

function scheduled(sql: SqlStorage): Scheduled[] {
  return PushHooksSql.selectSchedules(sql).map((p) => ({
    hook: p.hook,
    every: p.every,
    at: p.at,
    next: p.due,
    last:
      p.last_run === null ||
      p.last_due === null ||
      p.last_at === null ||
      p.last_outcome === null
        ? null
        : {
            due: p.last_due,
            run: p.last_run,
            at: p.last_at,
            outcome: p.last_outcome,
          },
  }));
}

const schedulePolicies: Queue.Policies<TickMessage | ScheduleMessage> = {
  "pushhooks/tick": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "The mods' schedule hooks' alarm: one waits for the earliest due, in place of any before it. Takes the hooks due, moves each to its next due time, and queues a run for each mod with some; local SQL only, never throws.",
    cost: 0,
    // At most 64 schedules (MAX_MATCHERS) read, and as many moved on.
    rows: { read: 250, written: 100 },
  },
  "pushhooks/schedule": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "One run of a mod's schedule hooks due together, off the tick: the names, then the leaf's /event; each hook's run, with what it asked for queued as its own message. Schedules its own retry while the hook isn't due again, and records a failure after; never throws.",
    // The names 1, the leaf 1.
    cost: 3,
    // At most 64 hooks due together: each a run, its schedule's row, and what it asked for queued.
    rows: { read: 600, written: 700 },
  },
};

export type { ScheduleMessage, TickMessage, Under };
export {
  afterSchedule,
  bodyOf,
  inputOf,
  plan,
  prepareSchedule,
  receiveSchedule,
  receiveTick,
  scheduled,
  schedulePolicies as policies,
};

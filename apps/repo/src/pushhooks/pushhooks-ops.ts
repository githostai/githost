// The push hooks' part in a write's two halves (git-receive.ts): what start hands RepoService to
// judge by, and what commit does with the verdict, inside its one transaction with no call.
import type { SqlStorage } from "@cloudflare/workers-types";
import { storageKey } from "../git/git-fetch.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as EventsSql from "../events/events-sql.ts";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import * as WebhooksOps from "../webhooks/webhooks-ops.ts";
import { nameOf } from "./pushhooks-about.ts";
import type * as PushHooksEvents from "./pushhooks-events.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksSchedule from "./pushhooks-schedule.ts";
import {
  SKIP_OPTION,
  type Landing,
  type RegistrationWrite,
  type Start,
  type Verdict,
} from "./pushhooks.ts";

/**
 * A push's `-o githost.hooks=<v>` (main's git.ts): `skip`, an admin's only; any other value, or a
 * non-admin's skip, refuses the whole push with this. Null: allowed (or not given).
 */
function optionRefusal(value: string | null, admin: boolean): string | null {
  if (value === null) return null;
  if (value !== "skip")
    return `-o ${SKIP_OPTION}=${value}: the only value is skip`;
  if (!admin)
    return `-o ${SKIP_OPTION}=skip: only a repository admin can push without the hooks`;
  return null;
}

/** What start hands RepoService: the registration to judge by, and what the judge needs of the pusher. */
function startOf(
  sql: SqlStorage,
  repoId: number,
  pusher: Start["pusher"],
  gate: { admin: boolean; skip: boolean },
  now: number,
): Start {
  return {
    key: storageKey(repoId),
    registration: PushHooksSql.selectRegistration(sql),
    code: PushHooksSql.selectCode(sql),
    registering: PushHooksSql.selectRegistering(sql, now),
    pusher,
    ...gate,
  };
}

/**
 * Whether `v` was judged by the registration stored now: a registration changed between start and
 * commit (another push's) means the verdict judged by the wrong hooks, and the push goes again.
 */
function judgedByCurrent(sql: SqlStorage, v: Verdict): boolean {
  const now = PushHooksSql.selectRegistration(sql);
  if (now === null || v.judgedBy === null)
    return now === null && v.judgedBy === null;
  return now.tree === v.judgedBy.tree && now.bundle === v.judgedBy.bundle;
}

/** Record the verdict's runs and count its registration, whether or not any ref goes ahead. */
function recordVerdict(
  sql: SqlStorage,
  v: Verdict,
  agent: string,
  now: number,
): void {
  PushHooksSql.insertRuns(sql, agent, v.runs, now);
  // The leaf loaded a new register.ts: counted, whatever then happens to the update.
  if (v.registered) PushHooksSql.countRegistering(sql, now);
}

/** Write the verdict's registration if `landing` is its ref's update, in that update's transaction. */
function registerIfApplied(
  sql: SqlStorage,
  v: Verdict,
  landing: Landing,
  now: number,
): void {
  if (v.registration?.ref === landing.ref)
    register(sql, v.registration, landing, now);
}

/** Write a registration with how it landed, and plan its schedule hooks. */
function register(
  sql: SqlStorage,
  write: RegistrationWrite,
  landing: Landing,
  now: number,
): void {
  PushHooksSql.writeRegistration(sql, write, landing, now);
  PushHooksSql.dropStale(sql, now);
  // Its schedule hooks planned again: local SQL only, whatever register.ts says.
  PushHooksSchedule.plan(sql, write.registration, now);
}

/**
 * An event was recorded (RecordEvent, in its write's transaction): for each of GitHub's events it is
 * that a registered hook reacts to, queue the reaction. One no hook would run on queues nothing, so a
 * mod costs an event it doesn't hear a row read and none written. Local SQL only. What a hook did sets
 * nothing off, nor does what no account did: githost's own acts, and a CI job's (JOB_ID), which would
 * otherwise go round with a hook and no budget between them (rev-authority).
 */
function recorded(
  context: Pick<Repo.Context, "sql">,
  seq: number,
  event: Events.Def,
  by: Events.By,
  now: number,
): void {
  const { sql } = context;
  if (event.actor === null || event.actor.accountId <= 0) return;
  const { ref } = event.payload;
  const happened = WebhooksOps.githubEvents(event);
  if (happened.length === 0) return;
  const reg = PushHooksSql.selectRegistration(sql);
  if (reg === null) return;
  const heard = happened.flatMap((w) => {
    const moved = w.event === "push" && typeof ref === "string" ? ref : null;
    const hooks = PushHooksJudge.hearers(reg, nameOf(w), moved).flatMap((i) => {
      const h = reg.hooks[i];
      return h === undefined ||
        (moved !== null &&
          by.changed !== undefined &&
          !PushHooksJudge.mayCover(h.paths, by.changed))
        ? []
        : [h];
    });
    return hooks.length === 0 ? [] : [{ w, hooks }];
  });
  if (heard.length === 0) return;
  const standing = EventsSql.standingOf(sql, by);
  if (standing === "mod") return;
  // A hook that doesn't hear strangers says so once (pushhooks-events.ts), then costs them nothing.
  const said =
    standing === "stranger"
      ? PushHooksSql.selectLastOutcomes(sql)
      : new Map<string, string>();
  for (const { w, hooks } of heard) {
    if (
      standing === "stranger" &&
      hooks.every((h) => h.from !== "anyone" && said.get(h.name) === "skipped")
    )
      continue;
    QueueSql.enqueue<PushHooksEvents.EventMessage>(
      sql,
      {
        type: "pushhooks/event",
        seq,
        event: w.event,
        action: w.action,
        act: by.act,
        foreign: by.foreign === true,
        attempt: 1,
      },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
  }
}

/** The verdict's lines for the pusher, one message each (git shows a newline as "?"). */
function messagesOf(v: Verdict | null): string[] {
  return v === null ? [] : v.lines.flatMap((l) => l.split("\n"));
}

/**
 * A push changed more issue files than githost compares at once, so it raised none of their events:
 * each hook that would have heard one has a run that says so, and over which commits.
 */
function unread(
  sql: SqlStorage,
  moved: { readonly ref: string; readonly old: string; readonly new: string },
  now: number,
): void {
  const reg = PushHooksSql.selectRegistration(sql);
  if (reg === null) return;
  const range = `${moved.old.slice(0, 10)}..${moved.new.slice(0, 10)}`;
  PushHooksSql.insertRuns(
    sql,
    "githost",
    reg.hooks
      .filter((h) => /^issue(s|_comment)(\.|$)/.test(h.event))
      .map((h) => ({
        ...moved,
        hook: h.name,
        event: h.event,
        outcome: "skipped" as const,
        message: `githost read every issue file again instead of comparing them, so no hook heard what ${range} did to them: look at the issues it changed`,
        ms: 0,
        bundle: reg.bundle,
      })),
    now,
  );
}

export {
  judgedByCurrent,
  messagesOf,
  optionRefusal,
  recorded,
  recordVerdict,
  register,
  registerIfApplied,
  startOf,
  unread,
};

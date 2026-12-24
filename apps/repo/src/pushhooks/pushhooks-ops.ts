// The push hooks' part in a write's two halves (git-receive.ts): what start hands RepoService to
// judge by, and what commit does with the verdict, inside its one transaction with no call.
import type { SqlStorage } from "@cloudflare/workers-types";
import type { Mod } from "@githost/hooks/types";
import { storageKey } from "../git/git-fetch.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as EventsSql from "../events/events-sql.ts";
import type * as Events from "../events/events.ts";
import type * as Repo from "../repo/repo.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import { nameOf } from "./pushhooks-about.ts";
import type * as PushHooksEvents from "./pushhooks-events.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import type * as PushHooksLanded from "./pushhooks-landed.ts";
import * as PushHooksSchedule from "./pushhooks-schedule.ts";
import {
  SKIP_OPTION,
  type Landing,
  type ModsWrite,
  type Start,
  type Verdict,
} from "./pushhooks.ts";

/**
 * A push's `-o githost.hooks=<v>`: `skip`, an admin's only; any other value, or a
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

/** The stripped code of each of `mods` that judges pushes, by file: what the judge sends the leaf. */
const judgeCodes = (
  sql: SqlStorage,
  mods: readonly Mod[],
): Record<string, string> =>
  Object.fromEntries(
    mods
      .filter((m) => m.hooks.some((h) => h.event === "pre-receive"))
      .flatMap((m) => {
        const code = PushHooksSql.selectCode(sql, m.file);
        return code === null ? [] : [[m.file, code]];
      }),
  );

/** What start hands RepoService: the mods to judge by, and what the judge needs of the pusher. */
function startOf(
  sql: SqlStorage,
  repoId: number,
  pusher: Start["pusher"],
  gate: Pick<Start, "admin" | "skip" | "isPublic">,
  now: number,
): Start {
  const mods = PushHooksSql.selectMods(sql);
  return {
    key: storageKey(repoId),
    mods,
    codes: judgeCodes(sql, mods),
    registering: PushHooksSql.selectRegistering(sql, now),
    pusher,
    ...gate,
  };
}

/**
 * Whether `v` was judged by the mods registered now: one changed between start and commit (by another push)
 * means the verdict judged by the wrong hooks, and the push goes again.
 */
const judgedByCurrent = (sql: SqlStorage, v: Verdict): boolean =>
  PushHooksJudge.versionOf(PushHooksSql.selectMods(sql)).join() ===
  v.judgedBy.join();

/** Record the verdict's runs and count the files it registered, whether or not any ref goes ahead. */
function recordVerdict(
  sql: SqlStorage,
  v: Verdict,
  agent: string,
  now: number,
): void {
  PushHooksSql.insertRuns(sql, agent, v.runs, now);
  // The leaf loaded new files: counted, whatever then happens to the update.
  if (v.registered > 0) PushHooksSql.countRegistering(sql, v.registered, now);
}

/** Write the verdict's mods if `landing` is its ref's update, in that update's transaction. */
function registerIfApplied(
  sql: SqlStorage,
  v: Verdict,
  landing: Landing,
  now: number,
  /** The caller tells whoever landed it which starts would be refused (register). */
  tells = false,
): void {
  if (v.write?.ref === landing.ref) register(sql, v.write, landing, now, tells);
}

/**
 * Write the mods an update leaves, with how those it changed landed, and plan their schedule hooks. New or
 * changed ones that name an agent to start queue the check of whether it could now, told to whoever landed them
 * (pushhooks-landed.ts), unless the caller `tells` them itself, as a push's `remote:` lines do.
 */
function register(
  sql: SqlStorage,
  write: ModsWrite,
  landing: Landing,
  now: number,
  tells = false,
): void {
  PushHooksSql.writeMods(sql, write, landing, now);
  const naming = write.mods.filter(
    (m) => m.code !== null && m.hooks.some((h) => typeof h.start === "string"),
  );
  if (!tells && naming.length > 0 && (landing.act.accountId ?? 0) > 0)
    QueueSql.enqueue<PushHooksLanded.LandedMessage>(
      sql,
      {
        type: "pushhooks/landed",
        mods: naming.map(({ file, bundle }) => ({ file, bundle })),
        attempt: 1,
      },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: now },
    );
  PushHooksSql.dropStale(sql, now);
  // Their schedule hooks planned again: local SQL only, whatever a mod says.
  PushHooksSchedule.plan(sql, write.mods, now);
}

/**
 * An event was recorded (RecordEvent, in its write's transaction): for each of GitHub's events it is
 * that a registered hook reacts to, queue the reaction, one message for each mod with one: so what a request
 * does stays the same however many mods there are, and one that's slow or fails holds up no other. One no hook would run on queues nothing, so a
 * mod costs an event it doesn't hear a row read and none written. Local SQL only. What a hook did sets
 * nothing off, nor does what no account did: githost's own acts, and a CI job's (JOB_ID), which would
 * otherwise go round with a hook and no budget between them.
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
  const happened = WebhooksEvents.githubEvents(event);
  if (happened.length === 0) return;
  const mods = PushHooksSql.selectMods(sql);
  if (mods.length === 0) return;
  const heard = happened.flatMap((w) => {
    const moved = w.event === "push" && typeof ref === "string" ? ref : null;
    return mods.flatMap((mod) => {
      const hooks = PushHooksJudge.hearers(mod, nameOf(w), moved).flatMap(
        (i) => {
          const h = mod.hooks[i];
          return h === undefined ||
            (moved !== null &&
              by.changed !== undefined &&
              !PushHooksJudge.mayCover(h.paths, by.changed))
            ? []
            : [h];
        },
      );
      return hooks.length === 0 ? [] : [{ w, file: mod.file, hooks }];
    });
  });
  if (heard.length === 0) return;
  const standing = EventsSql.standingOf(sql, by);
  if (standing === "mod") return;
  // A hook that doesn't hear strangers says so once (pushhooks-events.ts), then costs them nothing.
  const said =
    standing === "stranger"
      ? PushHooksSql.selectLastOutcomes(sql)
      : new Map<string, string>();
  for (const { w, file, hooks } of heard) {
    if (
      standing === "stranger" &&
      hooks.every((h) => h.from !== "anyone" && said.get(h.name) === "skipped")
    )
      continue;
    QueueSql.enqueue<PushHooksEvents.EventMessage>(
      sql,
      {
        type: "pushhooks/event",
        file,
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

/** The most mods a refused push names whom to ask about; the rest are on the page it links. */
const ASKED = 3;

/**
 * Whom to ask about each mod that refused, and where to read about it, after what it said: somebody it stops may
 * never have heard of it, and somebody else may have set it up. It says whom and never how to turn the mod off,
 * since the reader may be an agent the mod is there to stop. One line, since git adds three of its own, and an
 * agent often keeps only the last five: the mod's words are the fifth. No call.
 */
function askLine(
  sql: SqlStorage,
  v: Verdict | null,
  pusher: string | null,
  /** The repository's page; null: the caller isn't told its name. */
  page: string | null,
): string[] {
  const files = new Set(
    (v?.runs ?? []).flatMap((r) =>
      r.outcome === "refuse" ? (r.hook.split("/")[0] ?? []) : [],
    ),
  );
  const [only = "", ...others] = files;
  if (only === "") return [];
  const one = others.length === 0;
  const says = [...files].slice(0, ASKED).flatMap((file) => {
    const by = PushHooksSql.selectLanding(sql, `${file}.ts`)?.act.login;
    if (by === undefined || by === null) return [];
    const mod = one ? "this mod" : `the mod ${file}`;
    return by === pusher
      ? [`you set up ${mod}.`]
      : [`${by} set up ${mod}, so ask ${by} if it's wrong about this.`];
  });
  // One mod's page starts with what it told whoever it stopped; of several, the list has them all.
  if (page !== null)
    says.push(
      one
        ? `What this mod does: ${page}/mods/${encodeURIComponent(only)}`
        : `What mods do here: ${page}/mods`,
    );
  return says.length === 0 ? [] : [`githost: ${says.join(" ")}`];
}

export {
  askLine,
  judgeCodes,
  judgedByCurrent,
  messagesOf,
  optionRefusal,
  recorded,
  recordVerdict,
  register,
  registerIfApplied,
  startOf,
};

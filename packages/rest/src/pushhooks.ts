// Push hooks (githost's own, GitHub has none; docs/using/mods.md): what the repository's
// .githost/register.ts registered, the day's registrations, and every hook run githost witnessed,
// newest first. Main's v3-pushhooks.ts shape. The Repo object checks contents:read and the page.
import { repoByName } from "@githost/directory/read";
import { iso } from "@githost/github-shapes/time";
import * as PushHooksClient from "@githost/repo/pushhooks-client";
import type { Trial, TriedHook } from "@githost/repo/pushhooks";
import type { Deps } from "./deps.ts";
import { notFound } from "./names.ts";

/** Each function's subrequests at most: directory queries and Domain calls together. */
export const BOUNDS = { listPushHooks: 2, tryMod: 2 } as const;

/** The answer as a front sends it: its body, and the next page's `before` (null: the last page). */
export interface PushHooksShaped {
  readonly body: Readonly<Record<string, unknown>>;
  readonly next: { readonly perPage: number; readonly before: number } | null;
}

const named = (login: string | null) => (login === null ? null : { login });

type Listed = Awaited<ReturnType<typeof PushHooksClient.listPushHooks>>;

const shapeRun = (r: Listed["runs"][number]) => ({
  id: r.seq,
  // A run no ref update set off has a cause instead.
  ref: r.ref === "" ? null : r.ref,
  before: r.old === "" ? null : r.old,
  after: r.new === "" ? null : r.new,
  cause:
    r.cause === undefined
      ? null
      : {
          event: r.cause.event,
          // What it was about: {type: "issue", id: "12"}, {type: "release", id: "v1.0"}.
          subject: r.cause.subject,
          by: { login: r.cause.by.login },
        },
  hook: r.hook,
  event: r.event,
  outcome: r.outcome,
  message: r.message,
  duration_ms: r.ms,
  register_sha: r.bundle,
  // Null, as ref and cause are, for a reader who can't write here.
  pusher: r.agent === "" ? null : { login: r.agent },
  created_at: iso(r.at),
  // It called githost for something other than a read, so it may have changed something.
  wrote: r.wrote,
  // A named agent's start was refused; why, only to a reader who could start that agent by hand.
  start_refused: r.startRefused,
  start_refusal: r.refusal === null ? null : r.refusal.why,
});

/**
 * `GET /repos/:owner/:repo/push-hooks?per_page=&before=` (≤ 100, default 30): the runs older than
 * run `before` when given. 2 calls: the repository, the Repo's GET /push-hooks.
 */
export async function listPushHooks(
  deps: Deps,
  owner: string,
  name: string,
  query: { readonly perPage: string | null; readonly before: string | null },
): Promise<PushHooksShaped> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return await pushHooksOf(deps.collab, d.id, query);
}

/** The same of repository `repoId`, its id known: 1 call. The Repo object decides what this reader may read of each run. */
export async function pushHooksOf(
  collab: Deps["collab"],
  repoId: number,
  query: { readonly perPage: string | null; readonly before: string | null },
): Promise<PushHooksShaped> {
  const per = query.perPage === null ? undefined : Number(query.perPage);
  const before = query.before === null ? undefined : Number(query.before);
  const got = await PushHooksClient.listPushHooks(collab, repoId, {
    // The Repo object clamps per_page and refuses a `before` that isn't a run id (422).
    ...(per === undefined || Number.isNaN(per) ? {} : { perPage: per }),
    ...(before === undefined ? {} : { before }),
  });
  const runs = got.runs.slice(0, got.limit);
  const last = runs.at(-1);
  const reg = got.registration;
  return {
    body: {
      registration:
        reg === null
          ? null
          : {
              githost_tree: reg.tree,
              register_sha: reg.bundle,
              hooks: reg.hooks,
              // What its mods may do, as the repository's own bot: what it declares, or the default.
              permissions: got.permissions,
              // Who answers for them: whoever landed register.ts.
              landed:
                got.landed === null
                  ? null
                  : {
                      by: named(got.landed.by),
                      pull_request: got.landed.pull,
                      start_problem: got.landed.startProblem,
                      // Each hook that starts a named agent, and whether that start would be refused now,
                      // as the reader may know: nothing of an agent they couldn't start by hand.
                      starts: got.landed.starts,
                    },
            },
      // New register.ts files registered today (UTC), of the day's limit.
      registering: {
        today: got.registering.count,
        limit: got.registering.limit,
        resets_at: iso(got.registering.resets),
      },
      // Its schedule hooks: when each runs next, and how its last run went (its run's id in runs).
      schedules: got.schedules.map((x) => ({
        hook: x.hook,
        every: x.every,
        at: x.at,
        next_run_at: iso(x.next),
        last_run:
          x.last === null
            ? null
            : {
                id: x.last.run,
                due_at: iso(x.last.due),
                ran_at: iso(x.last.at),
                outcome: x.last.outcome,
              },
      })),
      runs: runs.map(shapeRun),
      // Each hook's latest run that stopped partway, however old: someone has to look at what it did.
      stopped: got.stopped.map(shapeRun),
      // Each hook's latest run that failed, in the past week and by this register.ts, whatever ran since.
      failed: got.failed.map(shapeRun),
    },
    next:
      got.runs.length > got.limit && last !== undefined
        ? { perPage: got.limit, before: last.seq }
        : null,
  };
}

/** What a mod was tried on. `id` is for another trial of the same event; null: it's made up, or a schedule. */
const triedOn = (on: Trial["on"]) => ({
  event: on.event,
  id: on.id,
  from: on.from,
  at: iso(on.at),
  by: on.by === null ? null : { login: on.by, can_write: on.writes },
  number: on.number,
  title: on.title,
});

const triedHook = (h: TriedHook) => ({
  hook: h.hook,
  event: h.event,
  ran: h.ran,
  why_not: h.why,
  outcome: h.outcome,
  message: h.message,
  logs: h.logs,
  duration_ms: h.ms,
  comments: h.comments,
  notices: h.notices,
  start: h.start,
  calls: h.calls,
});

/**
 * `POST /repos/:owner/:repo/mods/try`: what a register.ts would do about one event, or on its schedule, with
 * nothing done. 2 calls: the repository, the Repo's POST /push-hooks/try, which says who may.
 */
export async function tryMod(
  deps: Deps,
  owner: string,
  name: string,
  body: unknown,
): Promise<Readonly<Record<string, unknown>>> {
  const d = await repoByName(deps.directory, owner, name);
  if (d === undefined) throw notFound();
  return await tryModIn(deps.collab, d.id, body);
}

/** The same in repository `repoId`, its id known: 1 call. */
export async function tryModIn(
  collab: Deps["collab"],
  repoId: number,
  body: unknown,
): Promise<Readonly<Record<string, unknown>>> {
  const got = await PushHooksClient.tryMod(collab, repoId, body);
  const head = { file: got.file, answers_for_it: named(got.answers) };
  if ("events" in got)
    return {
      ...head,
      hooks: got.hooks.map((h) => ({
        hook: h.hook,
        event: h.event,
        why_not: h.why,
      })),
      events: got.events.map((e) => ({
        on: triedOn(e.on),
        hooks: e.hooks.map(triedHook),
      })),
      gone: got.gone,
      looked_back_to: iso(got.through),
      next: got.next,
    };
  return {
    ...head,
    on: triedOn(got.on),
    hooks: got.hooks.map(triedHook),
    payload: got.payload,
  };
}

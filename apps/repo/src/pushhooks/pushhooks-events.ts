// Mods' hooks on what happens in the repository (docs/using/mods.md, "React to what happens";
// docs/contributing/mods.md): each of the events a webhook could be sent sets off
// each mod's hooks that react to it, off the write that made it, from this Domain's actor
// queue. A hook sees the body the webhook would have (webhooks-body.ts), so whatever githost can tell
// a webhook it tells a hook, by the same names, and an event added for one reaches both.
//
// `pushhooks/event`, one event and one mod: the body (names 1, engine ≤ 2), a push's changed paths (engine 1),
// for a hook with `work: true` the other work's pushers' logins (directory 1, only when there's
// work; the work itself is the overlaps rows', local SQL), a published release's issues (engine ≤ 2,
// directory 1; pushhooks-release.ts), the leaf's /event (1). A draft release's
// asks whether whoever landed the file may see it (1). Each hook's run is recorded once however often this runs, and what it
// asked for is its own message (pushhooks-effects.ts), queued with it.
// A hook that may call out isn't run here: its run is recorded as going, and queued (pushhooks-runs.ts).
// It schedules itself again when a call fails that may pass, up to TRIES; the last try records its
// runs as failed.
//
// What sets nothing off (pushhooks-ops.ts recorded): what a hook did, so no two hooks set each other
// going, its commits' builds included; and what no account did, githost's own acts and a CI job's.
// What someone who can't write here did sets off only a hook that says `from: "anyone"`.
import * as Acts from "../acts/acts.ts";
import type { HookChanges } from "@githost/engine/contract";
import type { WebhookEvent } from "@githost/github-shapes/webhooks";
import { hooksService, react as leafReact } from "@githost/hooks/client";
import {
  HOOKS_WALL_MS,
  type EventRequest,
  type HooksAnswer,
} from "@githost/hooks/contract";
import {
  isHookEvent,
  nameIn,
  PUSHED_PULLS,
  PUSHED_WORK,
  PUSHED_WORK_PATHS,
  type EngineChange,
  type PushedPull,
  type PushedWorkList,
  type RegisteredHook,
  type Mod,
  type Run,
  type RunCause,
  type SandboxEventInput,
} from "@githost/hooks/types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { grantWith } from "../code/code-ops.ts";
import * as OverlapsOps from "../overlaps/overlaps-ops.ts";
import type * as Events from "../events/events.ts";
import * as EventsSql from "../events/events-sql.ts";
import { storageKey } from "../git/git-fetch.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import { eventBody } from "../webhooks/webhooks-body.ts";
import * as WebhooksEvents from "../webhooks/webhooks-events.ts";
import {
  aboutOf,
  modOf,
  nameOf,
  senderOf,
  type About,
  type ModLine,
} from "./pushhooks-about.ts";
import { type CheckedReaction, checkReactions } from "./pushhooks-check.ts";
import { type After, carryOut, NO_MOVE } from "./pushhooks-after.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import { releasedIssues } from "./pushhooks-release.ts";
import * as PushHooksRuns from "./pushhooks-runs.ts";
import type { Landing } from "./pushhooks.ts";

/** Tries of one message when a call it makes doesn't answer. */
const TRIES = 11;
const HEADS = "refs/heads/";

interface EventMessage {
  readonly type: "pushhooks/event";
  /** The mod that hears it, by its file. */
  readonly file: string;
  /** The event, in the repository's log. */
  readonly seq: number;
  /** Which of GitHub's events it is: one of the repository's can be several (a branch made is a push too). */
  readonly event: string;
  readonly action: string | null;
  /** Whose act it was, as it was recorded (Events.By). */
  readonly act: Acts.Id;
  readonly foreign: boolean;
  /** This try, from 1. */
  readonly attempt: number;
}

/** When a message tried `attempt` times goes again: a minute on, doubling, at most half an hour. */
const againAt = (attempt: number): number =>
  Date.now() + Math.min(30 * 60_000, 60_000 * 2 ** (attempt - 1));

/** Queue `m`'s next try. */
function again(context: Repo.Context, m: EventMessage): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    QueueSql.enqueue<EventMessage>(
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
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error);

/** The event as the log has it, if the message's is still one of GitHub's events for it. */
function eventAt(
  context: Repo.Context,
  m: Pick<EventMessage, "seq" | "event" | "action">,
): Happening | null {
  const [ev] = EventsSql.selectAfter(context.sql, m.seq - 1, 1);
  if (ev === undefined || ev.seq !== m.seq || ev.actor === null) return null;
  const w = WebhooksEvents.githubEvents(ev).find(
    (x) => x.event === m.event && x.action === m.action,
  );
  return w === undefined ? null : { ev, by: ev.actor, w };
}

// ---- a push's own ----

/** A push's update: what its hooks' `ref` and `paths` match, and its run records. */
interface Moved {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
}

function movedBy(ev: Events.Val): Moved | null {
  const { ref, old, new: to } = ev.payload;
  return typeof ref === "string" &&
    typeof old === "string" &&
    typeof to === "string"
    ? { ref, old, new: to }
    : null;
}

/** Open pull requests from `ref` (in this repository) or into it, newest first (e.pulls). */
function pullsOf(context: Repo.Context, ref: string): PushedPull[] {
  if (!ref.startsWith(HEADS)) return [];
  const branch = ref.slice(HEADS.length);
  return PullsSql.selectOpenAt(
    context.sql,
    context.entity.repoId,
    branch,
    PUSHED_PULLS,
  ).map((p) => ({
    number: p.number,
    title: p.title,
    head: p.head_ref,
    base: p.base_ref,
    draft: p.draft === 1,
  }));
}

interface Changed {
  readonly changes: EngineChange[];
  /** The hooks (by index) some of whose changes were left out. */
  readonly cut: readonly number[];
  /** Its commits aren't stored here any longer, so nobody can say what it changed. */
  readonly gone: boolean;
}

/** What a push changed that `hooks` cover, when one of them reads paths (1); a deletion changes none. */
async function changesOf(
  context: Repo.Context,
  mod: Mod,
  hooks: readonly number[],
  moved: Moved,
): Promise<Changed> {
  const reads = hooks.some((i) => {
    const h = mod.hooks[i];
    return h !== undefined && (h.paths !== null || h.content || h.work);
  });
  if (!reads || moved.new === ZERO_OID)
    return { changes: [], cut: [], gone: false };
  const got = await context.ports.engine.code<HookChanges>(
    await grantWith(context, null, "code", []),
    "push-hooks",
    {
      spec: encodeURIComponent(
        JSON.stringify({
          m: PushHooksJudge.matchers(mod, "push"),
        }),
      ),
      commands: [[moved.ref, moved.old, moved.new]],
    },
  );
  if (!got.ok)
    throw new Error(`githost couldn't read the push (${got.message})`);
  const r = got.value.refs?.find((x) => x.ref === moved.ref);
  return {
    changes: r?.changes ?? [],
    cut: r?.cut ?? [],
    gone: r?.gone === true,
  };
}

/**
 * `e.work` for each of `hooks` with `work: true`: the other work on the paths this push changed that
 * the hook covers (program #360). One page of the open branches' rows over every such hook's
 * paths (local SQL, OverlapsOps.workOn), then each hook's own share of it; and one call for the logins of
 * whoever pushed the work, made only when there is some. Undefined when no hook asks.
 */
async function workOf(
  context: Repo.Context,
  mod: Mod,
  hooks: readonly number[],
  moved: Moved,
  changed: Changed,
  actor: Repo.Actor,
): Promise<Record<number, PushedWorkList> | undefined> {
  const asking = hooks.filter((i) => mod.hooks[i]?.work === true);
  if (asking.length === 0) return undefined;
  const pathsOf = (i: number): Set<string> =>
    new Set(
      changed.changes
        .filter((c) => c.m.includes(i))
        .flatMap((c) => (c.from === undefined ? [c.path] : [c.path, c.from])),
    );
  const mine = new Map(asking.map((i) => [i, pathsOf(i)]));
  const all = new Set([...mine.values()].flatMap((p) => [...p]));
  const found =
    all.size === 0
      ? { groups: [], more: false }
      : OverlapsOps.workOn(
          context,
          moved.ref,
          [...all],
          actor,
          PUSHED_WORK,
          Date.now(),
        );
  const ids = [
    ...new Set(
      found.groups.flatMap((g) => (g.agentId === null ? [] : [g.agentId])),
    ),
  ];
  const logins =
    ids.length === 0
      ? new Map<number, string>()
      : await context.ports.directory.logins(ids);
  const out: Record<number, PushedWorkList> = {};
  for (const [i, paths] of mine) {
    const work = found.groups.flatMap((g) => {
      const shared = g.paths.filter((p) => paths.has(p));
      if (shared.length === 0) return [];
      return [
        {
          ref: g.ref,
          branch: g.branch,
          pull: g.pull,
          by: g.agentId === null ? null : (logins.get(g.agentId) ?? null),
          paths: shared.slice(0, PUSHED_WORK_PATHS),
          more: Math.max(0, shared.length - PUSHED_WORK_PATHS),
          pushed_at: new Date(g.pushedAt).toISOString(),
        },
      ];
    });
    out[i] = { work, truncated: found.more };
  }
  return out;
}

// ---- running them ----

const nothing = (
  hook: string,
  outcome: CheckedReaction["outcome"],
  message: string,
  ms = 0,
): CheckedReaction => ({ hook, outcome, message, ms, effects: [] });

/** What the leaf is given beside which hooks to run. */
interface LeafInput {
  readonly event: string;
  readonly key: string;
  readonly payload: Record<string, unknown>;
  readonly changed: Changed | null;
  readonly work: Record<number, PushedWorkList> | undefined;
  /** What one hook sees beside `payload`, by its index (SandboxEventInput.each). */
  readonly each?: Record<string, Record<string, unknown>> | undefined;
}

/** `hooks`' input, as the sandbox takes it. */
function sandboxInput(
  hooks: readonly number[],
  { changed, work, ...rest }: LeafInput,
): SandboxEventInput {
  return {
    ...rest,
    hooks: [...hooks],
    ...(changed === null
      ? {}
      : {
          changes: changed.changes.filter((c) =>
            c.m.some((i) => hooks.includes(i)),
          ),
          cut: [...changed.cut],
        }),
    ...(work === undefined ? {} : { work }),
  };
}

/** The call to the leaf: the mod's code, and what its hooks see. */
const requestOf = (
  context: Repo.Context,
  mod: Pick<Mod, "file" | "bundle">,
  code: string,
  input: SandboxEventInput,
): EventRequest => ({
  key: storageKey(context.entity.repoId),
  file: mod.file,
  bundle: mod.bundle,
  code,
  input,
});

/** What the leaf answered of the hooks `names`, checked, within `wallMs`. */
function readAnswer(
  answer: HooksAnswer,
  names: readonly string[],
  wallMs: number,
): CheckedReaction[] {
  if (!answer.ran)
    return names.map((hook) =>
      answer.why === "timeout"
        ? nothing(
            hook,
            "timeout",
            `timed out after ${String(wallMs / 1000)} s`,
            answer.ms,
          )
        : nothing(hook, "threw", answer.message, answer.ms),
    );
  // In its sandbox a hook goes by its own name, without its file's.
  const checked = checkReactions(answer.result, names.map(nameIn), wallMs);
  // A reaction has no `remote:` lines: what a hook logged is its run's message, when nothing else is.
  return checked.runs.map((r0, i) => {
    const r = { ...r0, hook: names[i] ?? r0.hook, ms: answer.ms };
    if (r.message !== null) return r;
    const said = checked.logs.filter((l) => l.startsWith(`${r0.hook}: `));
    return said.length === 0 ? r : { ...r, message: said.join("\n") };
  });
}

/** Run `hooks` on the event: the leaf, its answer checked (1). */
async function react(
  context: Repo.Context,
  mod: Mod,
  code: string,
  hooks: readonly number[],
  input: LeafInput,
): Promise<CheckedReaction[]> {
  if (hooks.length === 0) return [];
  const names = hooks.map((i) => mod.hooks[i]?.name ?? `#${String(i)}`);
  const answer = await leafReact(
    context.ports.hooks ?? hooksService(context.env.HooksService),
    requestOf(context, mod, code, sandboxInput(hooks, input)),
  );
  return readAnswer(answer, names, HOOKS_WALL_MS);
}

/** A hook that may call out runs by itself, off the queue: what's recorded of it until then. */
const waiting = (hook: string): CheckedReaction => ({
  hook,
  outcome: "running",
  message: null,
  ms: 0,
  effects: [],
});

/** A release that's still a draft, which only those who can write here see. */
function isDraft(ev: Events.Val): boolean {
  const was = ev.payload["was"];
  return (
    ev.subject.kind === "release" &&
    typeof was === "object" &&
    was !== null &&
    "draft" in was &&
    was.draft === true
  );
}

/** What only those who can write here may see, so a hook's run on it is listed for them alone. */
function isWritersOnly(ev: Events.Val): boolean {
  return isDraft(ev) || ev.subject.kind === "member";
}

/** Why hooks here aren't told of `ev`, whatever they listen to; null: they are. */
const hiddenFrom = (ev: Events.Val, mod: Mod): string | null =>
  isWritersOnly(ev) && PushHooksLanding.permissionsOf(mod).contents !== "write"
    ? `only those who can write here see ${isDraft(ev) ? "a draft release" : "who collaborates here"}, and ${mod.file}'s permissions don't include contents: write`
    : null;

interface Happening {
  readonly ev: Events.Val;
  readonly by: Repo.Actor;
  readonly w: WebhookEvent;
}

/** The event as its hooks see it, and as what they do names it. */
interface Facts {
  readonly payload: Record<string, unknown>;
  readonly sender: string;
  readonly about: About;
  readonly mod: ModLine;
}

/** The webhook's body for `e` (≤ 3), and what's said of it. */
async function factsOf(
  access: Repo.ContextAccess,
  e: Happening,
  landed: Landing | null,
): Promise<Facts> {
  const payload = await eventBody(
    access,
    e.ev,
    WebhooksEvents.eventFacts(e.ev),
    e.w,
  );
  const sender = senderOf(payload);
  return {
    payload,
    sender,
    about: aboutOf(e.w, payload, isDraft(e.ev)),
    // What it writes may be anyone's to read: pushhooks-about.ts, `member`.
    mod: modOf(
      nameOf(e.w),
      payload,
      e.ev.subject.kind === "member" ? null : sender,
      landed,
    ),
  };
}

/** Which of `hooks` run on the push, and which couldn't see all of it. */
function coveredBy(
  mod: Mod,
  hooks: readonly number[],
  changed: Changed | null,
): { readonly run: number[]; readonly cut: number[] } {
  const cut = hooks.filter(
    (i) => changed?.cut.includes(i) === true && mod.hooks[i]?.partial !== true,
  );
  return {
    cut,
    run: hooks.filter(
      (i) =>
        !cut.includes(i) &&
        (changed === null ||
          (mod.hooks[i]?.paths ?? null) === null ||
          changed.changes.some((c) => c.m.includes(i))),
    ),
  };
}

const CUT =
  "couldn't see all of this push (over 1,000 changed paths, or too large a tree); set partial: true to see part of it";

/**
 * What `hooks` are given of the event: for a push that one with `work` hears, the logins (1), and for a
 * release that's out, the issues its commits name (≤ 3).
 */
async function inputOf(
  context: Repo.Context,
  mod: Mod,
  hooks: readonly number[],
  e: Happening,
  facts: Facts,
  moved: Moved | null,
  changed: Changed | null,
): Promise<LeafInput> {
  return {
    event: nameOf(e.w),
    key: facts.about.key.slice(0, KEY_CHARS),
    payload: {
      ...facts.payload,
      ...(moved === null ? {} : { pulls: pullsOf(context, moved.ref) }),
      ...(nameOf(e.w) === "release.published"
        ? await releasedIssues(context, facts.payload)
        : {}),
    },
    changed,
    work:
      moved === null || changed === null
        ? undefined
        : await workOf(context, mod, hooks, moved, changed, e.by),
  };
}

/** Why it happened, as a run about no ref update records it. */
const causeOf = (
  e: Happening,
  sender: string,
  about: About | null,
): RunCause => ({
  event: nameOf(e.w),
  subject: about?.subject ?? {
    type: e.ev.subject.kind,
    id: e.ev.subject.id,
  },
  by: { accountId: e.by.accountId, login: sender },
});

/** What the event's runs' asks are judged by and say of themselves. */
function afterEvent(
  context: Repo.Context,
  e: Happening,
  facts: Facts,
  moved: Moved | null,
  act: Acts.Id,
  standing: Events.Standing,
  landing: Acts.Id,
): After {
  const { about, sender } = facts;
  return {
    standing,
    sender,
    cause:
      moved === null
        ? causeOf(e, sender, about)
        : {
            event: nameOf(e.w),
            subject: { type: "ref", id: moved.ref },
            by: { accountId: e.by.accountId, login: sender },
          },
    // A push: it came in commits, whose author lines name anyone.
    brought: moved !== null,
    landing,
    by: act,
    url: `/repos/${String(context.entity.repoId)}${about.path}`,
    credit: about.credit,
    mod: facts.mod,
    // Whoever began a build is the one who wants to hear how it went.
    quiet: about.build !== null && e.w.event !== "status" ? null : sender,
    build: about.build,
  };
}

/** Whether what a `standing` does is heard by `h`. */
const hears = (standing: Events.Standing, h: RegisteredHook): boolean =>
  standing === "writer" || standing === "limited" || h.from === "anyone";

/**
 * One hook's run on an event, from the queue (pushhooks-runs.ts): what it sees now, judged again by the
 * file there is now. The event's body (3), a push's changed paths (1) and the other work's
 * pushers' logins (1). Throws when one fails.
 */
async function prepareEvent(
  access: Repo.ContextAccess,
  mod: Mod,
  now: PushHooksRuns.Now,
  of: Extract<PushHooksRuns.RunOf, { kind: "event" }>,
): Promise<PushHooksRuns.Prepared> {
  const { context } = access;
  const { i, hook, landed } = now;
  const e = eventAt(context, of);
  if (e === null) return { why: "what set it off is no longer kept" };
  const moved = e.w.event === "push" ? movedBy(e.ev) : null;
  const standing = EventsSql.standingOf(context.sql, of);
  if (
    !PushHooksJudge.hearers(mod, nameOf(e.w), moved?.ref ?? null).includes(i) ||
    !hears(standing, hook)
  )
    return {
      why: "its file has changed since, and this hook doesn't hear of it now",
    };
  const hidden = hiddenFrom(e.ev, mod);
  if (hidden !== null) return { why: hidden };
  const facts = await factsOf(access, e, landed);
  const changed =
    moved === null ? null : await changesOf(context, mod, [i], moved);
  const { run, cut } = coveredBy(mod, [i], changed);
  if (cut.length > 0) return { why: CUT };
  if (run.length === 0)
    return {
      why: "its file has changed since, and this hook doesn't cover it now",
    };
  return {
    input: sandboxInput(
      run,
      await inputOf(context, mod, run, e, facts, moved, changed),
    ),
    after: afterEvent(
      context,
      e,
      facts,
      moved,
      of.act,
      standing,
      landed.act.id,
    ),
  };
}

/** pushhooks/event: never lets a throw out. */
async function receiveEvent(
  access: Repo.ContextAccess,
  m: EventMessage,
): Promise<void> {
  const { context } = access;
  const { sql } = context;
  const e = eventAt(context, m);
  const mod = PushHooksSql.selectMod(sql, m.file);
  const code = PushHooksSql.selectCode(sql, m.file);
  if (e === null || mod === null || code === null) return;
  const { bundle } = mod;
  const name = nameOf(e.w);
  if (!isHookEvent(name)) return;
  const moved = e.w.event === "push" ? movedBy(e.ev) : null;
  const matched = PushHooksJudge.hearers(mod, name, moved?.ref ?? null);
  const hookOf = (i: number): string => mod.hooks[i]?.name ?? `#${String(i)}`;
  // Said once, not at each thing a stranger does: it would push every other run out.
  const skip = (is: readonly number[], why: string): CheckedReaction[] => {
    if (is.length === 0) return [];
    const last = PushHooksSql.selectLastOutcomes(sql);
    return is
      .filter((i) => last.get(hookOf(i)) !== "skipped")
      .map((i) => nothing(hookOf(i), "skipped", `${why} (said once)`));
  };
  const standing = EventsSql.standingOf(sql, m);
  const hooks = matched.filter((i) => {
    const h = mod.hooks[i];
    return h !== undefined && hears(standing, h);
  });
  const deaf = matched.filter((i) => !hooks.includes(i));
  if (hooks.length === 0 && skip(deaf, "").length === 0) return;
  const landed = PushHooksSql.selectLanding(sql, m.file);
  const landing = landed?.act.id ?? Acts.NOBODY;
  let facts: Facts | null = null;
  let runs: CheckedReaction[];
  try {
    facts = await factsOf(access, e, landed);
    const { sender, about } = facts;
    const stranger = skip(
      deaf,
      e.ev.subject.kind === "member"
        ? `a collaborator's change is heard only by a hook that hears anyone: add from: "anyone"`
        : about.build === null
          ? `${sender} can't write here, so this hook didn't hear of it: add from: "anyone" to hear of what anyone does`
          : `this build runs code from someone who can't write here, so this hook didn't hear of it: add from: "anyone" to hear of anyone's`,
    );
    const hidden = hiddenFrom(e.ev, mod);
    if (hidden !== null) runs = [...stranger, ...skip(hooks, hidden)];
    else {
      const changed =
        moved === null ? null : await changesOf(context, mod, hooks, moved);
      const { run, cut } = coveredBy(mod, hooks, changed);
      // One that may call out runs by itself (pushhooks-runs.ts); the rest here, together.
      const own = run.filter((i) => mod.hooks[i]?.fetch !== undefined);
      const here = run.filter((i) => !own.includes(i));
      runs = [
        ...stranger,
        ...cut.map((i) => nothing(hookOf(i), "cut", CUT)),
        ...own.map((i) => waiting(hookOf(i))),
        ...(here.length === 0
          ? []
          : await react(
              context,
              mod,
              code,
              here,
              await inputOf(context, mod, here, e, facts, moved, changed),
            )),
      ];
    }
  } catch (error) {
    if (m.attempt < TRIES) {
      again(context, m);
      return;
    }
    runs = hooks.map((i) =>
      nothing(
        hookOf(i),
        "threw",
        `failed after ${String(TRIES)} tries: ${messageOf(error)}`,
      ),
    );
  }
  const now = Date.now();
  const sender = facts?.sender ?? `account ${String(e.by.accountId)}`;
  const of: Pick<Run, "ref" | "old" | "new" | "event" | "draft" | "cause"> =
    moved !== null
      ? { ...moved, event: "push" }
      : {
          ...NO_MOVE,
          event: name,
          draft: isWritersOnly(e.ev),
          cause: causeOf(e, sender, facts?.about ?? null),
        };
  const after =
    facts === null
      ? null
      : afterEvent(context, e, facts, moved, m.act, standing, landing);
  context.storage.transactionSync(() => {
    const seqs = PushHooksSql.insertRuns(
      sql,
      sender,
      runs.map((r) => ({ ...of, ...r, bundle })),
      now,
    );
    const queued: PushHooksRuns.RunMessage[] = [];
    for (const [i, r] of runs.entries()) {
      const run = seqs[i];
      if (run === undefined) continue;
      if (r.outcome === "running")
        queued.push({
          kind: "mod-run",
          repoId: context.entity.repoId,
          run,
          hook: r.hook,
          of: {
            kind: "event",
            seq: m.seq,
            event: m.event,
            action: m.action,
            act: m.act,
            foreign: m.foreign,
          },
        });
      else if (after !== null)
        carryOut(
          context,
          run,
          {
            name: r.hook,
            start: mod.hooks.find((h) => h.name === r.hook)?.start,
          },
          r.effects,
          after,
          now,
        );
    }
    PushHooksRuns.queueRuns(sql, queued, now);
    QueueSql.finish(sql);
  });
}

/** A notice's key, at most (hooks/types EFFECT_CAPS.keyChars). */
const KEY_CHARS = 100;

const eventPolicies: Queue.Policies<EventMessage> = {
  "pushhooks/event": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "One mod's hooks' reaction to one event, off the write that made it: the webhook's body for it, a push's changed paths, and the leaf's /event; then each hook's run, with what it asked for queued as its own message. Records a failure on the hook's runs and schedules its own retry; never throws.",
    // A push: the body 3, its changed paths 1, the other work's pushers' logins 1 (a hook with
    // `work: true`, when there's work), the leaf 1.
    cost: 6,
    // At most 64 hooks (MAX_MATCHERS) hear it: each a run, what it asked for and its start queued, and
    // its count; with the event's body, and for `work` the open branches' rows.
    rows: { read: 700, written: 600 },
  },
};

export type { Changed, EventMessage, Facts, Happening, LeafInput, Moved };
export {
  afterEvent,
  changesOf,
  coveredBy,
  CUT,
  eventAt,
  factsOf,
  hears,
  hiddenFrom,
  inputOf,
  movedBy,
  againAt,
  eventPolicies as policies,
  messageOf,
  nothing,
  prepareEvent,
  react,
  readAnswer,
  requestOf,
  sandboxInput,
  waiting,
  receiveEvent,
  TRIES,
};

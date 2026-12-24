// Trying a mod before the repository runs it (docs/using/mods.md, "Try it"; githost#880): what each of a
// a mod's hooks would do about one event, or on its schedule, with nothing done.
//
// The code is the live path's own wherever it can be: the same sandbox, the same body, the same judging of
// who's heard, and the comments and notices carried out by the code that does it for a run, in a transaction that's
// then rolled back, so what refuses a run refuses a trial in the same words. What differs:
// - A hook that calls out reads for real, as the mod, and stops at its first write or outside call
//   (pushhooks-stop.ts, apps/hooks door.ts): githost has no true answer to give it from there on.
// - Its isolates are its own (`try:`), so nothing a tried file leaves in one is met by a run.
// - A hook that judges a push before it goes in is tried on one that went in, or on a branch as it would be pushed,
//   by judge() itself with only this mod; or on files somebody makes up, for which the engine isn't asked. Nobody's push skips it there, an admin's included.
// - A file that isn't on the default branch has nobody who landed it: whoever tries it answers for it, and
//   may be told only what they could find out themselves.
//
// Who may: someone who can write here, on a credential with every permission the file asks for and the
// reading of what the event is about. A hook says what it saw, so a trial would otherwise read it out.
//
// Kept: who tried (an act), and the file's digest for a day, to count new isolates. While a hook that calls
// out runs, its row (pushhooks-calls-sql.ts beginTrial).
//
// Calls, whatever the file or the event: the caller's role 1, the file 1 (and a fork's loan 1), the names of
// `by` 1 and their role 1, /register 1, a branch's base 1, the event's body 3, a push's paths 1 and other work 1,
// /event 1, a push's judging 2, /call 1, notices' readers 2, mentions 2, PICKS starts' names 1 each, and those agents' homes 4. The past: the
// caller's role 1, the file 2, /register 1, everyone's roles 1, and PAST_EVENTS events 6 each, or PAST_JUDGED of 8
// for a file that judges pushes. A page keeps a row of the log whole, so its last can bring one more: a new branch is
// a push and a create (2). So 31.
import {
  hooksService,
  call as leafCall,
  react as leafReact,
  register as leafRegister,
  type HooksService,
} from "@githost/hooks/client";
import {
  CALLS_WALL_MS,
  HOOKS_WALL_MS,
  type HooksAnswer,
} from "@githost/hooks/contract";
import { isModFile, MODS_DIR, nameIn } from "@githost/hooks/types";
import type {
  DoorCall,
  Effect,
  ModsPermissions,
  RegisteredHook,
  Run,
  SandboxEventInput,
  Mod,
} from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import type { HookChanges } from "@githost/engine/contract";
import * as Acts from "../acts/acts.ts";
import * as ActsSql from "../acts/acts-sql.ts";
import { codeGrant } from "../code/code-ops.ts";
import { fileNow } from "../commits/commits-save.ts";
import type * as Events from "../events/events.ts";
import { storageKey } from "../git/git-fetch.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { askingOnce } from "../releases/releases-ops.ts";
import { ACTIONS, type Action } from "../repo/actions.ts";
import { can, decidingClaims, type Answer as CanAnswer } from "../repo/can.ts";
import { mintModClaims } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import {
  aboutOf,
  modLine,
  modOf,
  nameOf,
  senderOf,
} from "./pushhooks-about.ts";
import { NO_MOVE, type After } from "./pushhooks-after.ts";
import * as CallsSql from "./pushhooks-calls-sql.ts";
import { checkReactions, type CheckedReaction } from "./pushhooks-check.ts";
import * as PushHooksEffects from "./pushhooks-effects.ts";
import {
  afterEvent,
  changesOf,
  coveredBy,
  CUT,
  hears,
  hiddenFrom,
  inputOf,
  sandboxInput,
  type Facts,
  type Moved,
} from "./pushhooks-events.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksLanding from "./pushhooks-landing.ts";
import { GOING_MAX } from "./pushhooks-runs.ts";
import {
  afterSchedule,
  bodyOf,
  inputOf as scheduleInput,
} from "./pushhooks-schedule.ts";
import * as PushHooksSecrets from "./pushhooks-secrets.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import * as PushHooksStart from "./pushhooks-start.ts";
import * as PushHooksStartable from "./pushhooks-startable.ts";
import {
  eventFor,
  isObject,
  parseOn,
  pastEvent,
  pastPage,
  readsOfAll,
  wholeRef,
  type FilesAsk,
  type Heading,
  type PastAsk,
  type Tried,
  type TryOn,
} from "./pushhooks-try-event.ts";
import * as PushHooksWrite from "./pushhooks-write.ts";
import {
  TRIED_PER_DAY,
  type Landing,
  type PastTrial,
  type Trial,
  type TriedHook,
} from "./pushhooks.ts";

/** `POST /push-hooks/try`'s body. */
interface TryAsk {
  /** The mod's file, by its name in MODS_DIR. With `code`, what it would be called; else which to try. */
  readonly file?: string | undefined;
  /** Its source; or `ref`, a branch to read it on; neither: the one registered here. */
  readonly code?: string | undefined;
  readonly ref?: string | undefined;
  /** Only this hook, by its name in the file. */
  readonly hook?: string | undefined;
  readonly on: TryOn;
}

/** A mod, at most, as the engine reads one that's pushed (pushhooks.rs MOD_MAX). */
const FILE_BYTES = 128 * 1024;
/** Starts whose agent the event picks, named in one trial at most: a directory call each. */
const PICKS = 3;
/** What a file that hasn't a name yet is called. */
const UNNAMED = "new.ts";

const refuse = (status: number, type: string, message: string): never => {
  throw new HttpError({ status, type, message });
};
const invalid = (message: string): never => refuse(422, "validation", message);

function parseTry(v: unknown): TryAsk {
  if (typeof v !== "object" || v === null || Array.isArray(v))
    return invalid("the body is an object: {file, code or ref, on}");
  const { file, code, ref, hook, on }: Record<string, unknown> = { ...v };
  if (file !== undefined && (typeof file !== "string" || !isModFile(file)))
    return invalid(
      `file: a mod's name in ${MODS_DIR}/, as "triage.ts", and not its path`,
    );
  if (code !== undefined && (typeof code !== "string" || code === ""))
    return invalid("code: the file's text");
  if (ref !== undefined && (typeof ref !== "string" || ref === ""))
    return invalid("ref: a branch of this repository");
  if (code !== undefined && ref !== undefined)
    return invalid("code or ref, not both");
  if (
    typeof code === "string" &&
    new TextEncoder().encode(code).length > FILE_BYTES
  )
    return invalid(`code is over ${String(FILE_BYTES / 1024)} KiB`);
  if (hook !== undefined && typeof hook !== "string")
    return invalid("hook: a hook's name");
  return { file, code, ref, hook, on: parseOn(on) };
}

// ---- the file ----

interface TryFile {
  readonly from: Trial["file"]["from"];
  readonly mod: Mod;
  readonly code: string;
}

const hex = async (s: string): Promise<string> =>
  [
    ...new Uint8Array(
      await crypto.subtle.digest("SHA-256", new TextEncoder().encode(s)),
    ),
  ]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** The mod in `file` on `ref`, a branch: the engine 1, and a fork's packs 1. */
async function sourceAt(
  context: Repo.Context,
  forId: number,
  ref: string,
  file: string,
): Promise<string> {
  const path = `${MODS_DIR}/${file}`;
  const name = ref.startsWith("refs/") ? ref : "refs/heads/" + ref;
  const commit = name.startsWith("refs/heads/")
    ? RefsSql.select(context.sql, name)?.oid
    : undefined;
  if (commit === undefined)
    return invalid(`ref: there's no branch ${ref.slice(0, 200)} here`);
  const got = await fileNow(
    context,
    await codeGrant(context, forId),
    commit,
    path,
  );
  // A push of it to the default branch is refused too (pushhooks.rs twice_in).
  if (got?.twice !== undefined) {
    const { folder, name: listed } = got.twice;
    return invalid(
      `${folder === "" ? "the root folder" : folder} lists ${listed} twice on ${ref.slice(0, 200)}, so githost can't tell which one to try. Check that .githost/ in your checkout of that branch holds what you want, then run: git rm -r --cached .githost && git add .githost && git commit --allow-empty -m "List each file in .githost once", and push again`,
    );
  }
  return got === null
    ? invalid(`ref: there's no ${path} on ${ref.slice(0, 200)}`)
    : (got.content ?? invalid(`${path} isn't text, or is too large to read`));
}

/** The file to try, registered in an isolate of its own as a push of it would be. */
async function fileOf(
  context: Repo.Context,
  leaf: HooksService,
  key: string,
  ask: TryAsk,
  forId: number,
  count: (digest: string) => void,
): Promise<TryFile> {
  if (ask.code === undefined && ask.ref === undefined) {
    const mods = PushHooksSql.selectMods(context.sql);
    const mod =
      ask.file === undefined
        ? mods.length === 1
          ? mods[0]
          : undefined
        : mods.find((m) => m.file === ask.file);
    const code =
      mod === undefined ? null : PushHooksSql.selectCode(context.sql, mod.file);
    if (mod === undefined || code === null)
      return invalid(
        mods.length === 0
          ? "this repository runs no mods yet: send a file's text as code, or name a branch that has one as ref"
          : `file: say which to try, one of ${mods.map((m) => m.file).join(", ")}`,
      );
    count(await hex(code));
    return { from: "registered", mod, code };
  }
  const file = ask.file ?? UNNAMED;
  if (ask.ref !== undefined && ask.file === undefined)
    return invalid(`file: say which to try on ${ask.ref.slice(0, 200)}`);
  const source =
    ask.code ?? (await sourceAt(context, forId, ask.ref ?? "", file));
  const stripped = (await import("./pushhooks-strip.ts")).strip(source, file);
  if ("error" in stripped) return invalid(stripped.error);
  const { code } = stripped;
  const bundle = await hex(code);
  count(bundle);
  const [got] = await leafRegister(leaf, {
    key,
    mods: [{ file, bundle, code }],
  });
  const mod = PushHooksJudge.modOf(file, bundle, got);
  if (typeof mod === "string") return invalid(mod);
  const over = PushHooksJudge.tooMany([mod]);
  if (over !== null) return invalid(over);
  return { from: ask.code === undefined ? "ref" : "code", mod, code };
}

// ---- who may ask ----

/** What a file's permissions take of whoever tries it. */
const GIVES: Readonly<
  Record<keyof ModsPermissions, Readonly<Record<"read" | "write", Action>>>
> = {
  contents: { read: "contents:read", write: "contents:write" },
  issues: { read: "issues:read", write: "issues:write" },
  pull_requests: { read: "pulls:read", write: "pulls:write" },
};
const PERMISSIONS = ["contents", "issues", "pull_requests"] as const;

/** Refuses whoever's credential hasn't each of `actions`, saying what it was needed for. */
async function mayAll(
  access: Repo.ContextAccess,
  actions: readonly Action[],
  why: string,
): Promise<void> {
  for (const action of actions)
    try {
      await can(access, action);
    } catch (error) {
      if (error instanceof HttpError && error.status === 403)
        refuse(
          403,
          "forbidden",
          `${why} ${ACTIONS[action].does}, and you can't`,
        );
      throw error;
    }
}

// ---- which hooks run ----

/** A hook to run, or why it isn't. */
type Chosen = { readonly i: number; readonly why: string | null };

/** Why `h` doesn't hear `t`, before what a push changed is known; null: it does. */
function deafTo(
  mod: Mod,
  h: RegisteredHook,
  i: number,
  t: Heading,
  sender: string,
  isPublic: boolean,
): string | null {
  const name = nameOf(t.w);
  const ref = t.moved?.ref ?? null;
  if (h.event === "pre-receive") {
    if (ref === null)
      return `it judges pushes, and this is ${name}: try it on {"event": "push"}`;
    return whyNotJudged(h, ref, isPublic);
  }
  if (h.event === "schedule")
    return 'it runs on its schedule: try it on {"schedule": true}';
  if (!PushHooksJudge.hearers(mod, name, null).includes(i))
    return `it hears ${h.event}, and this is ${name}`;
  if (!PushHooksJudge.hearers(mod, name, ref).includes(i))
    return `it covers ${(h.ref ?? []).join(", ")}, and this moved ${ref ?? ""}`;
  if (!hears(t.standing, h))
    return `${sender} can't write here, or this runs code from somebody who can't: add from: "anyone" to hear of what anyone does`;
  return hiddenFrom(t.ev, mod);
}

/** Why `h`, which judges pushes, isn't asked about one to `ref`; null: it is. */
function whyNotJudged(
  h: RegisteredHook,
  ref: string,
  isPublic: boolean,
): string | null {
  if (!PushHooksJudge.judged(ref, isPublic))
    return `githost asks no mod about a push to ${ref}`;
  return h.ref === null || h.ref.some((p) => PushHooksJudge.refMatches(p, ref))
    ? null
    : `it covers ${h.ref.join(", ")}, and this moved ${ref}`;
}

/** Keeps `chosen` to what one trial runs: `only`, and one hook that calls out. */
function atOnce(
  mod: Mod,
  chosen: readonly Chosen[],
  only: string | undefined,
): Chosen[] {
  let calling = false;
  return chosen.map(({ i, why }) => {
    const h = mod.hooks[i];
    if (why !== null || h === undefined) return { i, why };
    if (only !== undefined && nameIn(h.name) !== only)
      return { i, why: `you asked for ${only} alone` };
    if (h.fetch === undefined) return { i, why };
    if (calling)
      return {
        i,
        why: `it calls out, and a trial runs one such hook: ask for it by name, as "hook": ${JSON.stringify(nameIn(h.name))}`,
      };
    calling = true;
    return { i, why };
  });
}

// ---- running them ----

interface Ran {
  readonly i: number;
  readonly reaction: CheckedReaction;
  readonly logs: readonly string[];
  readonly calls: readonly DoorCall[];
}

/** What the leaf answered of `hooks`, checked as a run's is. */
function read(
  mod: Mod,
  hooks: readonly number[],
  answer: HooksAnswer,
  wallMs: number,
  trial: boolean,
): Ran[] {
  const names = hooks.map((i) => mod.hooks[i]?.name ?? `#${String(i)}`);
  const checked = answer.ran
    ? checkReactions(answer.result, names.map(nameIn), wallMs, trial)
    : {
        logs: [],
        runs: names.map((hook): CheckedReaction => ({
          hook,
          outcome: answer.why === "timeout" ? "timeout" : "threw",
          message: answer.message,
          ms: answer.ms,
          effects: [],
        })),
      };
  return checked.runs.map((r, at) => ({
    i: hooks[at] ?? -1,
    reaction: { ...r, hook: names[at] ?? r.hook, ms: answer.ms },
    logs: checked.logs.flatMap((l) => {
      const said = `${nameIn(names[at] ?? r.hook)}: `;
      return l.startsWith(said) ? [l.slice(said.length)] : [];
    }),
    calls: answer.calls ?? [],
  }));
}

/** What the running of a trial's hooks needs, beside what they hear. */
interface Bench {
  readonly access: Repo.ContextAccess;
  readonly leaf: HooksService;
  readonly key: string;
  readonly file: TryFile;
  readonly landed: Landing & { readonly act: Acts.Val };
}

/** Run one hook that calls out, as the mod, to its first call that isn't a read. */
async function callOut(
  b: Bench,
  i: number,
  h: RegisteredHook,
  input: SandboxEventInput,
  line: string,
): Promise<Ran[]> {
  const { context } = b.access;
  const { sql } = context;
  const { mod, code } = b.file;
  const run = context.storage.transactionSync(() => {
    const now = Date.now();
    if (CallsSql.countSince(sql, now - 2 * CALLS_WALL_MS, true) >= GOING_MAX)
      return refuse(
        429,
        "rate-limited",
        `${String(GOING_MAX)} trials that call out are going here already: ask again when one has ended`,
      );
    return CallsSql.beginTrial(
      sql,
      { hook: h.name, landing: b.landed.act.id, cause: null, line },
      // As a run's: a file that declares nothing lets its hooks call for nothing (can.ts canModCall).
      mod.permissions ?? {},
      now,
    );
  });
  try {
    // Names and where they may go, so what a hook gets wrong about one is said; never a value.
    const secrets = PushHooksSecrets.selectGrants(sql)
      .filter((g) => g.mods.includes(mod.file))
      .map((g) => ({
        name: g.name,
        origins: g.origins,
        value: `not-opened-${crypto.randomUUID()}`,
      }));
    const answer = await leafCall(b.leaf, {
      key: b.key,
      file: mod.file,
      bundle: mod.bundle,
      code,
      input,
      seal: await mintModClaims(context.env.SERVICE_KEYS, {
        repoId: context.entity.repoId,
        run,
        attempt: 1,
      }),
      to: h.fetch ?? [],
      secrets,
      trial: true,
    });
    return read(mod, [i], answer, CALLS_WALL_MS, true);
  } finally {
    context.storage.transactionSync(() => {
      CallsSql.end(sql, run);
    });
  }
}

/** Run `hooks`: those that call nowhere together, and the one that calls out by itself. */
async function runAll(
  b: Bench,
  hooks: readonly number[],
  input: (hooks: readonly number[]) => Promise<SandboxEventInput>,
  credit: After["mod"],
): Promise<Ran[]> {
  const { mod, code } = b.file;
  const own = hooks.filter((i) => mod.hooks[i]?.fetch !== undefined);
  const here = hooks.filter((i) => !own.includes(i));
  const ran: Ran[] = [];
  if (here.length > 0)
    ran.push(
      ...read(
        mod,
        here,
        await leafReact(b.leaf, {
          key: b.key,
          file: mod.file,
          bundle: mod.bundle,
          code,
          input: await input(here),
        }),
        HOOKS_WALL_MS,
        false,
      ),
    );
  for (const i of own) {
    const h = mod.hooks[i];
    if (h !== undefined)
      ran.push(
        ...(await callOut(b, i, h, await input([i]), modLine(credit, h.name))),
      );
  }
  return ran;
}

// ---- judging a push ----

/** A hook's answer with nothing in it: what one that didn't run shows. */
const nothingOf = (hook: string, event: string): TriedHook => ({
  hook,
  event,
  ran: false,
  why: null,
  outcome: null,
  message: null,
  logs: [],
  ms: 0,
  comments: [],
  notices: [],
  start: null,
  calls: [],
});

/** A push of the past whose commits aren't stored here any longer, as one replaced by force: nothing can judge it now. */
class PushGone extends Error {}

/** A ref no push that's judged moves. */
const NO_REF = "refs/none";

/**
 * What those of `asked` that judge pushes say of this one, by the code that judges a real one (judge()): only they
 * run, no file is registered, and nobody's push is let past them. Those whose `paths` it misses aren't in the answer.
 * The engine 1, the leaf 1.
 */
async function judged(
  b: Bench,
  asked: readonly number[],
  t: Pick<Tried, "moved" | "body" | "past">,
): Promise<ReadonlyMap<number, TriedHook>> {
  const { moved } = t;
  if (asked.length === 0 || moved === null) return new Map();
  const mods = [onlyJudges(b.file.mod, asked)];
  const answer = await PushHooksWrite.engineAnswer(
    b.access,
    { ...moved, packs: [] },
    mods,
    true,
  );
  if (typeof answer === "string") {
    if (t.past) throw new Error(`githost couldn't read the push (${answer})`);
    return invalid(`on: githost couldn't read this push (${answer})`);
  }
  if (answer.refs?.some((r) => r.gone === true) === true) throw new PushGone();
  return verdictOf(b, asked, moved, pusherOf(t.body), answer.refs);
}

/** `mod` with only its hooks in `asked` judging anything. */
const onlyJudges = (mod: Mod, asked: readonly number[]): Mod => ({
  ...mod,
  hooks: mod.hooks.map((h, i) =>
    h.event !== "pre-receive" || asked.includes(i)
      ? h
      : { ...h, ref: [NO_REF] },
  ),
});

/** What the hooks in `asked` say of a push that `changes` what it does. The leaf 1. */
async function verdictOf(
  b: Bench,
  asked: readonly number[],
  moved: Moved,
  pusher: { readonly name: string; readonly kind: string },
  changes: HookChanges["refs"],
): Promise<ReadonlyMap<number, TriedHook>> {
  const { context } = b.access;
  const { mod, code } = b.file;
  const { runs, lines } = await PushHooksJudge.judge({
    leaf: { hooks: b.leaf, key: b.key, now: Date.now() },
    mods: [onlyJudges(mod, asked)],
    codes: { [mod.file]: code },
    engine: PushHooksJudge.engineHooksOf({ refs: changes }),
    updates: [moved],
    pusher,
    admin: false,
    skip: false,
    isPublic: context.entity.visibility === "public",
    registering: PushHooksSql.selectRegistering(context.sql, Date.now()),
  });
  return new Map(
    asked.flatMap((i) => {
      const h = mod.hooks[i];
      const run = runs.find((r) => r.hook === h?.name);
      if (h === undefined || run === undefined) return [];
      const name = nameIn(h.name);
      const said = `${mod.file}: ${name}: `;
      return [
        [
          i,
          {
            ...nothingOf(name, h.event),
            ran: true,
            outcome: run.outcome,
            message: run.message,
            logs: lines.flatMap((l) =>
              l.startsWith(said) ? [l.slice(said.length)] : [],
            ),
            ms: run.ms,
          },
        ] as const,
      ];
    }),
  );
}

/** Who pushed, as a hook that judges the push is told. */
function pusherOf(body: Readonly<Record<string, unknown>>): {
  readonly name: string;
  readonly kind: string;
} {
  const { provenance } = body;
  const by = isObject(provenance) ? provenance["pushed_by"] : undefined;
  return {
    name: senderOf(body),
    kind: isObject(by) && by["kind"] === "agent" ? "agent" : "user",
  };
}

// ---- what they'd have done ----

/** Run `fn` in a transaction and undo all it wrote, whatever it answers. */
function undone<T>(storage: Repo.Context["storage"], fn: () => T): T {
  const undo = new Error("a trial's writes are undone");
  let got: { readonly value: T } | undefined;
  try {
    storage.transactionSync(() => {
      got = { value: fn() };
      throw undo;
    });
  } catch (error) {
    if (error !== undo) throw error;
  }
  if (got === undefined) throw new Error("the trial's transaction ran nothing");
  return got.value;
}

type Own = PushHooksEffects.OwnEffect;
const ownOf = (r: Ran): Own[] =>
  r.reaction.effects.filter((e): e is Own => e.kind !== "start");

/** What `x` asked to start, and whether it would now, for whoever asks. */
async function startOf(
  b: Bench,
  ran: readonly Ran[],
  after: (i: number) => After,
  brief: boolean,
): Promise<ReadonlyMap<number, NonNullable<TriedHook["start"]>>> {
  const { context } = b.access;
  const out = new Map<number, NonNullable<TriedHook["start"]>>();
  /** Those nothing here refuses: whom each is of, for the agents' own homes to answer. */
  const named: { i: number; name: string; start: string }[] = [];
  let picks = 0;
  for (const { i, reaction } of ran) {
    const e = reaction.effects.find(
      (x): x is Extract<Effect, { kind: "start" }> => x.kind === "start",
    );
    const h = b.file.mod.hooks[i];
    if (e === undefined || h === undefined) continue;
    const asked = { goal: e.goal, message: e.message };
    const fixed = typeof h.start === "string" ? h.start : null;
    const set = (agent: string | null, why: string | null, checked: boolean) =>
      out.set(i, { ...asked, agent, refused: why, checked });
    const got = PushHooksStart.startOf(
      context,
      {
        hook: nameIn(h.name),
        start: h.start,
        agent: e.agent,
        goal: e.goal,
        message: e.message,
      },
      after(i),
      Date.now(),
    );
    if ("why" in got) {
      set(fixed, got.why, true);
      continue;
    }
    let agent = fixed;
    if (brief) {
      set(agent, null, false);
      continue;
    }
    if (agent === null) {
      if (++picks > PICKS) {
        set(null, null, false);
        continue;
      }
      const whom = await PushHooksStart.whomOf(context, got.start);
      if ("why" in whom) {
        set(null, whom.why, true);
        continue;
      }
      agent = whom.agent;
    }
    set(agent, null, false);
    named.push({ i, name: h.name, start: agent });
  }
  if (named.length === 0) return out;
  const states = await PushHooksStartable.startsOf(
    context,
    [{ mods: [{ hooks: named }], landing: b.landed.act }],
    PushHooksStartable.readerOf(b.access),
  );
  for (const [at, { i }] of named.entries()) {
    const was = out.get(i);
    const state = states[at];
    if (was !== undefined && state !== undefined)
      out.set(i, { ...was, refused: state.problem, checked: state.checked });
  }
  return out;
}

/** Each run with what it asked for as it would have come out. `of`: what its run would record. */
async function followed(
  b: Bench,
  ran: readonly Ran[],
  after: (i: number, by: Acts.Id | null) => After,
  of: Pick<Run, "ref" | "old" | "new" | "event" | "draft" | "cause">,
  by: Repo.Actor | null,
  /** One of many events: nobody it names is looked up, so who'd hear isn't known. No calls. */
  brief = false,
): Promise<ReadonlyMap<number, TriedHook>> {
  const { context } = b.access;
  const { sql } = context;
  const { mod } = b.file;
  const quiet = ran[0] === undefined ? null : after(ran[0].i, null).quiet;
  const all = ran.flatMap(ownOf);
  const wanted = PushHooksEffects.wantedBy({ effects: all, quiet });
  const looked = brief ? [] : wanted.slice(0, PushHooksEffects.ROLES_PAGE);
  const readers = await PushHooksEffects.readersOf(context, looked);
  const mentions = await PushHooksEffects.mentionsIn(context, brief ? [] : all);
  const starts = await startOf(b, ran, (i) => after(i, null), brief);
  const out = new Map<number, TriedHook>();
  let from = 0;
  for (const r of ran) {
    const { i, reaction } = r;
    const effects = ownOf(r);
    const base = from;
    from += effects.length;
    const a = after(i, null);
    const writers = await PushHooksEffects.writersOf(
      b.access,
      { hook: reaction.hook, landing: b.landed.act.id, by: null },
      mod,
    );
    const applied = undone(context.storage, () => {
      const now = Date.now();
      const act =
        by === null
          ? null
          : ActsSql.put(sql, { ...Acts.nobody, ...by, login: a.sender });
      const [run = 0] = PushHooksSql.insertRuns(
        sql,
        a.sender,
        [{ ...of, ...reaction, bundle: mod.bundle }],
        now,
      );
      const { url, credit, mod: line, landing } = after(i, act);
      return PushHooksEffects.apply(
        b.access,
        {
          run,
          hook: reaction.hook,
          effects,
          url,
          credit,
          mod: line,
          landing,
          quiet: a.quiet,
          by: act,
        },
        {
          readers,
          writers,
          mentions: new Map(
            effects.flatMap((_, at) => {
              const m = mentions.get(base + at);
              return m === undefined ? [] : [[at, m] as const];
            }),
          ),
        },
        now,
      );
    });
    const said = [
      reaction.message,
      applied.unwoken.length === 0
        ? null
        : `wouldn't wake ${applied.unwoken.join(", ")}: a hook here has woken as many agents as it may this hour`,
    ].filter((m) => m !== null);
    out.set(i, {
      hook: nameIn(reaction.hook),
      event: mod.hooks[i]?.event ?? "",
      ran: true,
      why: null,
      outcome: reaction.outcome,
      message: said.length === 0 ? null : said.join("; "),
      logs: r.logs,
      ms: reaction.ms,
      comments: effects.flatMap((e, at) =>
        e.kind === "comment"
          ? [
              {
                on: e.on,
                body: PushHooksEffects.signedBody(
                  { mod: a.mod, hook: reaction.hook },
                  e.body,
                ),
                refused: applied.refused.get(at) ?? null,
              },
            ]
          : [],
      ),
      notices: effects.flatMap((e) => {
        if (e.kind !== "notify") return [];
        const low = (l: string): string => l.toLowerCase();
        return [
          {
            to: e.to,
            text: e.text,
            key: e.key,
            unheard: e.to.filter(
              (l) =>
                low(l) === quiet?.toLowerCase() ||
                (looked.includes(low(l)) && !readers.has(low(l))),
            ),
            unchecked: e.to.filter(
              (l) => wanted.includes(low(l)) && !looked.includes(low(l)),
            ),
          },
        ];
      }),
      start: starts.get(i) ?? null,
      calls: r.calls,
    });
  }
  return out;
}

/** Every hook of the file in its order: those that ran as `did` has them, the rest with why not. */
const inOrder = (
  mod: Mod,
  chosen: readonly Chosen[],
  did: ReadonlyMap<number, TriedHook>,
): TriedHook[] =>
  chosen.map(
    ({ i, why }) =>
      did.get(i) ?? {
        ...nothingOf(
          nameIn(mod.hooks[i]?.name ?? `#${String(i)}`),
          mod.hooks[i]?.event ?? "",
        ),
        why,
      },
  );

const toRun = (chosen: readonly Chosen[]): number[] =>
  chosen.flatMap((c) => (c.why === null ? [c.i] : []));

// ---- a schedule ----

async function onSchedule(
  b: Bench,
  only: string | undefined,
): Promise<Pick<Trial, "on" | "payload" | "hooks">> {
  const { context } = b.access;
  const { mod } = b.file;
  const at = Date.now();
  const chosen = atOnce(
    mod,
    mod.hooks.map((h, i) => ({
      i,
      why:
        h.event === "schedule" ? null : `it hears ${h.event}, not a schedule`,
    })),
    only,
  );
  const payload = await bodyOf(context);
  const dueOf = (i: number) => {
    const h = mod.hooks[i];
    return h?.schedule === undefined
      ? []
      : [{ i, hook: h.name, at, schedule: h.schedule, start: h.start }];
  };
  const under = {
    sender: b.landed.act.login ?? "githost",
    landing: b.landed.act.id,
    accountId: b.landed.act.accountId,
    landed: b.landed,
  };
  const after = (i: number): After =>
    afterSchedule(
      context,
      {
        at,
        schedule: mod.hooks[i]?.schedule ?? { every: "day", at: "00:00" },
      },
      under,
      payload,
    );
  const hooks = toRun(chosen);
  const first = hooks.find((i) => mod.hooks[i]?.fetch !== undefined) ?? 0;
  const ran = await runAll(
    b,
    hooks,
    (is) =>
      Promise.resolve(
        sandboxInput(is, scheduleInput(payload, is.flatMap(dueOf))),
      ),
    after(first).mod,
  );
  const did = await followed(
    b,
    ran,
    after,
    { ...NO_MOVE, event: "schedule" },
    null,
  );
  return {
    on: {
      event: "schedule",
      id: null,
      from: "schedule",
      at,
      by: null,
      writes: null,
      number: null,
      title: null,
    },
    payload,
    hooks: inOrder(mod, chosen, did),
  };
}

// ---- an event ----

/** The number and title of the issue or pull request a body is about. */
function subjectOf(
  body: Readonly<Record<string, unknown>>,
): Pick<Trial["on"], "number" | "title"> {
  const s: unknown = body["issue"] ?? body["pull_request"];
  const { number, title }: Record<string, unknown> = isObject(s) ? s : {};
  return {
    number: typeof number === "number" ? number : null,
    title: typeof title === "string" ? title : null,
  };
}

async function onEvent(
  b: Bench,
  t: Tried,
  only: string | undefined,
  brief = false,
): Promise<Pick<Trial, "on" | "payload" | "hooks">> {
  const { context } = b.access;
  const { mod } = b.file;
  const { ev, by, w, moved, standing } = t;
  const isPublic = context.entity.visibility === "public";
  const name = nameOf(w);
  let chosen: Chosen[] = mod.hooks.map((h, i) => ({
    i,
    why: deafTo(mod, h, i, t, senderOf(t.body), isPublic),
  }));
  const judges = (i: number): boolean => mod.hooks[i]?.event === "pre-receive";
  const hearing = toRun(chosen).filter((i) => !judges(i));
  const changed =
    moved === null || hearing.length === 0
      ? null
      : await changesOf(context, mod, hearing, moved).catch((error: unknown) =>
          t.past
            ? Promise.reject(error)
            : invalid(
                "on.payload: githost couldn't read what this push changed; before and after are commits that are here",
              ),
        );
  if (changed?.gone === true) throw new PushGone();
  const { run, cut } = coveredBy(mod, hearing, changed);
  chosen = atOnce(
    mod,
    chosen.map(({ i, why }) => ({
      i,
      why:
        why ??
        (brief ? unfitForMany(mod.hooks[i]) : null) ??
        (cut.includes(i)
          ? CUT
          : run.includes(i) || judges(i)
            ? null
            : missed(mod.hooks[i])),
    })),
    only,
  );
  const sender = senderOf(t.body);
  const e = { ev, by, w };
  const facts: Facts = {
    payload: t.body,
    sender,
    about: aboutOf(w, t.body, hiddenDraft(ev)),
    mod: modOf(
      name,
      t.body,
      ev.subject.kind === "member" ? null : sender,
      b.landed,
    ),
  };
  const after = (_: number, act: Acts.Id | null): After => ({
    ...afterEvent(
      context,
      e,
      facts,
      moved,
      act ?? Acts.NOBODY,
      standing,
      b.landed.act.id,
    ),
    by: act,
  });
  const said = await judged(b, toRun(chosen).filter(judges), t);
  chosen = chosen.map(({ i, why }) => ({
    i,
    why: why ?? (judges(i) && !said.has(i) ? missed(mod.hooks[i]) : null),
  }));
  const ran = await runAll(
    b,
    toRun(chosen).filter((i) => !judges(i)),
    async (is) =>
      sandboxInput(
        is,
        await inputOf(context, mod, is, e, facts, moved, changed),
      ),
    facts.mod,
  );
  const { cause } = after(0, null);
  const did = await followed(
    b,
    ran,
    after,
    moved === null
      ? { ...NO_MOVE, event: name as Run["event"], cause }
      : { ...moved, event: "push" },
    by,
    brief,
  );
  return {
    on: {
      event: name,
      id: t.past ? ev.seq : null,
      from: t.past ? "past" : "made-up",
      at: ev.at,
      by: sender,
      writes: standing === "writer",
      ...subjectOf(t.body),
    },
    payload: t.body,
    hooks: inOrder(mod, chosen, new Map([...did, ...said])),
  };
}

/** A commit nobody has: what a made-up push would leave its branch at. */
const NO_COMMIT = "1".repeat(40);
/** A file's text, at most, that a hook is given (pushhooks.rs SIDE). */
const TEXT_MAX = 512 * 1024;

/**
 * The hooks that judge pushes, on one that adds the files somebody made up. The engine isn't asked: there's no commit,
 * so each file reads as new here, whatever the branch has at its path. The leaf 1.
 */
async function onFiles(
  b: Bench,
  on: FilesAsk,
  pusher: { readonly name: string; readonly kind: string },
  only: string | undefined,
): Promise<Pick<Trial, "on" | "payload" | "hooks">> {
  const { context } = b.access;
  const { mod } = b.file;
  const isPublic = context.entity.visibility === "public";
  const ref = on.ref ?? wholeRef(context.entity.defaultBranch);
  const moved: Moved = {
    ref,
    old: RefsSql.select(context.sql, ref)?.oid ?? ZERO_OID,
    new: NO_COMMIT,
  };
  // The judge numbers the hooks that judge pushes alone, by their place in the file.
  const judges = mod.hooks.flatMap((h, i) =>
    h.event === "pre-receive" ? [{ h, i }] : [],
  );
  const covering = (path: string) =>
    judges.flatMap(({ h }, m) =>
      PushHooksJudge.mayCover(h.paths, [path]) ? [m] : [],
    );
  const changes = on.files.map((f) => {
    const m = covering(f.path);
    const read = m.some((k) => judges[k]?.h.content === true);
    if (read && f.text === undefined && f.size <= TEXT_MAX)
      return invalid(
        `on.files: ${mod.file} reads what's in ${f.path.slice(0, 200)}, so give its text. A size alone does for a file over ${String(TEXT_MAX / 1024)} KiB, whose text no hook is given`,
      );
    return {
      path: f.path,
      status: "A" as const,
      size: f.size,
      m,
      ...(!read
        ? {}
        : f.text === undefined || f.size > TEXT_MAX
          ? { omitted: "size" as const }
          : { new: f.text }),
    };
  });
  const chosen = atOnce(
    mod,
    mod.hooks.map((h, i) => {
      const at = judges.findIndex((j) => j.i === i);
      if (at === -1)
        return {
          i,
          why: `it hears ${h.event}: files that are made up try only what judges a push before it goes in`,
        };
      const why = whyNotJudged(h, ref, isPublic);
      return {
        i,
        why: why ?? (changes.some((c) => c.m.includes(at)) ? null : missed(h)),
      };
    }),
    only,
  );
  const asked = toRun(chosen);
  const did =
    asked.length === 0
      ? new Map<number, TriedHook>()
      : await verdictOf(b, asked, moved, pusher, [
          { ref, changes: changes.filter((c) => c.m.length > 0) },
        ]);
  return {
    on: {
      event: "push",
      id: null,
      from: "made-up",
      at: Date.now(),
      by: pusher.name,
      writes: true,
      number: null,
      title: null,
    },
    payload: {
      event: "pre-receive",
      ...moved,
      pusher,
      truncated: false,
      changes: on.files.map((f) => ({
        path: f.path,
        status: "A",
        size: f.size,
        ...(f.text === undefined ? {} : { new: f.text }),
      })),
    },
    hooks: inOrder(mod, chosen, did),
  };
}

/** Why a hook whose `paths` a push misses didn't run. */
const missed = (h: RegisteredHook | undefined): string =>
  `it covers ${(h?.paths ?? []).join(", ")}, and this push changed none of them`;

/** Why `h` is tried on one event at a time and never on many; null: it needn't be. */
function unfitForMany(h: RegisteredHook | undefined): string | null {
  if (h === undefined) return null;
  if (h.event === "schedule")
    return 'it runs on its schedule: try it on {"schedule": true}';
  return h.fetch === undefined
    ? null
    : 'it calls out: try it on one event, as {"event": …}';
}

/** Events of the past in one request: at most 6 calls each (the body 3, a push's paths and other work 2, the run 1). */
const PAST_EVENTS = 4;
/** The same for a file that judges pushes, whose own calls are 2 more: the engine and the leaf. */
const PAST_JUDGED = 3;

/** Every hook on the next few events of the past that one of them hears. */
async function onPast(
  b: Bench,
  on: PastAsk,
  asker: Repo.Actor,
  only: string | undefined,
  mayRead: (actions: readonly Action[]) => Promise<void>,
): Promise<Omit<PastTrial, "file" | "answers">> {
  const { mod } = b.file;
  const hooks = mod.hooks.map((h) => ({
    hook: nameIn(h.name),
    event: h.event,
    why:
      only !== undefined && nameIn(h.name) !== only
        ? `you asked for ${only} alone`
        : unfitForMany(h),
  }));
  const fit = hooks.flatMap((h, i) => (h.why === null ? [i] : []));
  const judging = fit.some((i) => mod.hooks[i]?.event === "pre-receive");
  await mayRead(
    readsOfAll(
      fit.map((i) => {
        const event = mod.hooks[i]?.event ?? "";
        return event === "pre-receive" ? "push" : event;
      }),
    ),
  );
  const { context } = b.access;
  const isPublic = context.entity.visibility === "public";
  const page = await pastPage(
    context,
    on,
    asker,
    judging ? PAST_JUDGED : PAST_EVENTS,
    (t) =>
      fit.some((i) => {
        const h = mod.hooks[i];
        return h !== undefined && deafTo(mod, h, i, t, "", isPublic) === null;
      }),
  );
  const events: { on: Trial["on"]; hooks: readonly TriedHook[] }[] = [];
  let gone = 0;
  for (const heading of page.events) {
    const t = await pastEvent(b.access, heading);
    if (t === undefined) {
      gone++;
      continue;
    }
    const got = await onEvent(b, t, only, true).catch((error: unknown) => {
      if (error instanceof PushGone) return undefined;
      throw error;
    });
    if (got === undefined) {
      gone++;
      continue;
    }
    const ran = got.hooks.filter((h) => h.ran);
    if (ran.length > 0) events.push({ on: got.on, hooks: ran });
  }
  return { hooks, events, gone, next: page.next, through: page.through };
}

/** A release that was a draft, whose tag a hook's words don't say. */
function hiddenDraft(ev: Events.Val): boolean {
  const was: unknown = ev.payload["was"];
  return (
    ev.subject.kind === "release" && Reflect.get(Object(was), "draft") === true
  );
}

// ---- the trial ----

/** `POST /push-hooks/try`. */
async function tryMod(
  whole: Repo.ContextAccess,
  body: unknown,
): Promise<Trial | PastTrial> {
  const access = askingOnce(whole);
  const { context } = access;
  const answer: CanAnswer = await can(access, "contents:write");
  const kind = decidingClaims(access.claims)?.kind;
  const { accountId, ownerId } = answer.subject;
  if (accountId === null || (kind !== "user" && kind !== "agent"))
    return refuse(403, "forbidden", "a mod is tried by someone signed in");
  const ask = parseTry(body);
  const leaf = context.ports.hooks ?? hooksService(context.env.HooksService);
  const key = `try:${storageKey(context.entity.repoId)}`;
  const file = await fileOf(context, leaf, key, ask, accountId, (digest) => {
    const counted = context.storage.transactionSync(() =>
      PushHooksSql.countTried(context.sql, digest, Date.now()),
    );
    if (!counted)
      refuse(
        429,
        "rate-limited",
        `this repository has tried ${String(TRIED_PER_DAY)} different files today, the most a day; one already tried today can be tried again`,
      );
  });
  const { mod } = file;
  if (
    ask.hook !== undefined &&
    !mod.hooks.some((h) => nameIn(h.name) === ask.hook)
  )
    return invalid(
      `hook: ${mod.file} has no hook called ${ask.hook.slice(0, 100)}; it has ${mod.hooks.map((h) => nameIn(h.name)).join(", ")}`,
    );
  const permissions = PushHooksLanding.permissionsOf(mod);
  await mayAll(
    access,
    PERMISSIONS.flatMap((p) => {
      const level = permissions[p];
      return level === "read" || level === "write" ? [GIVES[p][level]] : [];
    }),
    `${mod.file}'s permissions let its hooks do what trying it takes too:`,
  );
  const stored =
    file.from === "registered"
      ? PushHooksSql.selectLanding(context.sql, mod.file)
      : null;
  const landed =
    stored !== null && stored.act.accountId !== null
      ? stored
      : {
          act: context.storage.transactionSync(() =>
            ActsSql.select(context.sql, ActsSql.put(context.sql, answer.act)),
          ),
          ref: "",
          old: "",
          new: "",
          pull: null,
        };
  const b: Bench = { access, leaf, key, file, landed };
  const mayRead = (actions: readonly Action[]) =>
    mayAll(access, actions, "trying a mod on this event takes");
  const head = {
    file: { name: mod.file, from: file.from, permissions },
    answers: landed.act.login,
  };
  if ("past" in ask.on)
    return {
      ...head,
      ...(await onPast(
        b,
        ask.on.past,
        { accountId, ownerId },
        ask.hook,
        mayRead,
      )),
    };
  if ("files" in ask.on) {
    await mayRead(readsOfAll(["push"]));
    const pusher = { name: answer.act.login ?? "", kind };
    return { ...head, ...(await onFiles(b, ask.on, pusher, ask.hook)) };
  }
  const got =
    "schedule" in ask.on
      ? await onSchedule(b, ask.hook)
      : await onEvent(
          b,
          await eventFor(access, ask.on, { accountId, ownerId }, mayRead),
          ask.hook,
        ).catch((error: unknown) =>
          error instanceof PushGone
            ? invalid(
                "on: this push's commits aren't kept here any longer, so githost can't say what it changed",
              )
            : Promise.reject(error),
        );
  return { ...head, ...got };
}

export { tryMod };

// Push hooks on the Repo's own writes: what a server-side write
// is about to put on a branch (a commit through the contents API, MCP, the web or the record; a
// merge; a sync from upstream; a ref deleted or restored through the API) is judged as a push of it
// would be, by the same judge() over the engine's same change lists (crates/engine api.rs
// push-hooks, or the merge's own answer).
//
// Two halves around the caller's transaction:
// - judgeWrite, before it: none when nothing could match; else one engine call (none when the
//   caller has the engine's answer already, a merge's) and what judge() makes (≤ 1 /register,
//   ≤ 1 /push). A refusal's runs are recorded here, in their own transaction.
// - commitWrite, inside it: the runs, the registration if the update applied, and a 409 if another
//   write changed the registration since judging (the caller's transaction rolls back).
import type * as Acts from "../acts/acts.ts";
import type { HookChanges } from "@githost/engine/contract";
import { hooksService, type HooksService } from "@githost/hooks/client";
import type { Mod } from "@githost/hooks/types";
import { HttpError } from "@githost/lib/http-error";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { subjectOf } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { registrationProblem } from "./pushhooks-check.ts";
import * as PushHooksJudge from "./pushhooks-judge.ts";
import * as PushHooksOps from "./pushhooks-ops.ts";
import * as PushHooksSql from "./pushhooks-sql.ts";
import { type Landing, type ModsWrite, type Verdict } from "./pushhooks.ts";

const GITHOST_DIR = ".githost";

/** One write a route is about to land. */
interface Write {
  readonly ref: string;
  readonly old: string;
  readonly new: string;
  /** The writer is the repository's admin (can()'s role). */
  readonly admin: boolean;
  /** The paths the write changes, when the route knows them all; null: unknown (judged). */
  readonly paths?: readonly string[] | null;
  /**
   * Every pack holding what the write brings, stored and not yet listed, for the engine to read: its own, and one
   * for each file uploaded ahead of a commit (githost#1020). None when all of it is here already.
   */
  readonly packs: readonly string[];
  /** The engine's push-hooks answer, when the call that made the commit carried it (a merge's). */
  readonly given?:
    | (HookChanges & { readonly error?: string | undefined })
    | null;
}

type WriteJudged =
  | { readonly refused: string }
  | { readonly verdict: Verdict | null };

/**
 * Whether a write to `ref` needs judging: a registered hook's ref pattern covers the ref, or it
 * may change `.githost/` on the default branch (which may register hooks). Pure.
 */
function writeJudged(
  mods: readonly Mod[],
  ref: string,
  defaultRef: string,
  paths: readonly string[] | null,
  isPublic: boolean,
): boolean {
  if (!PushHooksJudge.judged(ref, isPublic)) return false;
  if (
    ref === defaultRef &&
    (paths === null ||
      paths.some((p) => p === GITHOST_DIR || p.startsWith(`${GITHOST_DIR}/`)))
  )
    return true;
  return mods.some(
    (m) =>
      // One that fails its checks is judged, so judge() refuses for it (an admin's way out stands).
      registrationProblem(m) !== null ||
      m.hooks.some(
        (h) =>
          h.event === "pre-receive" &&
          (h.ref === null ||
            h.ref.some((p) => PushHooksJudge.refMatches(p, ref))),
      ),
  );
}

/** The leaf as the Domain holds it: its port, or env's binding. */
function leafOf(context: Repo.Context): HooksService {
  return context.ports.hooks ?? hooksService(context.env.HooksService);
}

/** The engine's push-hooks answer for `w`, or why there is none (fail closed). */
async function engineAnswer(
  access: Repo.ContextAccess,
  w: Pick<Write, "ref" | "old" | "new" | "packs">,
  mods: readonly Mod[],
  /** Also what only its commits in between hold, though they're here already: a trial of a push. */
  between = false,
): Promise<HookChanges | string> {
  const { context } = access;
  const headRef = "refs/heads/" + context.entity.defaultBranch;
  const headOid = RefsSql.select(context.sql, headRef)?.oid;
  const spec = PushHooksJudge.specOf(mods);
  const got = await context.ports.engine.code<HookChanges>(
    await grantWith(context, null, "code", w.packs),
    "push-hooks",
    {
      ...(spec === null
        ? {}
        : { spec: encodeURIComponent(JSON.stringify(spec)) }),
      commands: [[w.ref, w.old, w.new]],
      ...(between ? { between } : {}),
      head:
        headOid === undefined || headOid === ZERO_OID
          ? [headRef]
          : [headRef, headOid],
    },
  );
  return got.ok ? got.value : got.message;
}

/** Judge one write, before the caller's transaction. */
async function judgeWrite(
  access: Repo.ContextAccess,
  w: Write,
): Promise<WriteJudged> {
  const { context } = access;
  const now = Date.now();
  const mods = PushHooksSql.selectMods(context.sql);
  const defaultRef = "refs/heads/" + context.entity.defaultBranch;
  const isPublic = context.entity.visibility === "public";
  if (
    w.given == null &&
    !writeJudged(mods, w.ref, defaultRef, w.paths ?? null, isPublic)
  )
    return { verdict: null };
  const failed = (why: string): WriteJudged => ({
    refused: `githost refused ${w.ref}:\n  the hooks couldn't read this change (${why}); try again`,
  });
  if (w.given?.error !== undefined) return failed(w.given.error);
  const answer = w.given ?? (await engineAnswer(access, w, mods));
  if (typeof answer === "string") return failed(answer);
  const subject = subjectOf(access);
  const agent = subject.login ?? "anonymous";
  const verdict = await PushHooksJudge.judge({
    leaf: {
      hooks: leafOf(context),
      key: storageKey(context.entity.repoId),
      now,
    },
    mods,
    codes: PushHooksOps.judgeCodes(context.sql, mods),
    engine: PushHooksJudge.engineHooksOf(answer),
    updates: [{ ref: w.ref, old: w.old, new: w.new }],
    pusher: { name: agent, kind: subject.kind === "agent" ? "agent" : "user" },
    admin: w.admin,
    skip: false,
    isPublic,
    registering: PushHooksSql.selectRegistering(context.sql, now),
  });
  if (!new Map(verdict.refused).has(w.ref)) return { verdict };
  context.storage.transactionSync(() =>
    PushHooksOps.recordVerdict(context.sql, verdict, agent, Date.now()),
  );
  return { refused: verdict.lines.join("\n") };
}

/** What making another branch the default one registers, found before the caller's transaction. */
interface Switch {
  readonly ref: string;
  /** The tips it was read at: the old default branch's, or ZERO_OID; and the new one's. */
  readonly from: string;
  readonly to: string;
  readonly judgedBy: readonly string[];
  readonly write: ModsWrite;
  readonly loaded: number;
}

/**
 * The default branch is about to be `branch`, whose mods then count: registered here as a
 * push of it would be, and refused as one when it doesn't load. The same for a group the merge
 * queue is about to land on it (`at`). Engine 1, the hooks leaf ≤ 1.
 */
async function judgeSwitch(
  access: Repo.ContextAccess,
  branch: string,
  now: number,
  /** The commit it's about to be at (a merge queue's group); absent: its tip. */
  at?: string,
): Promise<Switch | { readonly refused: string }> {
  const { context } = access;
  const { sql } = context;
  const ref = "refs/heads/" + branch;
  const to = at ?? RefsSql.select(sql, ref)?.oid ?? ZERO_OID;
  const from =
    RefsSql.select(sql, "refs/heads/" + context.entity.defaultBranch)?.oid ??
    ZERO_OID;
  const mods = PushHooksSql.selectMods(sql);
  const got = await context.ports.engine.code<HookChanges>(
    await grantWith(context, null, "code", []),
    "push-hooks",
    // As a branch just made, so the answer is its `.githost/` whole, whatever is registered.
    {
      commands: [[ref, ZERO_OID, to]],
      head: at === undefined ? [ref] : [ref, at],
    },
  );
  if (!got.ok)
    return {
      refused: `the hooks on ${branch} couldn't be read (${got.message}); try again`,
    };
  const g = PushHooksJudge.engineHooksOf(got.value)?.githost;
  const made =
    g === undefined
      ? {
          write: { ref, mods: [] },
          loaded: 0,
        }
      : await PushHooksJudge.register(
          {
            hooks: leafOf(context),
            key: storageKey(context.entity.repoId),
            now,
          },
          g,
          mods,
          PushHooksSql.selectRegistering(sql, now),
        );
  if (typeof made === "string")
    return { refused: `${branch}'s mods can't be registered: ${made}` };
  const { write, loaded } = made;
  return {
    ref,
    from,
    to,
    judgedBy: PushHooksJudge.versionOf(mods),
    write,
    loaded,
  };
}

/** The switch's registration, inside the caller's transaction; whoever switched, by `act`, landed it. */
function commitSwitch(
  access: Repo.ContextAccess,
  s: Switch,
  act: Acts.Def,
  now: number,
  /** The pull request whose merge switched it (the queue's). */
  pull: number | null = null,
): void {
  const { sql } = access.context;
  const mods = PushHooksSql.selectMods(sql);
  if (
    (RefsSql.select(sql, s.ref)?.oid ?? ZERO_OID) !== s.to ||
    PushHooksJudge.versionOf(mods).join() !== s.judgedBy.join()
  )
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the branch or the push hooks changed meanwhile; try again",
    });
  if (s.loaded > 0) PushHooksSql.countRegistering(sql, s.loaded, now);
  PushHooksOps.register(
    sql,
    s.write,
    { act, ref: s.ref, old: s.from, new: s.to, pull },
    now,
  );
}

/**
 * The judged write's record, inside the caller's transaction (after RefsOps.apply): its runs, and
 * the registration its update makes. A registration another write changed since judging is a 409, which
 * rolls the caller's transaction back.
 */
function commitWrite(
  access: Repo.ContextAccess,
  verdict: Verdict | null,
  landing: Landing,
  now: number,
  /** The caller tells whoever landed it which starts would be refused (PushHooksOps.register). */
  tells = false,
): void {
  if (verdict === null) return;
  const { sql } = access.context;
  if (!PushHooksOps.judgedByCurrent(sql, verdict))
    throw new HttpError({
      status: 409,
      type: "conflict",
      message: "the repository's push hooks changed meanwhile; try again",
    });
  PushHooksOps.recordVerdict(
    sql,
    verdict,
    landing.act.login ?? "anonymous",
    now,
  );
  PushHooksOps.registerIfApplied(sql, verdict, landing, now, tells);
}

export type { Switch, Write, WriteJudged };
export {
  commitSwitch,
  commitWrite,
  engineAnswer,
  judgeSwitch,
  judgeWrite,
  leafOf,
  writeJudged,
};

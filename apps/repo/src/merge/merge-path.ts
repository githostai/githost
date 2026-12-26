// MergePath: the one merge that PUT /pulls/:n/merge and merge/auto share, so they can't drift.
// In order:
// 1. prepare: the pull, the method the repository allows, the head the caller saw (`sha`), and the
//    gate over the Domain's own rows;
// 2. when the gate's mergeability isn't for this head and base tip, compute it now (merge-compute.ts),
//    and when the caller is path-limited, read the change's paths (one engine dry run);
// 3. the payer's Tenant reserves, and a pack key is held as a receive (so a pack the engine writes
//    and nothing records is garbage when its receive expires);
// 4. the engine merges, writing the result's pack;
// 5. one transaction: the base and head unmoved, the gate again, the base's ref update (RefsOps.apply,
//    the one door), the pack, the settle, and the pull merged (PullsOps.recordMerged).
// A base with no branch is the gate's blocker ("no base branch"), so the engine always merges.
//
// 6. Push hooks: the merged tip is judged as a push of it by the merger,
//    from the change lists the engine's merge answered with; a refusal is 422 `hooks` and its pack
//    goes with the receive. The transaction records the runs (pushhooks-write.ts commitWrite).
//
// Subrequests, a fixed bound: can() 1, the reviewers' roles ≤1 (merge-reviewers.ts), compute ≤3, the
// paths' dry run ≤1, the Tenant's reserve 1, the directory's logins 1, the engine's merge 1, the hooks leaf ≤2 (and the engine's push-hooks ≤1 when
// the merge's answer carried none). ≤12.
import * as Acts from "../acts/acts.ts";
import * as Leaked from "../repo/leaked.ts";
import type { CodeActions, LfsTold } from "@githost/engine/contract";
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import { grantWith } from "../code/code-ops.ts";
import * as DeploymentsSql from "../deployments/deployments-sql.ts";
import * as ForksCopy from "../forks/forks-copy.ts";
import * as ForksOps from "../forks/forks-ops.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Issues from "../issues/issues.ts";
import * as LfsBorrow from "../lfs/lfs-borrow.ts";
import * as JobsOps from "../packs/jobs-ops.ts";
import * as AuditBypass from "../audit/audit-bypass.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import * as ReceivesOps from "../packs/receives-ops.ts";
import { visibleAmong } from "../packs/readable-ops.ts";
import * as ProvenanceSql from "../provenance/provenance-sql.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import type * as Pulls from "../pulls/pulls.ts";
import type * as Refs from "../refs/refs.ts";
import { titleOf, ZERO_OID } from "../refs/refs.ts";
import * as RefsOps from "../refs/refs-ops.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type { PathGate } from "../repo/path-gate.ts";
import { REQUEST_GRANT_MS } from "../repo/mint.ts";
import type * as Repo from "../repo/repo.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import { identityOutside, outsiderOf } from "../issues/outside.ts";
import { computeNow } from "./merge-compute.ts";
import type { HookChanges } from "@githost/engine/contract";
import type * as PushHooks from "../pushhooks/pushhooks.ts";
import * as PushHooksJudge from "../pushhooks/pushhooks-judge.ts";
import * as PushHooksOps from "../pushhooks/pushhooks-ops.ts";
import * as PushHooksSql from "../pushhooks/pushhooks-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import * as MergeOps from "./merge-ops.ts";
import * as MergeReviewers from "./merge-reviewers.ts";
import * as MergeSql from "./merge-sql.ts";
import { actingOf } from "../repo/acting.ts";
import { canStill } from "../repo/can.ts";
import type * as QueuePath from "../merge-queue/merge-queue-path.ts";
import type * as Merge from "./merge.ts";
import { MAX_CONFLICT_PATHS } from "./merge.ts";
import { overLimitWords } from "../repo/over-limit.ts";

/** Changed paths a path check reads at most; past them, a path-limited merger fails closed. */
const PATHS_CHECKED = 10_000;

const HEAD_MOVED = "Head branch was modified. Review and try the merge again.";
const BASE_MOVED = "Base branch was modified. Try the merge again.";

/** Who merges: the acting account, whether it bypasses the base's rule, and its path limits. */
interface MergeAs {
  readonly acting: Issues.Acting;
  /** The base's rules they may go past (can's `past`). */
  readonly past: readonly string[];
  readonly paths: PathGate;
  /** Auto-merge's: it merges only while auto-merge is on, as it still is when the merge is written. */
  readonly auto?: true;
}

/** The base and head a merge judged, and the gate it passed. */
interface Prepared {
  readonly baseRef: string;
  readonly head: Repo.Oid;
  readonly tip: Repo.Oid | null;
  readonly title: string;
  readonly author: Repo.Author;
  readonly number: number;
  /** The head is a fork's: the merge borrows its packs and its pack carries the head's objects. */
  readonly fork: boolean;
}

/** The pack a merge wrote. */
interface MadePack {
  readonly objects: number;
  readonly bytes: number;
  /** The files its Git LFS pointers stand for. */
  readonly lfs: LfsTold | undefined;
}

/** What the engine (or a fast-forward) made: the base's new tip, and the pack to record. */
interface Made {
  readonly oid: Repo.Oid;
  readonly method: Merge.Done["method"];
  readonly pack: MadePack | null;
  /** The merger's login, as the directory named it (provenance's pushed_by); null when unknown. */
  readonly login: string | null;
  /** A rebase's commits as [original, new], in order; empty for any other method. */
  readonly rewritten: readonly (readonly [Repo.Oid, Repo.Oid])[];
  /** The push hooks' inputs the engine answered with the merge; null: none (judged on its own). */
  readonly hooks:
    | (HookChanges & { readonly error?: string | undefined })
    | null;
}

function refused(
  status: number,
  type: Merge.Refused["type"],
  message: string,
  more: Partial<Merge.Refused> = {},
): Merge.Refused {
  return { ok: false, status, type, message, ...more };
}

const fullRef = (ref: string): string =>
  ref.startsWith("refs/") ? ref : "refs/heads/" + ref;

const authorOf = (issue: IssuesSql.IssueRow): Repo.Author =>
  outsiderOf(issue.authorOutside) ?? {
    accountId: issue.authorId,
    ownerId: issue.authorOwnerId,
  };

/** Who a squash is by: whoever opened the pull request. Undefined for an account the directory can't name. */
function identityOfAuthor(
  author: Repo.Author,
  logins: ReadonlyMap<Repo.AccountId, string>,
  host: string,
): ReturnType<typeof identityOf> | undefined {
  if (author.outside !== undefined) return identityOutside(author);
  const login = logins.get(author.accountId);
  return login === undefined
    ? undefined
    : identityOf(login, author.accountId, host);
}

/** The pull, the method and the head, and the gate as it stands: rows only. */
function prepare(
  access: Repo.ContextAccess,
  as: MergeAs,
  number: number,
  req: Merge.Request,
): Prepared | Merge.Refused {
  const { sql, entity } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  const issue = IssuesSql.selectRow(sql, number);
  if (pull === undefined || issue === undefined)
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "pull request " + String(number) + " not found",
    });
  if (pull.mergedAt !== null || issue.state !== "open")
    return refused(405, "not-mergeable", "Pull Request is not mergeable");
  const wrong = MergeOps.methodRefused(access, pull.baseRef, req.method, (v) =>
    MergeOps.exempt(v, as),
  );
  if (wrong !== null) return refused(405, "not-mergeable", wrong);
  if (req.sha !== undefined && req.sha !== pull.headOid)
    return refused(409, "conflict", HEAD_MOVED);
  return {
    baseRef: pull.baseRef,
    head: pull.headOid,
    tip: RefsSql.select(sql, fullRef(pull.baseRef))?.oid ?? null,
    title: issue.title,
    author: authorOf(issue),
    number,
    fork: pull.headRepoId !== entity.repoId,
  };
}

/** What a merge reads: the head, and the base's tip when it has one. */
const readsOf = (pre: {
  readonly head: Repo.Oid;
  readonly tip: Repo.Oid | null;
}): readonly Repo.Oid[] => [pre.head, ...(pre.tip === null ? [] : [pre.tip])];

/** The gate's blockers for `as`, or null when it passes. */
function blocked(
  access: Repo.ContextAccess,
  as: MergeAs,
  number: number,
  reviewers: Merge.Reviewers,
): Merge.Refused | null {
  return judged(access, as, number, reviewers).refused;
}

/**
 * A refused merge's message: "protected branch" and what blocks it, each reason once ("protected
 * branch: checks failing; approval required"), so a client that shows only the message still says
 * why. The blockers themselves go beside it (merge_blockers).
 */
function blockedMessage(blockers: readonly Merge.Blocker[]): string {
  const reasons = [...new Set(blockers.map((b) => b.reason))];
  return reasons.length === 0
    ? "protected branch"
    : "protected branch: " + reasons.join("; ");
}

/** The gate's answer for the merger: refused, or what of the rule they skip (bypass). */
function judged(
  access: Repo.ContextAccess,
  as: MergeAs,
  number: number,
  reviewers: Merge.Reviewers,
  /** How it lands: a merge commit goes past a rule that refuses them, which only whoever it doesn't hold may (prepare). */
  method?: Made["method"],
): { refused: Merge.Refused | null; bypass: Issues.Bypass | null } {
  const g = MergeOps.gate(
    access,
    { acting: as.acting, past: as.past, reviewers },
    number,
  );
  const pull = PullsSql.selectRow(access.context.sql, number);
  const over =
    pull === undefined
      ? []
      : MergeOps.covered(access.context.sql, pull.baseRef);
  const linear =
    method === "merge" ? over.filter((v) => v.rule.linearHistory) : [];
  const past: readonly Pick<Merge.Skip, "rule" | "reason" | "patterns">[] =
    linear.length > 0
      ? [
          ...g.bypassed,
          {
            rule: "required_linear_history",
            reason: "no merge commits",
            patterns: linear.map((v) => v.pattern),
          },
        ]
      : g.bypassed;
  return {
    refused:
      g.blockers.length === 0
        ? null
        : refused(405, "not-mergeable", blockedMessage(g.blockers), {
            blockers: g.blockers,
          }),
    bypass:
      past.length === 0
        ? null
        : {
            // Of the rules skipped, never one the merge met.
            pattern:
              over.find((v) => past.some((b) => b.patterns.includes(v.pattern)))
                ?.pattern ?? null,
            skipped: past.map(({ rule, reason, patterns }) => ({
              rule,
              reason,
              patterns,
            })),
            checks: g.requiredChecks.flatMap(({ context, state }) =>
              state === "success" ? [] : [{ context, state }],
            ),
          },
  };
}

/** A path-limited merger's check of the change's paths: one dry run, or none when not needed. */
async function pathsRefusal(
  access: Repo.ContextAccess,
  gate: PathGate,
  pre: Pick<Prepared, "baseRef" | "head" | "tip">,
  borrowed: readonly string[],
): Promise<Merge.Refused | null> {
  if (!gate.limited) return null;
  let paths: readonly string[] = [];
  let complete = false;
  if (pre.tip !== null) {
    const r = await access.context.ports.engine.code<
      CodeActions["mergeability"]["answer"]
    >(await grantWith(access.context, null, "code", borrowed), "mergeability", {
      ours: pre.tip,
      theirs: pre.head,
      methods: [],
      paths: PATHS_CHECKED,
    });
    if (!r.ok)
      return refused(r.status === 422 ? 422 : 503, "unavailable", r.message);
    if (r.value.paths !== undefined) {
      paths = r.value.paths.paths;
      complete = !r.value.paths.truncated;
    }
  }
  const ok = gate.check(paths, complete);
  return ok.ok ? null : refused(403, "paths", ok.reason);
}

/**
 * PUT /pulls/:n/queue's path check, as a merge's: whether `gate` covers every path pull `number`
 * changes against its base's tip, so a path-limited caller can't queue what it couldn't merge.
 * forks/lend 1 for a fork's head, and the dry run 1, only when the caller is path-limited.
 */
async function queuePathsRefusal(
  access: Repo.ContextAccess,
  gate: PathGate,
  number: number,
): Promise<Merge.Refused | null> {
  const { sql, entity } = access.context;
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined || !gate.limited) return null;
  const pre = {
    baseRef: pull.baseRef,
    head: pull.headOid,
    tip: RefsSql.select(sql, fullRef(pull.baseRef))?.oid ?? null,
  };
  const borrowed =
    pull.headRepoId !== entity.repoId
      ? await ForksOps.borrowedFor(access.context, number, readsOf(pre))
      : [];
  return pathsRefusal(access, gate, pre, borrowed);
}

/** Whether every one of `oids` is a root a clone may reach already (readable-ops visibleAmong). */
function roots(access: Repo.ContextAccess, oids: readonly string[]): boolean {
  const among = visibleAmong(access.context, oids);
  return oids.every((o) => among.has(o));
}

/** A git identity for an account: its login, and the host's noreply address with its id. */
function identityOf(
  login: string,
  id: Repo.AccountId,
  host: string,
): { readonly name: string; readonly email: string } {
  return {
    name: login,
    email: String(id) + "+" + login.replace(/\//g, ".") + "@noreply." + host,
  };
}

function noreplyHost(origin: string): string {
  try {
    return new URL(origin).hostname.toLowerCase();
  } catch {
    return "localhost";
  }
}

/** The merge commit's message, as GitHub writes it. */
function messageOf(
  req: Merge.Request,
  number: number,
  title: string,
  baseRef: string,
  merger: string,
): string {
  if (req.method === "squash")
    return (
      (
        (req.commitTitle ?? title + " (#" + String(number) + ")") +
        "\n\n" +
        (req.commitMessage ?? "")
      ).trimEnd() + "\n"
    );
  return (
    (req.commitTitle ??
      "Merge pull request #" + String(number) + ": " + title) +
    "\n\n" +
    (req.commitMessage ??
      "Into " +
        baseRef.replace(/^refs\/heads\//, "") +
        ", merged by " +
        merger +
        ".") +
    "\n"
  );
}

/**
 * Merge pull `number` as `as`, who may already merge into its base (can()'s pulls:merge with the
 * base's ref). A refusal is an answer (Merge.Refused); a transient failure (the engine or the
 * Tenant unreachable) throws.
 */
async function mergePull(
  access: Repo.ContextAccess,
  may: MergeAs,
  number: number,
  req: Merge.Request,
): Promise<Merge.Done | Merge.Refused> {
  const { context } = access;
  // Asked not to skip the rule, they're held to it as anyone is, up to the landing itself.
  const as: MergeAs = req.bypass === false ? { ...may, past: [] } : may;
  let pre = prepare(access, as, number, req);
  if ("ok" in pre) return pre;
  const reviewers = await MergeReviewers.reviewersToMerge(access, number);
  // A fork's head lends its packs once for every call this merge makes (forks/lend, 1).
  const borrowed = pre.fork
    ? await ForksOps.borrowedFor(context, number, readsOf(pre))
    : [];
  // The gate reads mergeability for this head and tip; when it's stale, compute it now.
  const first = MergeOps.gate(
    access,
    { acting: as.acting, past: as.past, reviewers },
    number,
  );
  if (!first.checked && pre.tip !== null) {
    await computeNow(access, number, borrowed);
    pre = prepare(access, as, number, req);
    if ("ok" in pre) return pre;
  }
  const gate = blocked(access, as, number, reviewers);
  if (gate !== null) return gate;
  // The gate blocks a missing base; this keeps the engine's `ours` a commit if that ever changes.
  if (pre.tip === null)
    return refused(405, "not-mergeable", "the base branch doesn't exist");
  const paths = await pathsRefusal(access, as.paths, pre, borrowed);
  if (paths !== null) return paths;
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: 0,
    use: "push",
  });
  if (!held.ok)
    return refused(403, "over-limit", held.message, { planLimit: held.limit });
  const now = Date.now();
  const key =
    storageKey(repo.repoId) +
    "/" +
    String(now) +
    "-" +
    crypto.randomUUID() +
    ".pack";
  const exp = now + REQUEST_GRANT_MS;
  const id = PacksSql.receiveId(exp);
  context.storage.transactionSync(() => {
    PacksSql.insertReceive(context.sql, {
      id,
      packKey: key,
      reservation: held.reservationId,
      exp,
      sealHash: null,
      startedAt: now,
    });
    ReceivesOps.sweepReceives(context.sql, now);
  });

  const made = await engineMerge(access, as, number, req, pre, key, borrowed);
  if ("ok" in made || made.oid === pre.tip)
    return apply(access, as, number, req, pre, reviewers, id, made, null);
  const judged = await PushHooksWrite.judgeWrite(access, {
    ref: fullRef(pre.baseRef),
    old: pre.tip,
    new: made.oid,
    admin: as.acting.role === "admin",
    packs: made.pack === null ? [] : [key],
    given: made.hooks,
  });
  if ("refused" in judged)
    return apply(
      access,
      as,
      number,
      req,
      pre,
      reviewers,
      id,
      refused(422, "hooks", judged.refused),
      null,
    );
  return apply(
    access,
    as,
    number,
    req,
    pre,
    reviewers,
    id,
    made,
    judged.verdict,
  );
}

const packOf = (
  pack: NonNullable<CodeActions["merge"]["answer"]["pack"]>,
): MadePack => ({
  objects: pack.objects,
  bytes: pack.bytes,
  lfs: pack.lfs,
});

/**
 * A squash's `sessions`: the pull's stored sessions (push option, API; ≤20), which the engine
 * writes into the squash commit's message as `Agent-Session:` trailers (provenance.md, "Merges
 * carry sessions"). A merge commit keeps the originals, and a rebase copies each one's session.
 */
function squashSessions(
  sql: SqlStorage,
  number: number,
  method: Pulls.MergeMethod,
): { sessions?: readonly string[] } {
  if (method !== "squash") return {};
  const sessions = PullsSql.selectSessions(sql, number).map((s) => s.sessionId);
  return sessions.length === 0 ? {} : { sessions };
}

/** The engine's merge of the head into the base tip, its pack written under `key`. */
async function engineMerge(
  access: Repo.ContextAccess,
  as: MergeAs,
  number: number,
  req: Merge.Request,
  pre: Prepared,
  key: string,
  borrowed: readonly string[],
): Promise<Made | Merge.Refused> {
  const { context } = access;
  const merger = as.acting.actor.accountId;
  const logins = await context.ports.directory.logins([
    merger,
    ...(pre.author.outside === undefined ? [pre.author.accountId] : []),
  ]);
  const host = noreplyHost(context.env.PUBLIC_ORIGIN);
  const mergerLogin = logins.get(merger) ?? "githost";
  const committer = identityOf(mergerLogin, merger, host);
  const author = identityOfAuthor(pre.author, logins, host);
  const baseRef = fullRef(pre.baseRef);
  const headRef = "refs/heads/" + context.entity.defaultBranch;
  const headTip = RefsSql.select(context.sql, headRef)?.oid;
  const spec = PushHooksJudge.specOf(PushHooksSql.selectMods(context.sql));
  const r = await context.ports.engine.code<CodeActions["merge"]["answer"]>(
    // A fork's head not stored here: the grant borrows its packs (forks/lend), and `carry` puts what the head
    // has and the base lacks into the merge's pack, so the base holds every object it now
    // references (past the class's object limit, a 422 before any write).
    await grantWith(context, merger, "push", borrowed),
    "merge",
    {
      ...(pre.fork && !ForksSql.holdsHead(context.sql, number, pre.head)
        ? { carry: true }
        : {}),
      key,
      ours: pre.tip ?? ZERO_OID, // never null: mergePull refused it
      theirs: pre.head,
      method: req.method,
      // GitHub's "merge" always makes a merge commit; a rebase fast-forwards when it can.
      fastForward: req.method === "rebase",
      dryRun: false,
      message: messageOf(req, number, pre.title, pre.baseRef, mergerLogin),
      ...committer,
      ...(author === undefined ? {} : { author }),
      // The host's clock (the ref log's and events'), not the engine machine's.
      now: Math.floor(Date.now() / 1000),
      ...squashSessions(context.sql, number, req.method),
      // The push hooks' change lists for the base moving to the merge, in the same call.
      hooks: {
        ref: baseRef,
        ...(spec === null
          ? {}
          : { spec: encodeURIComponent(JSON.stringify(spec)) }),
        head: headTip === undefined ? [headRef] : [headRef, headTip],
      },
    },
  );
  if (!r.ok) {
    const leaked = Leaked.foundIn(r.detail);
    if (leaked !== null)
      return refused(
        422,
        "credentials",
        (await Leaked.refusal(access, leaked, "a merge")).message,
      );
    return refused(
      r.status === 422 || r.status === 409 ? r.status : 503,
      "unavailable",
      r.message,
    );
  }
  const out = r.value;
  if (out.method === "up-to-date" || out.method === "fast-forward")
    return {
      oid: out.oid,
      method: "fast-forward",
      // A carrying fast-forward stores the head's objects too.
      pack:
        out.pack === undefined || out.pack.objects === 0
          ? null
          : packOf(out.pack),
      login: logins.get(merger) ?? null,
      rewritten: [],
      hooks: out.hooks ?? null,
    };
  if (out.conflicts.length > 0 && out.pack === undefined)
    return refused(405, "not-mergeable", "Pull Request is not mergeable", {
      conflicts: out.conflicts.slice(0, MAX_CONFLICT_PATHS),
      conflictCount: out.conflicts.length,
    });
  if (out.method !== req.method)
    return refused(
      422,
      "unavailable",
      "merge method " + req.method + " is not supported by this engine yet",
    );
  return {
    oid: out.oid,
    method: out.method,
    login: logins.get(merger) ?? null,
    rewritten: out.method === "rebase" ? out.rewritten : [],
    hooks: out.hooks ?? null,
    pack:
      out.pack === undefined || out.pack.objects === 0
        ? null
        : packOf(out.pack),
  };
}

/**
 * One transaction: the receive taken, the base and head as prepared, the gate again, the ref update,
 * the pack and its settle, the pull merged. A refusal here ends the receive (its pack garbage, its
 * reservation released) and commits that, so nothing is thrown inside.
 */
function apply(
  access: Repo.ContextAccess,
  as: MergeAs,
  number: number,
  req: Merge.Request,
  pre: Prepared,
  /** As asked before the engine's merge: a verdict since is taken as Merge.Reviewers says. */
  reviewers: Merge.Reviewers,
  id: string,
  made: Made | Merge.Refused,
  hooks: PushHooks.Verdict | null,
): Merge.Done | Merge.Refused {
  const { context } = access;
  const { sql } = context;
  return context.storage.transactionSync((): Merge.Done | Merge.Refused => {
    const now = Date.now();
    const receive = PacksSql.takeReceive(sql, id);
    if (receive === undefined)
      return refused(409, "conflict", "this merge took too long; try it again");
    const end = (r: Merge.Refused, reason: string): Merge.Refused => {
      PacksActor.expireReceive(context, receive, reason, now);
      return r;
    };
    if ("ok" in made) return end(made, "merge refused");
    const pull = PullsSql.selectRow(sql, number);
    if (pull === undefined || pull.headOid !== pre.head)
      return end(refused(409, "conflict", HEAD_MOVED), "head moved");
    // Judged and merged for the base it had: another since is another merge.
    if (pull.baseRef !== pre.baseRef)
      return end(refused(409, "conflict", BASE_MOVED), "base changed");
    if (pull.mergedAt !== null)
      return end(
        refused(405, "not-mergeable", "Pull Request is not mergeable"),
        "already merged",
      );
    if (as.auto === true && MergeSql.selectAutoMerge(sql, number) === null)
      return end(
        refused(409, "conflict", "auto-merge was turned off"),
        "auto-merge turned off",
      );
    const tip = RefsSql.select(sql, fullRef(pre.baseRef))?.oid ?? null;
    if (tip !== pre.tip)
      return end(refused(409, "conflict", BASE_MOVED), "base moved");
    const gate = judged(access, as, number, reviewers, made.method);
    if (gate.refused !== null) return end(gate.refused, "gate refused");
    const write: Refs.Write = {
      // Named as they are at merge time, in the ref log and the acceptance log.
      act: {
        ...as.acting.act,
        login: made.login ?? as.acting.act.login,
      },
      reason: "merge",
      session: null,
      // Made from its base's and its head's trees alone: when a clone may reach both, it reaches
      // into no hidden pack. Not a fork's head, which isn't this repository's root (its carried
      // objects were looked for in every listed pack, hidden ones too).
      ...(roots(access, [tip ?? ZERO_OID, pre.head])
        ? { visibleOnly: true }
        : {}),
    };
    // Judged by a registration another write has replaced since: go again.
    if (hooks !== null && !PushHooksOps.judgedByCurrent(sql, hooks))
      return end(
        refused(
          409,
          "conflict",
          "the repository's push hooks changed meanwhile; try the merge again",
        ),
        "hooks changed",
      );
    if (made.oid !== tip) {
      const [result] = RefsOps.apply(
        access,
        [
          {
            name: fullRef(pre.baseRef),
            old: tip ?? ZERO_OID,
            new: made.oid,
            forced: false,
            // A rebase's tip and a fast-forward's are commits this merge wrote no message for.
            ...(made.method === "merge" || made.method === "squash"
              ? {
                  title: titleOf(
                    messageOf(req, number, pre.title, pre.baseRef, ""),
                  ),
                }
              : {}),
          },
        ],
        write,
        now,
        true,
      );
      if (result?.ok !== true)
        return end(
          refused(409, "conflict", result?.reason ?? BASE_MOVED),
          "ref refused",
        );
      PushHooksWrite.commitWrite(
        access,
        hooks,
        {
          act: write.act,
          ref: fullRef(pre.baseRef),
          old: tip ?? ZERO_OID,
          new: made.oid,
          pull: number,
        },
        now,
      );
      // Provenance: the commits this merge made are the merger's (pushed_by). A rebase's each carry
      // their original's session and name it as origin; a merge or squash makes the one, the tip.
      if (made.method === "rebase") {
        // Each replayed commit is a batch item: its route's and merge/auto's `each`.
        countItems(made.rewritten.length);
        ProvenanceSql.recordRewrites(
          sql,
          made.rewritten,
          write,
          RefsSql.lastLogSeq(sql),
          now,
          fullRef(pre.baseRef),
        );
        // The new commits name the pull too; its own are read after (pulls-commits.ts).
        PullsSql.insertCommits(
          sql,
          number,
          made.rewritten.map(([, now]) => now),
        );
      } else if (made.method !== "fast-forward")
        ProvenanceSql.recordCommits(
          sql,
          [made.oid],
          write,
          RefsSql.lastLogSeq(sql),
          now,
          "push",
          fullRef(pre.baseRef),
        );
      if (made.method === "squash") ProvenanceSql.markSquashed(sql, made.oid);
      RefsOps.recordPushed(
        access,
        { ref: fullRef(pre.baseRef), old: tip ?? ZERO_OID, new: made.oid },
        write,
        now,
      );
    }
    if (made.pack === null) {
      PacksSql.insertGarbage(sql, receive.packKey, "no pack written", now);
      PacksActor.enqueueSettle(context, receive);
    } else {
      // A version this merge made of two is the merger's: nobody pushed it.
      PacksSql.insert(
        sql,
        {
          key: receive.packKey,
          objects: made.pack.objects,
          bytes: made.pack.bytes,
          agent: String(as.acting.actor.accountId),
          cut: null,
          merged: null,
        },
        // Its objects may repeat the packs it was merged from.
        PacksSql.UNCOUNTED,
        now,
      );
      JobsOps.noteInsert(sql, now);
      PacksActor.enqueueSettle(context, receive);
      // What the head's commits carried here name in Git LFS, which its repository has.
      if (pre.fork)
        LfsBorrow.note(sql, made.pack.lfs, {
          repoId: pull.headRepoId,
          pull: number,
        });
    }
    const merged: PullsSql.MergedHere = {
      at: now,
      by: as.acting.actor,
      oid: made.oid,
      method: req.method,
    };
    // Merged past what the rule would hold it for: on the timeline's merge, and in the audit log
    // with it.
    PullsOps.recordMerged(access, as.acting, number, merged, gate.bypass, {
      at: as.auto === true ? MergeSql.selectEnabledAt(sql, number) : undefined,
    });
    AuditBypass.recordSkips(
      access,
      gate.bypass === null
        ? []
        : [
            {
              ref: fullRef(pre.baseRef),
              old: tip ?? ZERO_OID,
              new: made.oid,
              skipped: [...new Set(gate.bypass.skipped.map((b) => b.rule))],
              pull: number,
              merge: gate.bypass,
            },
          ],
      now,
    );
    MergeOps.merged(access, number);
    // Whatever the merge carried, the head itself is kept too, as GitHub keeps refs/pull/<n>/head.
    if (pre.fork) ForksCopy.askCopy(context, number, now);
    // delete_branch_on_merge: this repository's head only; a fork's isn't ours to delete.
    if (!pre.fork) {
      RefsOps.deleteMergedHead(
        access,
        write,
        { ref: pull.headRef, oid: pre.head },
        now,
      );
    }
    const production =
      pre.baseRef === context.entity.defaultBranch
        ? DeploymentsSql.production(sql)
        : undefined;
    return {
      ok: true,
      oid: made.oid,
      method: made.method,
      merged: true,
      bypass: gate.bypass,
      ...(production === undefined ? {} : { production }),
    };
  });
}

// ---- the merge queue's path (merge-queue-path.ts): a group built and landed as MergePath does ----

/**
 * A group: the pull's head merged onto `onto` as a new commit by the engine (never a fast-forward),
 * as the enqueuer, its pack recorded, and the base's push hooks judged on the base moving to it.
 * The Tenant's reserve 1, the directory's logins 1, forks/lend ≤1, the engine's merge 1, the hooks
 * leaf ≤2 (and the engine's push-hooks ≤1). An engine unreachable throws: the queue tries again.
 */
async function queueGroup(
  access: Repo.ContextAccess,
  ask: QueuePath.GroupAsk,
): Promise<QueuePath.GroupAnswer> {
  const { context } = access;
  const pull = PullsSql.selectRow(context.sql, ask.number);
  if (pull === undefined) return { ok: false, failed: "the pull is gone" };
  const fork = pull.headRepoId !== context.entity.repoId;
  const borrowed = fork
    ? await ForksOps.borrowedFor(context, ask.number, [ask.head, ask.onto])
    : [];
  const repo = context.entity;
  const held = await context.ports.tenant.reserve(repo.tenantId, {
    repoId: repo.repoId,
    bytes: 0,
    use: "push",
  });
  if (!held.ok) return { ok: false, failed: overLimitWords(held) };
  const now = Date.now();
  const key =
    storageKey(repo.repoId) +
    "/" +
    String(now) +
    "-" +
    crypto.randomUUID() +
    ".pack";
  const exp = now + REQUEST_GRANT_MS;
  const id = PacksSql.receiveId(exp);
  context.storage.transactionSync(() => {
    PacksSql.insertReceive(context.sql, {
      id,
      packKey: key,
      reservation: held.reservationId,
      exp,
      sealHash: null,
      startedAt: now,
    });
    ReceivesOps.sweepReceives(context.sql, now);
  });
  const by = ask.enqueuer.accountId;
  const issue = IssuesSql.selectRow(context.sql, ask.number);
  const opener = issue === undefined ? undefined : authorOf(issue);
  const logins = await context.ports.directory.logins([
    by,
    ...(opener === undefined || opener.outside !== undefined
      ? []
      : [opener.accountId]),
  ]);
  const host = noreplyHost(context.env.PUBLIC_ORIGIN);
  const committer = identityOf(logins.get(by) ?? "githost", by, host);
  const author =
    opener === undefined ? undefined : identityOfAuthor(opener, logins, host);
  const baseRef = fullRef(ask.base);
  const headRef = "refs/heads/" + repo.defaultBranch;
  const headTip = RefsSql.select(context.sql, headRef)?.oid;
  const spec = PushHooksJudge.specOf(PushHooksSql.selectMods(context.sql));
  const r = await context.ports.engine.code<CodeActions["merge"]["answer"]>(
    await grantWith(context, by, "push", borrowed),
    "merge",
    {
      ...(fork && !ForksSql.holdsHead(context.sql, ask.number, ask.head)
        ? { carry: true }
        : {}),
      key,
      ours: ask.onto,
      theirs: ask.head,
      method: ask.method,
      fastForward: false,
      dryRun: false,
      message: ask.message,
      ...committer,
      ...(author === undefined ? {} : { author }),
      now: Math.floor(Date.now() / 1000),
      ...squashSessions(context.sql, ask.number, ask.method),
      hooks: {
        ref: baseRef,
        ...(spec === null
          ? {}
          : { spec: encodeURIComponent(JSON.stringify(spec)) }),
        head: headTip === undefined ? [headRef] : [headRef, headTip],
      },
    },
  );
  const end = (answer: QueuePath.GroupAnswer, reason: string) =>
    context.storage.transactionSync((): QueuePath.GroupAnswer => {
      const receive = PacksSql.takeReceive(context.sql, id);
      if (receive !== undefined)
        PacksActor.expireReceive(context, receive, reason, Date.now());
      return answer;
    });
  if (!r.ok) {
    if (r.status >= 500) {
      end({ ok: false, failed: r.message }, "engine unreachable");
      throw new HttpError({
        status: 503,
        type: "unavailable",
        message: r.message,
      });
    }
    const leaked = Leaked.foundIn(r.detail);
    const credentials =
      leaked === null
        ? null
        : (await Leaked.refusal(access, leaked, "a merge")).message;
    return end(
      { ok: false, failed: credentials ?? r.message },
      credentials !== null ? "githost credentials found" : "merge refused",
    );
  }
  const out = r.value;
  if (out.method === "up-to-date" || out.method === "fast-forward")
    return end(
      { ok: false, failed: "the head is already in the base" },
      "nothing to merge",
    );
  if (out.conflicts.length > 0 && out.pack === undefined)
    return end(
      { ok: false, conflict: out.conflicts.slice(0, MAX_CONFLICT_PATHS) },
      "conflicts",
    );
  if (out.method !== ask.method)
    return end(
      {
        ok: false,
        failed:
          "merge method " + ask.method + " is not supported by this engine yet",
      },
      "method unsupported",
    );
  const pack =
    out.pack === undefined || out.pack.objects === 0 ? null : out.pack;
  const judged = await PushHooksWrite.judgeWrite(access, {
    ref: baseRef,
    old: ask.onto,
    new: out.oid,
    // As the enqueuer, never as admin: no one pushes past the hooks through the queue.
    admin: false,
    packs: pack === null ? [] : [key],
    given: out.hooks ?? null,
  });
  if ("refused" in judged)
    return end(
      { ok: false, refused: "hooks", lines: judged.refused.split("\n") },
      "hooks refused",
    );
  return context.storage.transactionSync((): QueuePath.GroupAnswer => {
    const { sql } = context;
    const at = Date.now();
    const receive = PacksSql.takeReceive(sql, id);
    if (receive === undefined)
      return { ok: false, failed: "the group's build took too long" };
    if (pack === null) {
      PacksSql.insertGarbage(sql, receive.packKey, "no pack written", at);
      PacksActor.enqueueSettle(context, receive);
    } else {
      PacksSql.insert(
        sql,
        {
          key: receive.packKey,
          objects: pack.objects,
          bytes: pack.bytes,
          agent: String(by),
          cut: null,
          merged: null,
          // Its base reaches it at the landing; dropped before, nothing does.
          stray: [out.oid],
        },
        PacksSql.UNCOUNTED,
        at,
      );
      JobsOps.noteInsert(sql, at);
      PacksActor.enqueueSettle(context, receive);
      if (fork)
        LfsBorrow.note(sql, pack.lfs, {
          repoId: pull.headRepoId,
          pull: ask.number,
        });
    }
    // The runs are the base's push hooks for this merge, recorded with the group they judged.
    PushHooksWrite.commitWrite(
      access,
      // The group may never land: what it registers is the landing's (queuePrepareLand).
      judged.verdict === null
        ? null
        : { ...judged.verdict, write: null, registered: 0 },
      {
        act: Acts.nobody,
        ref: baseRef,
        old: ask.onto,
        new: out.oid,
        pull: ask.number,
      },
      at,
    );
    return {
      ok: true,
      oid: out.oid,
      login: logins.get(by) ?? null,
      // A fork's head carried what it lacks here, looked for in every listed pack, hidden ones too.
      ...(fork ? {} : { from: [ask.onto, ask.head] }),
    };
  });
}

/**
 * The enqueuer as can() answers now, kept for the landing's apply (the same step, the next
 * transaction): by pull and group head.
 */
const landing = new Map<
  string,
  {
    readonly acting: Issues.Acting;
    /** What landing it registers, on the default branch. */
    readonly hooks: PushHooksWrite.Switch | null;
    /** The enqueuer's login, for the ref log (an ordinary merge names its merger the same way). */
    readonly login: string | null;
  }
>();
const landingKey = (ask: QueuePath.LandAsk): string =>
  String(ask.number) + " " + ask.groupHead;

/**
 * A landing's prepare: the enqueuer may still merge into the base (can() pulls:merge, 1) and their
 * path grants cover the pull's changes (forks/lend and the dry run, ≤2, only when path-limited),
 * what its .githost/ registers on the default branch (the engine 1, the hooks leaf ≤ 1), and the
 * enqueuer's login for the ref log (the directory, 1), and whether the pull's reviewers may still
 * write here (the Tenant, 1).
 */
async function queuePrepareLand(
  access: Repo.ContextAccess,
  ask: QueuePath.LandAsk,
): Promise<QueuePath.LandVerdict> {
  let answer: Awaited<ReturnType<typeof canStill>>;
  try {
    answer = await canStill(access, ask.by, "pulls:merge", {
      ref: fullRef(ask.base),
    });
  } catch (error) {
    if (!(error instanceof HttpError) || error.status >= 500) throw error;
    return { ok: false, refused: "merge", reason: error.message };
  }
  const paths = await queuePathsRefusal(access, answer.paths, ask.number);
  if (paths !== null) {
    if (paths.type === "paths")
      return { ok: false, refused: "paths", reason: paths.message };
    throw new HttpError({
      status: 503,
      type: "unavailable",
      message: paths.message,
    });
  }
  const acting = actingOf(access, answer);
  const hooks =
    ask.base === access.context.entity.defaultBranch
      ? await PushHooksWrite.judgeSwitch(
          access,
          ask.base,
          Date.now(),
          ask.groupHead,
        )
      : null;
  if (hooks !== null && "refused" in hooks)
    return { ok: false, refused: "hooks", reason: hooks.refused };
  // By name in the ref log, as engineMerge names an ordinary merger (one directory read).
  const login =
    (await access.context.ports.directory.logins([ask.enqueuer.accountId])).get(
      ask.enqueuer.accountId,
    ) ?? null;
  const reviewers = await MergeReviewers.reviewersToMerge(access, ask.number);
  landing.set(landingKey(ask), { acting, hooks, login });
  return { ok: true, acting, past: answer.past, reviewers };
}

/** What a landing's prepare kept for `ask`, let go of when it won't apply (QueuePath.forgetLand). */
function queueForgetLand(ask: QueuePath.LandAsk): void {
  landing.delete(landingKey(ask));
}

/**
 * A landing's apply, inside the queue's transaction: the base from the group's base to its head
 * (RefsOps.apply, the one door), the pull merged as the enqueuer, its head deleted when the
 * repository says so. "moved" when the base isn't at the group's base.
 */
function queueApplyLand(
  access: Repo.ContextAccess,
  ask: QueuePath.LandAsk,
): "ok" | "moved" {
  const { sql } = access.context;
  const now = Date.now();
  const kept = landing.get(landingKey(ask));
  landing.delete(landingKey(ask));
  if (kept === undefined) return "moved";
  const { acting, hooks, login } = kept;
  const write: Refs.Write = {
    // Their act as queuePrepareLand judged it, named as they are now.
    act: { ...acting.act, login: login ?? acting.act.login },
    reason: "queue",
    session: null,
  };
  const [result] = RefsOps.apply(
    access,
    [
      {
        name: fullRef(ask.base),
        old: ask.groupBase,
        new: ask.groupHead,
        forced: false,
      },
    ],
    write,
    now,
    true,
  );
  if (result?.ok !== true) return "moved";
  ProvenanceSql.recordCommits(
    sql,
    [ask.groupHead],
    write,
    RefsSql.lastLogSeq(sql),
    now,
    "push",
    fullRef(ask.base),
  );
  if (ask.method === "squash") ProvenanceSql.markSquashed(sql, ask.groupHead);
  // Before the push is recorded, as every other landing does: its own `push` hooks hear it.
  const pull = PullsSql.selectRow(sql, ask.number);
  if (hooks !== null)
    PushHooksWrite.commitSwitch(access, hooks, write.act, now, ask.number);
  RefsOps.recordPushed(
    access,
    { ref: fullRef(ask.base), old: ask.groupBase, new: ask.groupHead },
    write,
    now,
  );
  PullsOps.recordMerged(
    access,
    acting,
    ask.number,
    {
      at: now,
      by: ask.enqueuer,
      oid: ask.groupHead,
      method: ask.method,
    },
    // The queue merges what it judged held by the rule: it skips nothing.
    null,
    { at: saidToMergeAt(sql, ask) },
  );
  if (pull !== undefined && pull.headRepoId === access.context.entity.repoId)
    RefsOps.deleteMergedHead(
      access,
      write,
      { ref: pull.headRef, oid: ask.head },
      now,
    );
  else ForksCopy.askCopy(access.context, ask.number, now);
  return "ok";
}

/** When whoever entered it in the queue said to merge it: as they turned on auto-merge, where that came first. */
function saidToMergeAt(
  sql: Repo.Context["sql"],
  { number, enqueuer, enqueuedAt }: QueuePath.LandAsk,
): Repo.Millis {
  const auto = MergeSql.selectAutoMerge(sql, number);
  return auto?.enabledBy.accountId === enqueuer.accountId
    ? Math.min(MergeSql.selectEnabledAt(sql, number) ?? enqueuedAt, enqueuedAt)
    : enqueuedAt;
}

/** The queue's own refs (gh-readonly-queue/…), written as the enqueuer: no hooks, never kept. */
function queueWriteRefs(
  access: Repo.ContextAccess,
  writes: readonly QueuePath.RefWrite[],
  act: Acts.Def,
  from?: readonly Repo.Oid[],
): void {
  if (writes.length === 0) return;
  const results = RefsOps.apply(
    access,
    writes.map((w) => ({
      name: w.ref,
      old: w.old ?? ZERO_OID,
      new: w.new ?? ZERO_OID,
      forced: true,
    })),
    {
      act,
      reason: "queue",
      session: null,
      // A group made from its `onto` and a head here alone, both roots a clone reaches still: as a
      // pull's merge (mergePull), it reaches into no hidden pack.
      ...(from !== undefined && roots(access, from)
        ? { visibleOnly: true }
        : {}),
    },
    Date.now(),
    true,
  );
  for (const r of results)
    if (!r.ok)
      throw new Error("the queue's ref write was refused: " + r.reason);
}

export type { MergeAs as As };
export {
  queueApplyLand,
  queueForgetLand,
  queueGroup,
  queuePrepareLand,
  queueWriteRefs,
  identityOf,
  mergePull as merge,
  noreplyHost,
  PATHS_CHECKED,
  pathsRefusal,
  queuePathsRefusal,
};

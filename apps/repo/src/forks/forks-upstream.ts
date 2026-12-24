// A fork's merge-upstream (GitHub's sync fork): bring one branch up to
// its parent's. The parent lends its keys and the branch's tip. A public fork lists the packs it
// doesn't list yet for good, borrowed through the ledger; any other fork borrows them for this
// call only, and the merge carries into its own pack what the branch reaches (below). The engine then merges the parent's tip in, fast-forwarding when it can, so a branch
// that diverged gets a merge commit, as on GitHub. Like a pull's merge (merge-path.ts), the merge's
// pack key is held as a receive under the payer's reservation, and one transaction moves the ref,
// records the pack and settles.
//
// A branch that diverged from its parent's gets a merge commit, as GitHub's merge-upstream API
// does (merge_type "merge"); main answers 409 there instead. The port follows GitHub, since the
// merge commit is checked as a push of it would be (below), so it brings nothing a push couldn't.
//
// A branch the fork doesn't have is created at the parent's tip, as a push of it
// would: there's nothing to merge, so a fork that isn't public stores what the branch reaches
// beyond its default branch through the engine's adopt instead.
//
// It holds what a push of the result would: a path-limited writer's change stays in
// its grants (the engine's dry run of the change's paths, as a pull's merge checks), and a branch
// that requires linear history takes no merge commit, and the push hooks judge the sync as a push
// of it by the caller (PushHooksWrite.judgeWrite, main's mergeUpstream through judgeWrite): a
// refusal is a 422 with the hooks' lines and nothing moves; the verdict's runs land with the ref
// (commitWrite).
//
// Subrequests, a fixed bound: can() ≤2, the parent's loan 1, the ledger's borrow ≤1, the paths'
// dry run ≤1 and, for a branch it creates, its merge base with the default branch 1, the Tenant's
// reserve 1, the engine's merge or adopt 1, the hooks' ≤3 (the engine's push-hooks 1, the leaf's
// /register 1 and /push 1; none when nothing could match). ≤11, and on secret scanning's refusal 2 more
// (repo/leaked.ts: the owner's login and the queue's send): ≤13.
import * as Leaked from "../repo/leaked.ts";
import type { CodeActions } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import { grantWith } from "../code/code-ops.ts";
import { storageKey } from "../git/git-fetch.ts";
import { identityOf, noreplyHost } from "../merge/merge-path.ts";
import * as LfsBorrow from "../lfs/lfs-borrow.ts";
import * as BranchLand from "../merge/branch-land.ts";
import * as MergeOps from "../merge/merge-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { exempts, refusesMerges } from "../protection/protection-held.ts";
import type * as Protection from "../protection/protection.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import type { Verdict } from "../pushhooks/pushhooks.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Refs from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { callerOf, can, sameCaller } from "../repo/can.ts";
import type * as Engine from "../repo/engine-port.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Forks from "./forks.ts";
import * as ForksOps from "./forks-ops.ts";
import * as ForksSql from "./forks-sql.ts";

const HEADS = "refs/heads/";

type EngineMerge = CodeActions["merge"]["answer"];

/** The most paths one dry run lists for the path check (merge-path.ts's PATHS_CHECKED). */
const PATHS_CHECKED = 10_000;

const invalid = (field: string, message: string): never => {
  throw new HttpError({
    status: 422,
    type: "validation",
    message: field + ": " + message,
  });
};

const conflict = (message: string): never => {
  throw new HttpError({ status: 409, type: "conflict", message });
};

/**
 * Whether `rule` refuses what a sync adds to its branch, to `who`. Whoever it names goes past all but a
 * lock. `teams` are those can() had to ask about, so where the rule names teams and none of `who`'s is
 * known, it isn't said to hold them.
 */
function holdsSync(
  rule: Protection.Rule,
  who: {
    readonly accountId: number | null;
    readonly admin: boolean;
    readonly teams: readonly number[];
  },
): boolean {
  if (exempts(rule, who.admin)) return false;
  if (rule.lock) return true;
  const named =
    (who.accountId !== null && rule.bypass.includes(who.accountId)) ||
    (rule.bypassTeams.length > 0 &&
      (who.teams.length === 0 ||
        rule.bypassTeams.some((t) => who.teams.includes(t.id))));
  return (
    !named && (rule.reviews !== null || (rule.checks?.contexts.length ?? 0) > 0)
  );
}

/**
 * GET /forks/upstream, in a fork: how many commits `branch` is ahead of and behind its parent's.
 * The parent is read for the caller, as for merge-upstream, and its packs are borrowed for this
 * one read. Subrequests: can() ≤2, the parent's loan 1, the engine's compare 1 (none when the
 * tips are the same).
 */
async function standing(
  access: Repo.ContextAccess,
  branch: string,
): Promise<Forks.Standing> {
  const { context } = access;
  const { subject, act, role, teams } = await can(access, "contents:read");
  const parentId = context.entity.parentId;
  const networkId = ForksSql.selectNetwork(context.sql);
  if (parentId === null || networkId === undefined)
    return invalid("repository", "this repository isn't a fork");
  const answer = (counts: Forks.Standing["counts"]): Forks.Standing => ({
    parentId,
    branch,
    counts,
    ...(counts !== null &&
    counts.behind > 0 &&
    MergeOps.rulesOn(context.sql, HEADS + branch).some((rule) =>
      holdsSync(rule, {
        accountId: subject.accountId,
        admin: role === "admin",
        teams,
      }),
    )
      ? { held: true as const }
      : {}),
  });
  const ours = RefsSql.select(context.sql, HEADS + branch)?.oid;
  if (ours === undefined || subject.accountId === null) return answer(null);
  const upstream = await context.ports.forks.upstream(
    parentId,
    { repoId: context.entity.repoId, visibility: context.entity.visibility },
    networkId,
    branch,
    act,
    sameCaller(callerOf(access), {
      accountId: subject.accountId,
      ownerId: subject.ownerId,
    }),
  );
  if (upstream === "unreadable" || upstream === "refused") return answer(null);
  const theirs = upstream.tip ?? null;
  if (theirs === null) return answer(null);
  if (theirs === ours) return answer({ ahead: 0, behind: 0 });
  const compared = await context.ports.engine.code<
    CodeActions["compare"]["answer"]
  >(await grantWith(context, null, "code", upstream.keys), "compare", {
    base: theirs,
    head: ours,
    page: 1,
    perPage: 1,
    files: false,
    hl: false,
  });
  if (!compared.ok)
    throw new HttpError({
      status: compared.status === 422 ? 422 : 503,
      type: "unavailable",
      message: compared.message,
    });
  return answer({
    ahead: compared.value.aheadBy,
    behind: compared.value.behindBy,
  });
}

/**
 * What a fork takes of the packs `lender` lent it: the keys a grant borrows. A public fork's lender is
 * public too (a loan is never more widely read than its lender), so its packs are listed here for good: no
 * reader of the fork lacks them, and nothing's borrowed. Any other fork borrows them for this
 * call's grants only, and the engine carries into the merge's own pack just what the lender's branch
 * reaches and the fork lacks, as a pull's merge from a fork does (merge-path.ts): the fork's
 * readers, who may not read the lender, can fetch none of its other objects (unmerged branches,
 * anything pushed since). Past the engine class's object limit the carry is a 422 before any write.
 * The ledger's borrow ≤1.
 *
 * Its files in Git LFS come the same way: a public fork takes them all, queued here, and any other only
 * those the commits it carries name (BranchLand.land).
 *
 * `borrower` is this repository as the loan was asked for: 409 once its visibility is another, since the
 * lender allowed it for those readers and no more.
 */
async function takePacks(
  context: Repo.Context,
  networkId: number,
  borrower: Forks.Borrower,
  lender: Forks.Lent & { readonly repoId: number },
  now: number,
): Promise<readonly string[]> {
  const unchanged = (): void => {
    if (context.entity.visibility !== borrower.visibility)
      conflict("this repository's visibility changed meanwhile: try again");
  };
  unchanged();
  if (borrower.visibility !== "public") return lender.keys;
  const listed = new Set(PacksSql.select(context.sql).map((p) => p.key));
  const packs = lender.packs ?? [];
  const fresh = packs.filter((p) => !listed.has(p.key));
  // Each listed and held here is a batch item: the route's `each`, ≤ MAX_LENT_PACKS.
  countItems(fresh.length);
  if (fresh.length === 0) {
    LfsBorrow.follow(context.sql, lender.repoId);
    return [];
  }
  const { repoId } = context.entity;
  const keys = fresh.map((p) => p.key);
  // Held from before the borrow until they're listed, so a deleted head's release, which gives
  // back the same borrow, sees them needed (forks-adopt.ts).
  context.storage.transactionSync(() =>
    ForksSql.hold(context.sql, repoId, keys),
  );
  await context.ports.forks.borrow(networkId, repoId, keys);
  unchanged();
  context.storage.transactionSync(() => {
    ForksOps.addPacks(context.sql, packs, now);
    ForksSql.letGo(context.sql, repoId, keys);
    LfsBorrow.follow(context.sql, lender.repoId);
  });
  return [];
}

/**
 * POST /forks/merge-upstream, in a fork: the caller may write `branch` (can(), 1). "none" when the
 * branch has the parent's tip already, "fast-forward" when it moved to it or was created there,
 * "merge" when the engine made a merge commit of the two. 409 on conflicts (nothing changes), or
 * when the branch moved meanwhile; 422 when this isn't a fork or the parent has no such branch.
 */
async function mergeUpstream(
  access: Repo.ContextAccess,
  branch: string,
  now: number,
): Promise<Forks.MergedUpstream> {
  const ref = HEADS + branch;
  const { context } = access;
  const ours = RefsSql.select(context.sql, ref)?.oid;
  const allowed = await can(access, "contents:write", {
    ref,
    create: ours === undefined,
  });
  const { subject } = allowed;
  // The parent is read for the caller, who must read it there now (a fork outlives its owner's access).
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "merge-upstream reads the parent for a person or an agent",
    });
  // The caller's own claims go with the loan too (`caller`), which the lender decides by.
  const reader = allowed.act;
  const parentId = context.entity.parentId;
  const networkId = ForksSql.selectNetwork(context.sql);
  if (parentId === null || networkId === undefined)
    return invalid("repository", "this repository isn't a fork");
  const borrower: Forks.Borrower = {
    repoId: context.entity.repoId,
    visibility: context.entity.visibility,
  };
  const upstream = await context.ports.forks.upstream(
    parentId,
    borrower,
    networkId,
    branch,
    reader,
    sameCaller(callerOf(access), {
      accountId: subject.accountId,
      ownerId: subject.ownerId,
    }),
  );
  if (upstream === "unreadable")
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "you can't read this fork's parent repository",
    });
  if (upstream === "refused")
    return invalid("repository", "the parent isn't in this fork's network");
  const theirs = upstream.tip ?? null;
  if (theirs === null)
    return invalid("branch", "the parent has no branch " + branch);
  const done = (
    mergeType: Forks.MergedUpstream["mergeType"],
  ): Forks.MergedUpstream => ({ mergeType, branch, parentId });
  if (theirs === ours) return done("none");

  // Not public: what the parent's branch brings is carried into the merge's own pack (takePacks).
  const carry = borrower.visibility !== "public";
  const borrowed = await takePacks(
    context,
    networkId,
    borrower,
    { ...upstream, repoId: parentId },
    now,
  );
  const theirPacks = upstream.packs ?? [];

  // A path-limited writer: the change's paths, checked as a push's would be (the parent's packs are
  // listed here, or borrowed for the grant). A new branch's change is what it brings beyond the
  // default branch.
  const mainTip = RefsSql.select(
    context.sql,
    HEADS + context.entity.defaultBranch,
  )?.oid;
  if (allowed.paths.limited) {
    const from = ours ?? mainTip;
    const dry =
      from === undefined
        ? undefined
        : await context.ports.engine.code<
            CodeActions["mergeability"]["answer"]
          >(await grantWith(context, null, "code", borrowed), "mergeability", {
            ours: from,
            theirs,
            methods: [],
            paths: PATHS_CHECKED,
          });
    if (dry?.ok === false)
      throw new HttpError({
        status: dry.status === 422 ? 422 : 503,
        type: "unavailable",
        message: dry.message,
      });
    const changed = dry?.value.paths;
    const ok = allowed.paths.check(
      changed?.paths ?? [],
      changed !== undefined && !changed.truncated,
    );
    if (!ok.ok)
      throw new HttpError({ status: 403, type: "paths", message: ok.reason });
    // A new branch's paths count from where it leaves the default branch, as a push's do, and that
    // stands only when the commit there was a tip here (git-push-checks.ts pathRefusal): one in
    // the middle of the default branch's history may hold what this writer couldn't change.
    if (ours === undefined && mainTip !== undefined) {
      const where = await context.ports.engine.code<
        CodeActions["compare"]["answer"]
      >(await grantWith(context, null, "code", borrowed), "compare", {
        base: mainTip,
        head: theirs,
        page: 1,
        perPage: 1,
        files: false,
        hl: false,
      });
      if (!where.ok)
        throw new HttpError({
          status: where.status === 422 ? 422 : 503,
          type: "unavailable",
          message: where.message,
        });
      const base = where.value.mergeBase;
      if (base === null || !RefsSql.wasTip(context.sql, base).ok)
        throw new HttpError({
          status: 403,
          type: "paths",
          message:
            "the parent's " +
            branch +
            " starts from a commit that was never a branch's tip here, and your writes are limited to some paths: ask someone who can write the whole repository to sync it, or push it from the default branch's latest commit",
        });
    }
  }
  const linear = refusesMerges(
    MergeOps.rulesOn(context.sql, ref),
    allowed.role === "admin",
  );

  const receive = await BranchLand.hold(context);
  const login = subject.login ?? "githost";
  const identity = identityOf(
    login,
    subject.accountId,
    noreplyHost(context.env.PUBLIC_ORIGIN),
  );
  // Listed above, or borrowed and carried: the merge's pack then holds what the fork lacks.
  const granted = await grantWith(context, subject.accountId, "push", borrowed);
  // A new branch carries what the parent's tip reaches beyond the default branch. The engine finds
  // the tip in none of the packs it was given when they've changed since they were listed: nothing
  // is stored, and the branch isn't made to point at a commit the fork lacks.
  const adopted =
    ours === undefined && carry
      ? await context.ports.engine.adopt({
          ...granted,
          source: storageKey(parentId),
          from: [...borrowed],
          head: [theirs],
          have: mainTip === undefined ? [] : [mainTip],
          ancestor: null,
          key: receive.key,
          // Sized as what it reads: the parent's packs, whole.
          objects: theirPacks.reduce((n, p) => n + p.objects, 0),
          bytes: theirPacks.reduce((n, p) => n + p.bytes, 0),
        })
      : undefined;
  const made: Engine.Answer<EngineMerge> =
    ours !== undefined
      ? await context.ports.engine.code<EngineMerge>(granted, "merge", {
          ...(carry ? { carry: true } : {}),
          key: receive.key,
          ours,
          theirs,
          method: "merge",
          fastForward: true,
          dryRun: false,
          message: `Merge branch '${branch}' of its parent repository into ${branch}`,
          ...identity,
          now: Math.floor(now / 1000),
        })
      : adopted?.headMissing === true
        ? {
            ok: false,
            status: 409,
            message:
              "the parent's " + branch + " moved while it was read: try again",
          }
        : {
            ok: true,
            value: {
              oid: theirs,
              method: "fast-forward",
              conflicts: [],
              conflictsTotal: 0,
              rewritten: [],
              ...(adopted === undefined ? {} : { pack: { ...adopted } }),
            },
          };
  // Secret scanning: githost's own tokens in what the sync would store refuse it, nothing kept (land ends
  // the receive), and their holders' Accounts end them (repo/leaked.ts: 2 more subrequests, ≤13).
  const leaked = made.ok ? null : Leaked.foundIn(made.detail);
  const r: Engine.Answer<EngineMerge> =
    made.ok || leaked === null
      ? made
      : {
          ...made,
          message: (await Leaked.refusal(access, leaked, "a fork's sync"))
            .message,
        };

  // Judged as a push of the sync would be, when it moves the branch: the caller's role;
  // paths unknown here, so the engine reads the change (its pack, stored and not listed yet).
  let verdict: Verdict | null = null;
  if (
    r.ok &&
    r.value.conflicts.length === 0 &&
    r.value.method !== "up-to-date"
  ) {
    const judged = await PushHooksWrite.judgeWrite(access, {
      ref,
      old: ours ?? ZERO_OID,
      new: r.value.oid,
      admin: allowed.role === "admin",
      paths: null,
      // A fast-forward writes no pack (nothing the fork lacks to carry): none to name, or the engine
      // answers 404 for a key that was never stored.
      packs:
        r.value.pack !== undefined && r.value.pack.objects > 0
          ? [receive.key]
          : [],
    });
    if ("refused" in judged) {
      context.storage.transactionSync(() => {
        const taken = PacksSql.takeReceive(context.sql, receive.id);
        if (taken !== undefined)
          PacksActor.expireReceive(context, taken, "hooks refused", Date.now());
      });
      throw new HttpError({
        status: 422,
        type: "hooks",
        message: judged.refused,
      });
    }
    verdict = judged.verdict;
  }

  const write: Refs.Write = {
    act: allowed.act,
    reason: "merge",
    session: null,
  };
  const outcome = context.storage.transactionSync(() =>
    BranchLand.land(access, receive, r, {
      ref,
      ours,
      write,
      linear: linear ? "rebase this branch onto its parent's instead" : null,
      verdict,
      forced: false,
      skipped: allowed.skipped,
      past: allowed.past,
      from: parentId,
      conflicts:
        "There are merge conflicts with the parent's branch: merge it by hand",
    }),
  );
  if (typeof outcome === "string") return conflict(outcome);
  return done(
    outcome.method === "up-to-date"
      ? "none"
      : outcome.method === "fast-forward"
        ? "fast-forward"
        : "merge",
  );
}

export { mergeUpstream, standing, takePacks };

// PUT /pulls/:n/update-branch (GitHub's "Update branch"): the base's tip brought into the pull's
// head branch, by a merge commit or by replaying the head's commits on it. It holds what a push of
// the result would: can()'s contents:write on the head branch (a rebase's as a force push), path
// grants, linear history, githost's own tokens and the push hooks. The pull follows its head as on any
// push (RefsOps.apply).
//
// A path-limited writer is held to the whole change the pull makes against its base, as merging it
// would hold them, and only the base's tip: the base's own changes aren't theirs.
//
// A fork's head is the fork's to move: this repository answers what to ask it for (`Elsewhere`), and the
// front asks the fork as the same caller (MergeClient.updateBranch), which judges them itself
// (forks-update.ts). Both land through `takeIn`.
//
// Subrequests, a fixed bound: can() ≤2, the paths' dry runs ≤2 (1 for a base here), the Tenant's reserve 1,
// the directory's login ≤1, the engine's merge 1, the hooks ≤3, and on a githost token found ≤2 more. ≤12.
import type { CodeActions } from "@githost/engine/contract";
import { JOB_USER } from "@githost/github-shapes/users";
import { HttpError } from "@githost/lib/http-error";
import * as Acts from "../acts/acts.ts";
import { grantWith } from "../code/code-ops.ts";
import * as IssuesSql from "../issues/issues-sql.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as PacksSql from "../packs/packs-sql.ts";
import { visibleAmong } from "../packs/readable-ops.ts";
import { refusesMerges } from "../protection/protection-held.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as PushHooksWrite from "../pushhooks/pushhooks-write.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Refs from "../refs/refs.ts";
import { can, type Answer as CanAnswer } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import * as Leaked from "../repo/leaked.ts";
import * as BranchLand from "./branch-land.ts";
import * as MergeOps from "./merge-ops.ts";
import { identityOf, noreplyHost, pathsRefusal } from "./merge-path.ts";
import type * as Merge from "./merge.ts";

const HEADS = "refs/heads/";

function fail(status: number, type: string, message: string): never {
  throw new HttpError({ status, type, message });
}

/** GitHub's words for an `expected` that isn't the branch's tip. */
const MOVED_HEAD = "expected head sha didn't match current head ref.";

const invalid = (message: string): never => fail(422, "validation", message);

/**
 * Bring pull `number`'s base into its head branch. 422 with GitHub's words when the head isn't
 * `expected`, when the base has nothing new, and when the two conflict; 409 when the branch moved
 * while the engine worked. A refusal changes nothing. A head in a fork is answered with what to ask the
 * fork for.
 */
async function updateBranch(
  access: Repo.ContextAccess,
  number: number,
  req: Merge.UpdateBranch,
): Promise<Merge.UpdatedBranch | Merge.Elsewhere> {
  const { context } = access;
  const { sql, entity } = context;
  const pull =
    PullsSql.selectRow(sql, number) ??
    fail(404, "not-found", "pull request " + String(number) + " not found");
  const rebase = req.method === "rebase";
  const here = pull.headRepoId === entity.repoId;
  const ref = HEADS + pull.headRef;
  // Who may is asked before anything is said of the pull's state. A fork's branch is the fork's to
  // allow, so whoever reads the pull may ask where it is.
  const allowed =
    here || pull.topic !== null
      ? await can(
          access,
          "contents:write",
          here && pull.topic === null ? { ref, force: rebase } : {},
        )
      : await can(access, "pulls:read");
  if (pull.topic !== null)
    invalid(
      "this pull request was opened by a push to refs/for and has no head branch: push the updated commits there again",
    );
  if (
    pull.mergedAt !== null ||
    IssuesSql.selectRow(sql, number)?.state !== "open"
  )
    invalid("the pull request is closed");
  const baseRef = pull.baseRef.startsWith("refs/")
    ? pull.baseRef
    : HEADS + pull.baseRef;
  const short = baseRef.replace(/^refs\/heads\//, "");
  if (!here) {
    if (pull.headGoneAt !== null) invalid("the head branch doesn't exist");
    return {
      elsewhere: {
        repoId: pull.headRepoId,
        update: {
          branch: pull.headRef,
          base: { repoId: entity.repoId, branch: short },
          ...req,
        },
      },
    };
  }
  const ours = RefsSql.select(sql, ref)?.oid;
  if (ours === undefined) return invalid("the head branch doesn't exist");
  if (req.expected !== undefined && req.expected !== ours) invalid(MOVED_HEAD);
  const theirs = RefsSql.select(sql, baseRef)?.oid;
  if (theirs === undefined) return invalid("the base branch doesn't exist");
  if (allowed.paths.limited) {
    const base = RefsSql.wasTip(sql, theirs);
    if (!base.ok) fail(403, "forbidden", base.why);
  }
  return updated(
    await takeIn(access, allowed, {
      branch: pull.headRef,
      base: short,
      ours,
      theirs,
      method: req.method,
      borrowed: [],
      judges: ["branch"],
      // What another branch brings is held to whoever pushed it, as `addsToHead` holds the head's.
      under:
        baseRef === HEADS + entity.defaultBranch
          ? null
          : (RefsSql.selectPushAct(sql, baseRef, theirs) ?? Acts.nobody),
    }),
  );
}

/** What a branch here takes in: `theirs`, a base branch's tip, here or in another repository. */
interface Take {
  readonly branch: string;
  /** The base branch's name, for the merge's message. */
  readonly base: string;
  readonly ours: Repo.Oid;
  readonly theirs: Repo.Oid;
  readonly method: Merge.UpdateBranch["method"];
  /**
   * The packs `theirs` is read from when this repository doesn't list them: what it brings is then
   * carried into the update's own pack.
   */
  readonly borrowed: readonly string[];
  /** The repository `theirs` is in, when it isn't this one. */
  readonly from?: number | undefined;
  /**
   * Whose changes are held to the caller's paths: the branch's own, as merging it would hold them, or what
   * the base brings. A base in another repository was never judged here, and one the caller publishes
   * (wiki/wiki-publish.ts) is theirs to answer for; one a pull request names was judged as it was pushed.
   */
  readonly judges: readonly ("branch" | "base")[];
  /** The merge's message; absent: "Merge branch …", as git's. */
  readonly message?: string | undefined;
  /** What to do instead where the branch takes no merge commit; absent: a rebase, which this can do too. */
  readonly linear?: string | undefined;
  /** Whose limits the new head is held to beside the caller's; null: nobody's. */
  readonly under: Acts.Def | null;
}

/** What came of a `Take`: landed, or nothing changed and why. */
type Taken =
  | Merge.UpdatedBranch
  /** The branch has all of the base already. */
  | { readonly nothing: true }
  /** Both changed the same lines: the first 100 paths. */
  | { readonly conflicts: readonly string[] };

/** `taken` as an update of a pull's branch answers it, in GitHub's words. */
function updated(taken: Taken): Merge.UpdatedBranch {
  if ("nothing" in taken)
    return invalid("There are no new commits on the base branch.");
  // GitHub's words: gh looks for them.
  if ("conflicts" in taken)
    return invalid("merge conflict between base and head");
  return taken;
}

/** `take` brought into its branch, judged as `allowed`'s push of it; the caller has asked can(). */
async function takeIn(
  access: Repo.ContextAccess,
  allowed: CanAnswer,
  take: Take,
): Promise<Taken> {
  const { context } = access;
  const { sql } = context;
  const { ours, theirs, borrowed, method } = take;
  const rebase = method === "rebase";
  const ref = HEADS + take.branch;
  const carry = borrowed.length > 0;
  const changes = take.judges.map((whose) =>
    whose === "branch"
      ? { baseRef: HEADS + take.base, head: ours, tip: theirs }
      : { baseRef: ref, head: theirs, tip: ours },
  );
  for (const change of changes) {
    const paths = await pathsRefusal(access, allowed.paths, change, borrowed);
    if (paths !== null)
      fail(
        paths.status,
        paths.status === 403 ? "forbidden" : paths.type,
        paths.message,
      );
  }

  const { subject } = allowed;
  const id = subject.accountId;
  const login =
    id === null
      ? JOB_USER.login
      : (subject.login ??
        (await context.ports.directory.logins([id])).get(id) ??
        fail(403, "forbidden", "a commit needs an account with a login"));
  const linear = refusesMerges(
    MergeOps.rulesOn(sql, ref),
    allowed.role === "admin",
  );
  const granted = await grantWith(context, id, "push", borrowed);

  const receive = await BranchLand.hold(context);
  // Until the landing transaction takes the receive, a failure ends it here.
  const end = (reason: string): void =>
    context.storage.transactionSync(() => {
      const taken = PacksSql.takeReceive(sql, receive.id);
      if (taken !== undefined)
        PacksActor.expireReceive(context, taken, reason, Date.now());
    });
  try {
    const r = await context.ports.engine.code<CodeActions["merge"]["answer"]>(
      granted,
      "merge",
      {
        key: receive.key,
        ...(carry ? { carry: true } : {}),
        ours,
        theirs,
        // Replays the branch's commits on the base, where a merge adds the base to the branch.
        method: rebase ? "rebase-onto" : "merge",
        // A rebase that could fast-forward has nothing to replay. A merge always makes its commit.
        fastForward: rebase,
        dryRun: false,
        message:
          take.message ?? `Merge branch '${take.base}' into ${take.branch}\n`,
        ...identityOf(
          login,
          id ?? JOB_USER.id,
          noreplyHost(context.env.PUBLIC_ORIGIN),
        ),
        now: Math.floor(Date.now() / 1000),
      },
    );
    if (!r.ok) {
      const leaked = Leaked.foundIn(r.detail);
      if (leaked !== null)
        throw await Leaked.refusal(access, leaked, "an update of a branch");
      // What the base brings is past what one call may store here (`carry`'s limit).
      if (
        r.status === 422 &&
        Reflect.get(Object(r.detail), "cap") === "objects"
      )
        return invalid(
          "the base's new commits are more than one update can bring into this fork: fetch the base, merge or rebase the branch yourself, and push it",
        );
      if (r.status === 422) return invalid(r.message);
      return fail(503, "unavailable", "engine: " + r.message);
    }
    const out = r.value;
    if (out.conflicts.length > 0) {
      end("conflicts");
      return { conflicts: out.conflicts };
    }
    if (
      out.method === "up-to-date" ||
      out.method === "fast-forward" ||
      out.oid === theirs
    ) {
      end("nothing new");
      return { nothing: true };
    }
    const judged = await PushHooksWrite.judgeWrite(access, {
      ref,
      old: ours,
      new: out.oid,
      admin: allowed.role === "admin",
      paths: null,
      packs: [receive.key],
    });
    if ("refused" in judged) return fail(422, "hooks", judged.refused);
    const visible = visibleAmong(context, [ours, theirs]);
    const act = { ...allowed.act, login };
    const write: Refs.Write = {
      act: take.under === null ? act : Acts.heldTo(act, take.under),
      reason: "push",
      session: null,
      addsToHead: true,
      ...(visible.has(ours) && visible.has(theirs)
        ? { visibleOnly: true }
        : {}),
    };
    const done = context.storage.transactionSync(() =>
      BranchLand.land(access, receive, r, {
        ref,
        ours,
        write,
        linear: linear
          ? (take.linear ?? "update it with a rebase instead")
          : null,
        verdict: judged.verdict,
        forced: rebase,
        skipped: allowed.skipped,
        past: allowed.past,
        from: take.from,
        conflicts: "merge conflict between base and head",
      }),
    );
    if (typeof done === "string") return fail(409, "conflict", done);
    return { oid: out.oid, method };
  } catch (error) {
    end("update refused");
    throw error;
  }
}

export type { Taken };
export { MOVED_HEAD, takeIn, updateBranch, updated };

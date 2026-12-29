// The pack jobs' ops: a job is one message that starts it, a job row, and one message that ends it.
//
// 1. A pack insert marks a repack due when repackPlan says so (noteInsert, in the insert's
//    transaction), and enqueues packs/repack when the mark goes from unset to set.
// 2. packs/repack clears the mark, re-reads the live list, plans, and records the job (running, with
//    its deadline) beside a packs/swap scheduled at the deadline, in one transaction; then asks
//    EngineDomain to start it under a job grant (one subrequest), and returns on its 202. At most
//    one job runs: a second start finds it and returns, and its swap marks the next.
// 3. The engine reports on githost-pack-jobs; repo's consumer hands it to POST /packs/jobs/:job_id,
//    which records it on a running job only (a repeat or a late one changes nothing) and enqueues
//    packs/swap.
// 4. packs/swap holds the queue for one transaction, no await (a rewrite's first checks its roots, a
//    page a message, sending itself again until the last): it re-validates against what landed
//    while the job ran (every merged pack still listed, the repository not deleted), then swaps
//    (inputs to pack_garbage, the output listed) or refuses (the output to garbage).
//    A job still running past its deadline is refused the same way.
//
// While a job runs the live list is unchanged and the output isn't listed, so reads and pushes see
// the old packs; a push checked against them stays valid after the swap, since a repack drops only
// duplicates. A copy a read by id is given nowhere else is kept, and counted (selected in main.rs).
import { wordsShown } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import type {
  CoverTimes,
  PackJobReport,
  PartedPack,
  MergeResult,
} from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import { fetched } from "@githost/engine/client";
import * as GithubCode from "../github-import/github-code.ts";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import type * as Repo from "../repo/repo.ts";
import {
  JOB_DEADLINE_MS,
  type RepackMessage,
  type SwapMessage,
} from "./jobs.ts";
import { MAX_MERGE } from "./jobs-table.ts";
import * as RepoSql from "../repo/repo-sql.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as PacksSql from "./packs-sql.ts";
import * as OrphansOps from "./orphans-ops.ts";
import * as ReclaimOps from "./reclaim-ops.ts";
import * as CoverOps from "./cover-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as SearchOps from "../search/search-ops.ts";
import * as MirrorOps from "../mirror/mirror-ops.ts";
import {
  MAX_STREAM_PACKS,
  REPACK_MAX_BYTES,
  isStray,
  mergedCut,
  objectsOf,
  repackPlan,
} from "./plan.ts";

type JobResult = PackJobReport["result"];

/**
 * The listed packs a repack may merge: those under this repository's own prefix. A fork's borrowed
 * packs stay its owner's: merging them would copy the parent's
 * objects into the fork's prefix. A pack's key starts `r<id>/`, so a repository without borrowed
 * packs keeps them all.
 */
function ownPacks(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[] = PacksSql.select(sql),
): PacksSql.Val[] {
  const repoId = RepoSql.select(sql)?.repoId;
  if (repoId === undefined) return [...packs];
  const prefix = storageKey(repoId) + "/";
  return packs.filter((p) => p.key.startsWith(prefix));
}

/**
 * The packs a repack may merge: its own, and none hidden, which holds
 * what no clone may be given and must never be merged into a pack one is.
 */
const mergeable = (
  sql: SqlStorage,
  packs?: readonly PacksSql.Val[],
): PacksSql.Val[] => ownPacks(sql, packs).filter((p) => !p.hidden);

/**
 * The packs no repack may merge now: a rewrite under way (reclaim's collect) holds its pick and
 * every pack before it in `packs`, which is all its stored output depends on (ReclaimOps staleOf).
 * So does what someone waits to see gone (ReclaimOps.owed): the packs whose unreachable bytes are
 * still to be rewritten out. Held packs count as frozen in the plan (repackPlan), so they also shrink
 * the others' share.
 */
function held(sql: SqlStorage, packs: readonly PacksSql.Val[]): Set<string> {
  const out = new Set<string>(ReclaimOps.owed(sql));
  const collect = PacksSql.selectCollect(sql);
  if (collect !== undefined) {
    const at = packs.findIndex((p) => p.key === collect.pick);
    for (const k of collect.older) out.add(k);
    for (const p of packs.slice(0, at + 1)) out.add(p.key);
  }
  return out;
}

/**
 * The merge due now among `own` (mergeable's), the held packs left out: indexes into `own`.
 *
 * A clone's cover, ready or being built, was built from the packs live when it was asked (its
 * `packs`), and a merge keeps it only if it takes none of them or only them (CoverOps.replaced); one
 * spanning the two drops the cover. So each set of packs alike to every cover (built from by the
 * same covers) is planned on its own, the largest first, the rest frozen; only when none is due is
 * the plan made over all of them, a merge that drops a cover. Holding a cover's packs outright, as
 * this once did, left a busy repository with nothing to merge at all: a rest was asked every minute
 * or two, each of all the packs then live (githost/githost, 2026-12-17: 1,926 packs, one repack in
 * three hours).
 */
function planned(
  sql: SqlStorage,
  own: readonly PacksSql.Val[],
): number[] | null {
  const keep = held(sql, own);
  const plan = (frozen: (p: PacksSql.Val) => boolean): number[] | null =>
    repackPlan(
      own.map((p) =>
        keep.has(p.key) || frozen(p) ? { ...p, bytes: Infinity } : p,
      ),
      MAX_STREAM_PACKS,
      REPACK_MAX_BYTES,
    );
  const builts = CoverOps.bound(sql).map((c) => new Set(c.packs));
  if (builts.length === 0) return plan(() => false);
  const classOf = (p: PacksSql.Val): string =>
    builts.map((b) => (b.has(p.key) ? "1" : "0")).join("");
  const sizes = new Map<string, number>();
  for (const p of own) sizes.set(classOf(p), (sizes.get(classOf(p)) ?? 0) + 1);
  for (const [alike] of [...sizes].sort((a, b) => b[1] - a[1])) {
    const within = plan((p) => classOf(p) !== alike);
    if (within !== null) return within;
  }
  return plan(() => false);
}

/**
 * After a pack is listed, in the same transaction: mark a repack due when one is, and enqueue
 * packs/repack only when the mark goes from unset to set.
 */
function noteInsert(sql: SqlStorage, now: number): void {
  // A frozen pack that may overlap older ones, never scanned: a merge never takes it in, so the
  // scan's exact count settles it, now rather than on reclaim's cadence. Any other such pack: the
  // scan measures the overlap on its cadence (reclaimPick's rule 3), which no deletion may ever mark.
  if (PacksSql.selectUnsettled(sql, REPACK_MAX_BYTES / 2))
    ReclaimOps.markReclaim(sql, now);
  else if (PacksSql.selectUnsettled(sql, 0)) ReclaimOps.noteReclaim(sql, now);
  // A borrowed pack's is its owner's to drop.
  if (ownPacks(sql).some((p) => p.stray !== undefined))
    ReclaimOps.noteStray(sql, now);
  noteRepack(sql, now);
}

/**
 * The hidden packs a repack may merge among themselves: its own, hidden, and unmarked. A push of saved
 * work to a public repository lists one, and a rewrite one or two (what only kept roots reach: a deleted
 * or moved ref's history, kept for undoing, a removed commit's). Nothing else ever took them out: a busy
 * repository that deletes refs all day held hundreds, every one listed in every plan, grant and swap
 * (githost/githost, 2026-12-17: 513 hidden of 520 listed). Merged only with each other, so nothing
 * hidden goes into a pack a clone is given, and the output is hidden as they were. A marked one (a
 * ref may reach into it: a fetch's grant lists it, packsFor) waits for the scan that clears it, so
 * a merge never widens what a grant lists.
 */

const hiddenMergeable = (
  sql: SqlStorage,
  packs?: readonly PacksSql.Val[],
): PacksSql.Val[] =>
  ownPacks(sql, packs).filter((p) => p.hidden && !isStray(p));

/**
 * `merge` (a plan's keys) on one side of the reachable set in force only (PacksSql.selectMergeSides),
 * and whether its packs were listed since that set. A merge of a pack that vouches for what it holds
 * with one that doesn't (only the set may vouch for it, or a refused push's) vouches for nothing
 * (swapRepack), so what it took from the first would be refused to a read by id until the next scan
 * ended: a wiki save that read its base by blob id just after such a merge was answered 404, and the
 * save 409 (the rows round, 2026-12-18). So a plan holding several sides merges one and leaves the
 * others listed as they are: the one of the most packs, the newer first, the packs on none going with
 * any. A side of one pack that overlaps nothing isn't worth a merge (repackPlan's rule); with none
 * worth one, nothing merges until the next scan, due now, puts the newer packs before the set. Only a
 * scan's swap moves the set, and no merge runs beside one (one job at a time).
 */
function unmixed(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
  merge: string[],
  now: number,
): { readonly merge: string[]; readonly since: boolean } | undefined {
  const { judged, fresh, marked } = PacksSql.selectMergeSides(sql, merge);
  const sides = [fresh, marked, judged].filter((s) => s.length > 0);
  if (sides.length < 2)
    return { merge, since: fresh.length > 0 || marked.length > 0 };
  const plans = sides.map((side) => {
    const others = new Set(sides.filter((s) => s !== side).flat());
    return {
      merge: merge.filter((k) => !others.has(k)),
      since: side !== judged,
    };
  });
  const overlaps = new Set(
    packs.filter((p) => p.duplicates > 0).map((p) => p.key),
  );
  const worth = (side: readonly string[]): boolean =>
    side.length > 1 || side.some((k) => overlaps.has(k));
  // A stable sort: of two as large, the newer.
  const next = plans
    .sort((a, b) => b.merge.length - a.merge.length)
    .find((p) => worth(p.merge));
  if (next === undefined) ReclaimOps.markReclaim(sql, now);
  return next;
}

/**
 * `packs` as a merge is planned over them: a merge's output that kept copies of what other packs hold
 * (swapRepack's `duplicates`) counts as overlapping nothing until a scan has measured it. Merged again
 * before, it would keep the same copies for the same reason, and be due again at once, without end;
 * the scan judges them, and the merge after it can leave them out. Reads a row a pack so marked.
 */
function asPlanned(
  sql: SqlStorage,
  packs: readonly PacksSql.Val[],
): readonly PacksSql.Val[] {
  const kept = packs.filter((p) => p.merged !== null && p.duplicates > 0);
  if (kept.length === 0) return packs;
  const scanned = new Set(
    PacksSql.selectScanned(
      sql,
      kept.map((p) => p.key),
    ),
  );
  return packs.map((p) =>
    p.merged !== null && p.duplicates > 0 && !scanned.has(p.key)
      ? { ...p, duplicates: 0 }
      : p,
  );
}

/**
 * The merge due now, or undefined: of the packs a clone is given (planned), and when none is due,
 * of the unmarked hidden ones among themselves, the held packs frozen as ever; either on one side
 * of the reachable set in force (unmixed). `since`: its packs were listed since that set.
 *
 * More hidden ones than MAX_STREAM_PACKS go first: a repository pushed to without a stop always has a
 * visible merge due, and each rewrite lists a hidden pack, so they piled up, a row each on every push,
 * for as long as it was busy (githost/githost#651). One merge of theirs lasts that many rewrites.
 */
function nextMerge(
  sql: SqlStorage,
  listed: readonly PacksSql.Val[],
  now: number,
):
  | {
      readonly merge: string[];
      readonly since: boolean;
      readonly hidden: boolean;
    }
  | undefined {
  const packs = asPlanned(sql, listed);
  const keys = (own: readonly PacksSql.Val[], plan: readonly number[]) =>
    plan.flatMap((i) => {
      const p = own[i];
      return p === undefined ? [] : [p.key];
    });
  const hidden = hiddenMergeable(sql, packs);
  const ofHidden = () => {
    const keep = held(sql, packs);
    const plan = repackPlan(
      hidden.map((p) => (keep.has(p.key) ? { ...p, bytes: Infinity } : p)),
      MAX_STREAM_PACKS,
      REPACK_MAX_BYTES,
    );
    // The oldest first, at most MAX_MERGE a job, as a visible merge: hundreds wait on a busy
    // repository, and each merged is an index the engine opens. The output lists after them, so the
    // next round takes the next oldest rather than merging it again.
    if (plan === null) return undefined;
    const merge = keys(hidden, plan.slice(0, MAX_MERGE));
    const next = unmixed(sql, packs, merge, now);
    return next === undefined ? undefined : { ...next, hidden: true };
  };
  if (hidden.length > MAX_STREAM_PACKS) {
    const next = ofHidden();
    if (next !== undefined) return next;
  }
  const own = mergeable(sql, packs);
  const plan = planned(sql, own);
  if (plan === null) return ofHidden();
  const next = unmixed(sql, packs, keys(own, plan.slice(0, MAX_MERGE)), now);
  return next === undefined ? undefined : { ...next, hidden: false };
}

/**
 * Mark a repack due when one is, and enqueue packs/repack only when the mark goes from unset to
 * set: after an insert, and after a reclaim or index job ends, since packs/repack clears the mark
 * and returns while such a job runs. Beside a job it plans nothing: no merge can start until the job
 * ends, and its end plans over every pack listed by then. A plan reads up to three rows a pack listed,
 * and packs pile up just while a job runs, so each push beside one cost more than the last for a mark
 * packs/repack only cleared. (A job that never started ends without planning: its retry's end does,
 * or the next insert.)
 *
 * Past MAX_MERGE packs listed it's queued in the foreground, called before the job's other ends so it
 * goes ahead of their next step. A removal's or a person's reclaim queues one step after another in
 * the foreground, and a merge in the background found each next job running: with people pushing
 * all the while, nothing merged until the removal ended, and every push read every pack listed, 1,370
 * of them on a receive's start four minutes in (githost/githost#651).
 */
function noteRepack(sql: SqlStorage, now: number): void {
  if (PacksSql.selectJobRunning(sql)) return;
  const packs = PacksSql.select(sql);
  if (nextMerge(sql, packs, now) === undefined) return;
  if (PacksSql.markWork(sql, "repack", now))
    QueueSql.enqueue<RepackMessage>(
      sql,
      { type: "packs/repack" },
      {
        priority:
          packs.length > MAX_MERGE
            ? Queue.PRIORITY_FOREGROUND
            : Queue.PRIORITY_BACKGROUND,
      },
    );
}

/**
 * packs/repack: start the planned merge as a Container job. The mark clears first, so a drop leaves
 * the next insert, or the end of the job that stopped it, free to set it again. A start that fails
 * ends its job and throws: the message's retry plans again.
 *
 * Beside a rewrite under way (its collect record, kept from its first start until its swap or its
 * drop, across every start again), its pick and the packs older than it stay out of the merge: a
 * merge of any of them makes what it stored stale (staleOf), and a repository that merged them
 * between its starts would never finish one. The newer packs merge as ever (held), as do packs beside a clone's cover.
 */
async function repack(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const now = Date.now();
  const started = context.storage.transactionSync(() => {
    PacksSql.clearWork(sql, "repack");
    if (context.entity.state !== "live" || PacksSql.selectJobRunning(sql))
      return undefined;
    const packs = PacksSql.select(sql);
    // Held packs count as frozen (held). Holding every repack for the rewrite instead let a busy
    // repository's pushes pile up while a rewrite of a large pack kept missing its deadline, and
    // every clone then went to the engine (githost/program, 2026-12-16: 61 packs).
    const next = nextMerge(sql, packs, now);
    // Nothing to merge: a reclaim step that let this go first (ReclaimOps.reclaim) goes now.
    if (next === undefined) {
      ReclaimOps.afterJob(sql, now);
      return undefined;
    }
    const { merge, since, hidden } = next;
    // Each pack it merges is one of the message's items (packs-actor.ts's rows for packs/repack).
    countItems(merge.length);
    const key = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.pack`;
    const job: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: "repack",
      inputs: merge,
      outputKey: key,
      startedAt: now,
      deadline: now + JOB_DEADLINE_MS,
    };
    PacksSql.insertJob(sql, job);
    OrphansOps.noteWriter(sql, now);
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: job.jobId },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.deadline },
    );
    // A merge of packs listed since the set is told what a read by id is given, so it leaves out only
    // what a pack beside it vouches for. The set alone vouches for any other merge's, whichever pack
    // holds it. A marked pack's too: a ref may come to reach it while the job runs (reachStray).
    const readable = since ? PacksSql.selectReadable(sql) : undefined;
    // A merge leaves out what a pack it's given holds. A merge of the packs a clone is given is
    // given no hidden one, so it leaves out nothing only a hidden pack holds. A merge of hidden
    // packs is given every pack: what it leaves out stays in a pack listed still, visible or not.
    // The ones it isn't given are named apart: the engine drops its copies of packs no longer live after
    // a merge, and dropped these each time, to be fetched again by the next read or scan (githost#411).
    const given = hidden ? packs : packs.filter((p) => !p.hidden);
    const apart = hidden ? [] : packs.filter((p) => p.hidden);
    const beside = new Set(given.map((p) => p.key));
    for (const k of merge) beside.delete(k);
    return {
      job,
      packs,
      given,
      work: {
        kind: "repack",
        merge,
        key,
        ...(apart.length > 0 ? { apart: apart.map((p) => p.key) } : {}),
        ...(readable === undefined
          ? {}
          : {
              readable: {
                ...readable,
                fresh: readable.fresh.filter((k) => beside.has(k)),
              },
            }),
      } as const,
    };
  });
  if (started === undefined) return;
  const { job, packs, given, work } = started;
  try {
    const accepted = await context.ports.engine.startJob({
      ...(await grantFor(context, "job", null, given)),
      // The repository's objects and bytes, which size its engine (engine-size.ts).
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: job.jobId,
      job: work,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    context.storage.transactionSync(() => {
      refuse(
        context,
        job.jobId,
        "not started: " + messageOf(error),
        Date.now(),
      );
      ReclaimOps.afterJob(sql, Date.now());
      SearchOps.afterJob(sql, Date.now());
      RemovalOps.afterJob(sql, Date.now());
    });
    throw error;
  }
}

/**
 * A report, as POST /packs/jobs/:job_id has it: recorded on a running job, with its swap enqueued.
 * The job's state after, or undefined for a job this repository never started.
 */
function recordReport(
  context: Repo.Context,
  jobId: string,
  report: PackJobReport,
): PacksSql.JobState | undefined {
  const { sql } = context;
  return context.storage.transactionSync(() => {
    const job = PacksSql.selectJob(sql, jobId);
    // A clone's cover runs beside the pack jobs, with a table of its own.
    if (job === undefined) return CoverOps.recordReport(sql, jobId, report);
    if (job.kind !== report.kind)
      throw new HttpError({
        status: 422,
        type: "validation",
        message: `job ${jobId} is a ${job.kind}, not a ${report.kind}`,
      });
    const result = heldToRoots(job, report);
    if (!PacksSql.reportJob(sql, jobId, JSON.stringify(result)))
      return job.state;
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId },
      // Any job's: reclaim waits for the one running, whatever it is.
      { priority: ReclaimOps.stepPriority(sql) },
    );
    return "reported";
  });
}

/**
 * A scan's, rewrite's or check's result, held to the roots it was sent: unless the report says the
 * engine was given exactly those (the object, the count and the digest), it's taken as a failure, so
 * nothing is swapped in from it. An EngineDomain that read the object and not its delta can't say
 * the same: the job is refused and tried again, rather than drop what the delta adds (a push
 * between the stored list and the job).
 */
function heldToRoots(
  job: PacksSql.JobVal,
  report: PackJobReport,
): PackJobReport["result"] {
  const { result } = report;
  if (
    !result.ok ||
    (job.kind !== "scan" && job.kind !== "rewrite" && job.kind !== "check")
  )
    return result;
  const sent = job.rootsSent;
  const read = report.roots;
  if (sent === null)
    return { ok: false, error: "its roots weren't recorded as sent" };
  if (read === undefined)
    return {
      ok: false,
      error: "the engine didn't say which roots it was given",
    };
  if (
    read.key !== sent.key ||
    read.count !== sent.count ||
    read.digest !== sent.digest
  )
    return {
      ok: false,
      error: `the engine was given other roots (${read.key}, ${String(read.count)}) than it was sent (${sent.key}, ${String(sent.count)})`,
    };
  return result;
}

/**
 * What a rewrite about to be swapped in was given wrong (ReclaimOps.wrongPage), undefined when it
 * wasn't checked: another job, or one that will be refused whatever the list says. A rewrite that
 * wasn't checked is never swapped in (ReclaimOps.swapRewrite). One page a message: with more to
 * check and nothing wrong yet, packs/swap is sent again from where this page ended, and "again" says
 * so. The last page and the swap are one message, as they were one turn when the check looped. A
 * rewrite whose roots keep moving is refused at its swap, as before (swapRewrite's rootsChanged and
 * its count of refusals).
 */
function wrongFor(
  context: Repo.Context,
  message: SwapMessage,
): readonly string[] | undefined | "again" {
  const { sql } = context;
  const job = PacksSql.selectJob(sql, message.jobId);
  if (job?.kind !== "rewrite" || job.state !== "reported") return undefined;
  if (context.entity.state !== "live") return undefined;
  const after = message.after ?? "";
  // Asked once, at the start, to spare the pages: the swap asks again in its own transaction.
  if (after === "" && ReclaimOps.rootsChanged(sql, context.entity))
    return undefined;
  const { wrong, next } = ReclaimOps.wrongPage(sql, context.entity, after);
  if (wrong.length > 0 || next === undefined) return wrong;
  context.storage.transactionSync(() => {
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: job.jobId, after: next },
      { priority: ReclaimOps.stepPriority(sql) },
    );
  });
  return "again";
}

/**
 * packs/swap: one transaction, after a rewrite's roots are checked, a page a message. A job ended
 * already, or running before its deadline, is left as it is; else it swaps or is refused. Never
 * throws: every failure is a refusal, recorded.
 */
async function swap(
  context: Repo.Context,
  message: SwapMessage,
): Promise<void> {
  const { sql } = context;
  const wrong = wrongFor(context, message);
  if (wrong === "again") return;
  context.storage.transactionSync(() => {
    const now = Date.now();
    const job = PacksSql.selectJob(sql, message.jobId);
    if (job === undefined) return;
    // Its items are the packs it may retire, each a row out of packs and pack_live and one into
    // pack_garbage, which deletes it after its keep (packs-actor.ts's rows for packs/swap).
    countItems(job.inputs.length);
    if (job.state === "running") {
      if (now >= job.deadline) {
        refuse(context, job.jobId, "no report by its deadline", now);
        logSwap(context, job, now);
        RemovalOps.swapped(context, job.jobId, now);
        if (job.kind !== "repack") noteRepack(sql, now);
        ReclaimOps.afterJob(sql, now);
        SearchOps.afterJob(sql, now);
        RemovalOps.afterJob(sql, now);
        MirrorOps.afterJob(sql, now);
      }
      return;
    }
    if (job.state !== "reported") return;
    let result: JobResult;
    try {
      result = parseResult(JSON.parse(job.result ?? "null"));
    } catch (error) {
      refuse(context, job.jobId, "report: " + messageOf(error), now);
      RemovalOps.swapped(context, job.jobId, now);
      return;
    }
    if (!result.ok) refuse(context, job.jobId, "engine: " + result.error, now);
    else if (
      context.entity.state !== "live" &&
      // A check changes nothing, so a repository that can still be restored takes its answer.
      !(result.kind === "check" && context.entity.state === "deleted")
    ) {
      if (result.kind === "rewrite")
        for (const x of result.value.extras)
          PacksSql.insertGarbage(sql, x.key, "job refused", now);
      refuse(context, job.jobId, "the repository is being deleted", now);
    } else if (result.kind === "cover") {
      // A cover is never one of pack_jobs' (cover-ops.ts keeps its own): what it stored goes.
      PacksSql.insertGarbage(sql, result.value.key, "not a pack job's", now);
      refuse(context, job.jobId, "a cover's report for a pack job", now);
    } else if (result.kind === "check" || result.kind === "reaches")
      // Read-only: its answer stays on the row (pack_jobs.result) for whoever asked.
      PacksSql.endJob(sql, job.jobId, "swapped", null);
    else if (result.kind === "index")
      SearchOps.swapIndex(context, job, result.value, now);
    else if (result.kind === "fetch") {
      // Kept as it was reported, its pack this job's still, until the copy's next step lands it.
      if (GithubCode.ended(sql, job.jobId, now)) return;
      refuse(context, job.jobId, "the copy that began it has ended", now);
    } else if (result.kind === "mirror")
      MirrorOps.swapMirror(context, job, result.value, now);
    else if (result.kind === "scan")
      ReclaimOps.swapScan(sql, context.entity.repoId, job, result.value, now);
    else if (result.kind === "rewrite") {
      if (
        ReclaimOps.swapRewrite(
          sql,
          context.entity,
          job,
          result.value,
          wrong,
          now,
        )
      ) {
        // The rewrite's packs hold part of what its pick did: a cover built from it stands.
        CoverOps.replaced(
          sql,
          job.inputs,
          [
            ...(result.value.objects > 0 ? [result.value.key] : []),
            ...result.value.extras.map((x) => x.key),
            ...(result.value.kept === null ? [] : [result.value.kept.key]),
          ],
          now,
          "rewrite",
        );
        noteInsert(sql, now);
      }
    } else swapRepack(context, job, result.value, now);
    logSwap(context, job, now);
    // A reclaim step or an index build that found this job running goes now, and a repack that
    // did (a repack's own swap marks the next, and its refusal waits for an insert). A removal's
    // look leaves `looking` first, so another can be asked.
    RemovalOps.swapped(context, job.jobId, now);
    if (job.kind !== "repack") noteRepack(sql, now);
    ReclaimOps.afterJob(sql, now);
    SearchOps.afterJob(sql, now);
    RemovalOps.afterJob(sql, now);
    MirrorOps.afterJob(sql, now);
  });
  await ReclaimOps.foldLong(context);
}

/**
 * One line for each job's swap, whatever ended it: its outcome, how long since it started, and the
 * list it leaves, so an operator can follow a repository's storage from the log alone. A rewrite
 * collected again, a repack refused and a merge that lands all read alike here, and nothing else
 * said them (githost/githost, 2026-12-17: the pack count crept, and no line said which jobs swapped).
 */
function logSwap(
  context: Repo.Context,
  job: PacksSql.JobVal,
  now: number,
): void {
  const { sql } = context;
  const ended = PacksSql.selectJob(sql, job.jobId);
  if (ended === undefined) return;
  const packs = PacksSql.select(sql);
  const hidden = packs.filter((p) => p.hidden).length;
  const marked = packs.filter((p) => !p.hidden && isStray(p)).length;
  const kept = held(sql, packs).size;
  const outcome =
    ended.state === "refused"
      ? `refused: ${ended.lastError ?? "no reason recorded"}`
      : ended.state;
  console.info(
    `packs: r${String(context.entity.repoId)} swap ${job.kind} ${job.jobId} ${outcome}, ${String(Math.round((now - job.startedAt) / 1000))} s after its start; ${String(packs.length)} listed (${String(hidden)} hidden, ${String(marked)} marked, ${String(kept)} held by a rewrite)`,
  );
}

/** A repack's swap: every merged pack still listed, and the output the key it was given. */
function swapRepack(
  context: Repo.Context,
  job: PacksSql.JobVal,
  value: MergeResult,
  now: number,
): void {
  const { sql } = context;
  const live = PacksSql.select(sql);
  const listed = new Set(live.map((p) => p.key));
  const gone = job.inputs.filter((k) => !listed.has(k));
  if (gone.length > 0) {
    refuse(context, job.jobId, "no longer listed: " + gone.join(", "), now);
    return;
  }
  if (value.key !== job.outputKey) {
    refuse(context, job.jobId, "the engine stored " + value.key, now);
    return;
  }
  const inputs = new Set(job.inputs);
  // Hidden packs merge only among themselves (hiddenMergeable), and a pack's hidden flag changes
  // only with its key (a rewrite's replaceInPlace), so its inputs are all hidden or none is.
  const hiddenIn = live.filter((p) => inputs.has(p.key) && p.hidden).length;
  if (hiddenIn !== 0 && hiddenIn !== inputs.size) {
    refuse(context, job.jobId, "its packs are hidden and visible both", now);
    return;
  }
  const hidden = hiddenIn > 0;
  // A hidden pack is never streamed, so the output of hidden ones has no cut to keep.
  const cut = hidden
    ? null
    : mergedCut(
        live,
        inputs,
        new Set(PacksSql.selectLive(sql).map((p) => p.key)),
      );
  // A merge drops no object, so it holds every stray tip its inputs did.
  const stray = live.flatMap((p) => (inputs.has(p.key) ? (p.stray ?? []) : []));
  // Nor anything the reachable set in force judged unreachable: listed now, the output would vouch
  // for it to a read by id. So it's one the set alone vouches for. It never also takes a pack that
  // vouches for what it holds (unmixed), which a read by id would be refused until the next scan; its
  // inputs were on one side when it started, and a mark cleared since can have parted them.
  const { judged, fresh, marked } = PacksSql.selectMergeSides(sql, job.inputs);
  if ([judged, fresh, marked].filter((s) => s.length > 0).length > 1) {
    refuse(
      context,
      job.jobId,
      "a read by id is given what some of its packs hold, and not the others",
      now,
    );
    return;
  }
  const duplicates = value.duplicates ?? 0;
  ReclaimOps.noteMerged(sql, job.inputs);
  for (const k of job.inputs) PacksSql.deletePack(sql, k);
  PacksSql.insertGarbageAll(sql, job.inputs, PacksSql.REPACKED, now);
  // Objects kept packs hold were left out, but those no read by id is given there (`duplicates`), so
  // beside those it overlaps none of them; `merged` names what it
  // holds, so a push the engine checked against the packs it replaced isn't counted as overlapping
  // it (Overlap).
  if (value.objects > 0)
    PacksSql.insert(
      sql,
      {
        key: value.key,
        objects: value.objects,
        bytes: value.bytes,
        agent: "githost",
        cut,
        merged: job.inputs,
        stray,
        judged: judged.length > 0,
        ...(hidden ? { hidden: true } : {}),
      },
      {
        kind: "counted",
        duplicates,
        against: PacksSql.select(sql).map((p) => p.key),
      },
      now,
    );
  else PacksSql.insertGarbage(sql, value.key, "repack stored nothing", now);
  // The packs' bytes changed (PacksSql counts them): the payer hears within the hour.
  StoredSql.queueSettle(sql, 0);
  // Until a scan judges the copies it kept, the engine builds every clone: soon, not once a day.
  if (duplicates > 0) ReclaimOps.noteStray(sql, now);
  // A cover built from every merged pack is built from the output now: it holds what they did.
  CoverOps.replaced(
    sql,
    job.inputs,
    value.objects > 0 ? [value.key] : [],
    now,
    "merge",
  );
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  noteInsert(sql, now);
}

/**
 * End a job refused: its output, if it named one, is garbage (deleting a key never stored is
 * harmless). A repack's refusal doesn't mark the next repack: the next pack insert does, so an
 * engine that keeps failing isn't asked again at once.
 */
function refuse(
  context: Repo.Context,
  jobId: string,
  reason: string,
  now: number,
): void {
  const job = PacksSql.selectJob(context.sql, jobId);
  if (job === undefined) return;
  console.warn(
    `packs: job ${jobId} (${job.kind}) of r${String(context.entity.repoId)} refused: ${wordsShown(reason)}`,
  );
  PacksSql.endJob(context.sql, jobId, "refused", reason);
  // A rewrite's key stays while reclaim will collect it again (reclaim-collect): the engine keeps
  // the job by key, and the next start of it collects what's stored.
  if (
    job.outputKey !== null &&
    PacksSql.selectCollect(context.sql)?.key !== job.outputKey
  )
    PacksSql.insertGarbage(context.sql, job.outputKey, "job refused", now);
  if (job.kind === "index") SearchOps.refused(context.sql, reason, now);
  else if (job.kind === "scan" || job.kind === "rewrite")
    ReclaimOps.refused(context.sql, job.kind, now);
  else if (job.kind === "mirror") MirrorOps.refused(context, job, reason, now);
  else if (job.kind === "fetch") GithubCode.ended(context.sql, job.jobId, now);
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

const count = (v: unknown): v is number =>
  typeof v === "number" && Number.isSafeInteger(v) && v >= 0;

/** A report's result, checked as far as a swap reads it; a 400 when it isn't one. */
function parseResult(v: unknown): JobResult {
  const bad = (message: string): never => {
    throw new HttpError({ status: 400, type: "contract", message });
  };
  if (!isRecord(v)) return bad("result must be an object");
  if (v.ok === false)
    return typeof v.error === "string"
      ? { ok: false, error: v.error }
      : bad("a failed result names its error");
  if (v.ok !== true) return bad("result.ok must be a boolean");
  const value = v.value;
  if (!isRecord(value)) return bad("result.value must be an object");
  switch (v.kind) {
    case "fetch":
      return { ok: true, kind: "fetch", value: fetched(value) };
    case "mirror":
      return { ok: true, kind: "mirror", value: MirrorOps.resultOf(value) };
    case "repack":
    case "rewrite":
      if (
        typeof value.key !== "string" ||
        !count(value.objects) ||
        !count(value.bytes)
      )
        return bad("a stored pack names its key, objects and bytes");
      if (value.duplicates !== undefined && !count(value.duplicates))
        return bad("a merge's duplicates are a count");
      return v.kind === "repack"
        ? {
            ok: true,
            kind: "repack",
            value: {
              key: value.key,
              objects: value.objects,
              bytes: value.bytes,
              duplicates: value.duplicates,
            },
          }
        : {
            ok: true,
            kind: "rewrite",
            value: {
              key: value.key,
              objects: value.objects,
              bytes: value.bytes,
              deduplicated: count(value.deduplicated) ? value.deduplicated : 0,
              extras: Array.isArray(value.extras)
                ? value.extras.map((x: unknown) =>
                    isRecord(x) &&
                    typeof x.key === "string" &&
                    count(x.objects) &&
                    count(x.bytes) &&
                    (x.hidden === undefined || typeof x.hidden === "boolean")
                      ? {
                          key: x.key,
                          objects: x.objects,
                          bytes: x.bytes,
                          ...(x.hidden === true ? { hidden: true } : {}),
                        }
                      : bad(
                          "a rewrite's extras name their key, objects and bytes",
                        ),
                  )
                : bad("a rewrite's report lists its extras"),
              kept:
                value.kept === null
                  ? null
                  : isRecord(value.kept) &&
                      typeof value.kept.key === "string" &&
                      count(value.kept.objects) &&
                      count(value.kept.bytes)
                    ? {
                        key: value.kept.key,
                        objects: value.kept.objects,
                        bytes: value.kept.bytes,
                      }
                    : bad(
                        "a rewrite's kept pack is null, or names its key, objects and bytes",
                      ),
            },
          };
    case "scan":
      if (!Array.isArray(value.packs))
        return bad("a scan's report lists its packs");
      return {
        ok: true,
        kind: "scan",
        value: {
          packs: value.packs.map((p: unknown) =>
            isRecord(p) &&
            typeof p.key === "string" &&
            count(p.bytes) &&
            count(p.live) &&
            count(p.unreachable) &&
            count(p.duplicates) &&
            count(p.hidden)
              ? {
                  key: p.key,
                  bytes: p.bytes,
                  live: p.live,
                  unreachable: p.unreachable,
                  hidden: p.hidden,
                  duplicates: p.duplicates,
                }
              : bad(
                  "a scanned pack names its key, bytes, live, hidden, unreachable and duplicates",
                ),
          ),
          reachable: count(value.reachable) ? value.reachable : 0,
          missing: count(value.missing) ? value.missing : 0,
          reach:
            typeof value.reach === "string"
              ? value.reach
              : bad("a scan names the reachable set it stored"),
          reachSha256:
            typeof value.reachSha256 === "string" &&
            /^[0-9a-f]{64}$/.test(value.reachSha256)
              ? value.reachSha256
              : bad("a scan names its reachable set's SHA-256"),
        },
      };
    case "index":
      if (
        typeof value.indexed !== "string" ||
        !Array.isArray(value.segments) ||
        !Array.isArray(value.drop)
      )
        return bad("an index names its commit, segments and dropped keys");
      return {
        ok: true,
        kind: "index",
        value: {
          indexed: value.indexed,
          segments: value.segments.map((x: unknown) =>
            isRecord(x) &&
            typeof x.key === "string" &&
            count(x.docs) &&
            count(x.bytes)
              ? { key: x.key, docs: x.docs, bytes: x.bytes }
              : bad("an index's segments name their key, docs and bytes"),
          ),
          drop: value.drop.map((k: unknown) =>
            typeof k === "string" ? k : bad("an index drops keys"),
          ),
          stats: isRecord(value.stats) ? value.stats : {},
        },
      };
    case "check": {
      const missing = value.missing;
      // An object a check names: its id, and the root it hangs from (`is_root`: the root itself).
      const namedObject = (
        m: unknown,
      ): { id: string; root: string; is_root: boolean } =>
        isRecord(m) &&
        typeof m.id === "string" &&
        typeof m.root === "string" &&
        typeof m.is_root === "boolean"
          ? { id: m.id, root: m.root, is_root: m.is_root }
          : bad("a checked object names its id, root and is_root");
      if (
        !count(value.objects) ||
        !count(value.roots) ||
        !count(value.missing_total) ||
        typeof value.complete !== "boolean" ||
        !Array.isArray(missing)
      )
        return bad(
          "a check names its objects, roots, missing_total, complete and missing",
        );
      return {
        ok: true,
        kind: "check",
        value: {
          objects: value.objects,
          roots: value.roots,
          missing_total: value.missing_total,
          complete: value.complete,
          missing: missing.map(namedObject),
          set_apart_total: count(value.set_apart_total)
            ? value.set_apart_total
            : bad("a check counts what it set apart"),
          set_apart: Array.isArray(value.set_apart)
            ? value.set_apart.map(namedObject)
            : bad("a check names what it set apart"),
          // Counts alone, by kind.
          names: isRecord(value.names)
            ? {
                dot_git: count(value.names.dot_git)
                  ? value.names.dot_git
                  : bad("a check's names are counts"),
                linked_gitmodules: count(value.names.linked_gitmodules)
                  ? value.names.linked_gitmodules
                  : bad("a check's names are counts"),
                too_long: count(value.names.too_long)
                  ? value.names.too_long
                  : bad("a check's names are counts"),
                other: count(value.names.other)
                  ? value.names.other
                  : bad("a check's names are counts"),
              }
            : bad("a check counts the names a push is refused for"),
        },
      };
    }
    case "reaches": {
      const ids = (x: unknown, what: string): string[] =>
        Array.isArray(x)
          ? x.map((id: unknown) => (typeof id === "string" ? id : bad(what)))
          : bad(what);
      if (typeof value.commit !== "string" || typeof value.stored !== "boolean")
        return bad("what holds a commit names it, and whether it's stored");
      const { commit, stored, kind, names } = value;
      if (kind === "tag" || kind === "tree" || kind === "blob")
        return {
          ok: true,
          kind: "reaches",
          value: {
            commit,
            kind,
            stored,
            names: typeof names === "string" ? names : null,
          },
        };
      if (
        (kind !== "commit" && kind !== null) ||
        !count(value.files_unread) ||
        !count(value.copies_unread) ||
        !count(value.roots) ||
        !count(value.holding_total) ||
        !count(value.broken_total) ||
        !count(value.files_total) ||
        !count(value.files_checked) ||
        !count(value.copies_total) ||
        !Array.isArray(value.copies)
      )
        return bad(
          "what holds a commit says what it is, its totals and copies",
        );
      return {
        ok: true,
        kind: "reaches",
        value: {
          commit,
          kind,
          stored,
          roots: value.roots,
          holding: ids(value.holding, "holding lists object ids"),
          holding_total: value.holding_total,
          broken: ids(value.broken, "broken lists object ids"),
          broken_total: value.broken_total,
          files_total: value.files_total,
          files_checked: value.files_checked,
          files_unread: value.files_unread,
          copies_unread: value.copies_unread,
          copies_total: value.copies_total,
          copies: value.copies.map((c: unknown) =>
            isRecord(c) &&
            typeof c.id === "string" &&
            typeof c.path === "string" &&
            typeof c.root === "string"
              ? { id: c.id, path: c.path, root: c.root }
              : bad("a copy names its id, path and root"),
          ),
        },
      };
    }
    case "cover":
      if (
        typeof value.key !== "string" ||
        !count(value.objects) ||
        !count(value.bytes)
      )
        return bad("a cover names its key, and counts its objects and bytes");
      {
        // Built as a flight, its parts: kept, or the cover would be served as one pack at its
        // prefix, which holds none (cover-ops.ts partedOf checks them against key and length).
        const parted = partedReport(value.parted);
        const ms = msReport(value.ms);
        if (parted === "bad" || ms === "bad")
          return bad(
            "a cover's parts are {prefix, parts, total}, its ms counts",
          );
        return {
          ok: true,
          kind: "cover",
          value: {
            key: value.key,
            objects: value.objects,
            bytes: value.bytes,
            ...(parted === undefined ? {} : { parted }),
            ...(ms === undefined ? {} : { ms }),
          },
        };
      }
    default:
      return bad(
        "result.kind must be fetch, mirror, repack, scan, rewrite, index, check, reaches or cover",
      );
  }
}

/** A cover report's `parted`: absent, its shape, or "bad". */
function partedReport(v: unknown): PartedPack | undefined | "bad" {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return "bad";
  const prefix: unknown = Reflect.get(v, "prefix");
  const parts: unknown = Reflect.get(v, "parts");
  const total: unknown = Reflect.get(v, "total");
  return typeof prefix === "string" && count(parts) && count(total)
    ? { prefix, parts, total }
    : "bad";
}

/** A cover report's `ms`, the engine's account of its time: absent, its counts, or "bad". */
function msReport(v: unknown): CoverTimes | undefined | "bad" {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return "bad";
  const fill: unknown = Reflect.get(v, "fill");
  const wait: unknown = Reflect.get(v, "wait");
  const build: unknown = Reflect.get(v, "build");
  return count(fill) && count(wait) && count(build)
    ? { fill, wait, build }
    : "bad";
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export { MAX_MERGE, noteInsert, parseResult, recordReport, repack, swap };

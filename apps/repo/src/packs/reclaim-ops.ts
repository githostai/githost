// Reclaim: how a pushed-away object leaves storage. A must-not-be-lost saga of Container jobs, each
// one message that starts it and one swap that ends it (jobs-ops.ts):
//
// 1. A deletion or a forced update (refs), or a kept tip's expiry, marks reclaim due: at once if the
//    last scan was a day ago, else a day after it (noteReclaim). A frozen pack that may overlap older
//    ones, never scanned, marks it due at once (noteInsert): the scan's exact count settles it.
// 2. packs/reclaim starts one job, under a job grant: the rewrite of the pack the last scan picked
//    (reclaimPick), or of the one to collect again, else a scan. A job already running leaves the
//    mark set, and its swap sends packs/reclaim again.
// 3. Its swap. A scan writes pack_live and settles each pack's duplicates. A rewrite whose pack is
//    still listed replaces it in place; its extras are listed after the rest; the old pack is
//    garbage and joins every grant's `forget` list, so no engine serves it again.
//
// A root that moved during a rewrite (a push, a new pull head) doesn't refuse the swap. Its job is
// started again with the same key and the roots now, and the engine collects it by key, walking
// only beyond what it reached (engine reclaim.rs `collect`): minutes of rewrite aren't thrown away,
// and what moved roots reach that only the old pack held goes into an extra pack.
//
// In a fork network, each member reclaims over its own roots, and a rewrite picks only packs under
// its own prefix. A fork's borrowed packs are their owner's to rewrite: rewriting one would copy the
// owner's objects into the fork's prefix and drop the borrowed key without releasing it. A fork that
// reaches an object only through the owner's old pack still lists that pack, and collect
// (collect-ops.ts) deletes the owner's garbage only once the ledger says no member borrows it, so
// what a fork reaches stays stored. The cost is storage: an old pack lives as long as a fork lists
// it, as GitHub keeps what any fork in a network reaches.
import { failureLine } from "@githost/lib/failure-line";
import { countItems } from "@githost/lib/row-meter-part";
import {
  type Job,
  MAX_ROOTS_DELTA,
  type RewriteResult,
  type ScanResult,
  rootsDigest,
} from "@githost/engine/contract";
import { ZERO_OID } from "../refs/refs.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as ObjectsSql from "../objects/objects-sql.ts";
import { grantFor, storageKey } from "../git/git-fetch.ts";
import * as MergeQueueSql from "../merge-queue/merge-queue-sql.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import * as ReleasesSql from "../releases/releases-sql.ts";
import type * as Repo from "../repo/repo.ts";
import {
  jobDeadlineMs,
  type ReclaimMessage,
  type SwapMessage,
} from "./jobs.ts";
import * as CollectOps from "./collect-ops.ts";
import * as CoverOps from "./cover-ops.ts";
import * as OrphansOps from "./orphans-ops.ts";
import { type ShownBy, visibleQueries } from "./readable-ops.ts";
import type * as Packs from "./packs.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as PacksSql from "./packs-sql.ts";
import * as ReceivesOps from "./receives-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as SearchOps from "../search/search-ops.ts";
import { STUCK_AFTER_MS } from "@githost/lib/stuck-step";
import * as SwapHold from "./swap-hold.ts";
import { REPACK_MAX_BYTES, objectsOf, reclaimPick } from "./plan.ts";

/** A scan runs at most this often after a deletion or a forced update. */
const RECLAIM_EVERY_MS = 24 * 3_600_000;
/**
 * ... but this soon after one when a pack holds a tip no ref reached: until it's gone, the engine
 * builds every clone of the repository, which costs far more than a walk of its history.
 */
const RECLAIM_STRAY_MS = 10 * 60_000;
/** A reclaim job that failed or wasn't started is tried again after this. */
const RECLAIM_RETRY_MS = 10 * 60_000;
/**
 * A rewrite a moved root kept from swapping is collected again this long after, not at once: on a
 * repository whose refs move all day, at once meant a job back to back with the last for as long as
 * pushes kept landing (githost/githost, 2026-12-17). Each collect walks only what the roots that
 * moved reach beyond the rewrite's set and copies only the roots that changed, so the wait coalesces
 * the pushes of a minute into one step, and bounds the steps an hour whatever the push rate. Under
 * an engine's idle timeout, so the collect finds the rewrite it continues still on the engine's disk.
 */
const RECLAIM_COLLECT_MS = 60_000;

/**
 * The most roots a job takes: its roots object is one EngineService put (MAX_PUT, 100 MiB, at 41
 * bytes a root). Past it reclaim doesn't run, rather than walk from part of them (which would drop
 * what the rest reach), and says so with the count.
 */
const MAX_ROOTS = Math.floor((100 * 1024 * 1024) / 41); // ROOT_LINE

/** One root in the roots object: an object id and a newline. */
const ROOT_LINE = 41;

/** Roots a page of the roots object holds: one SQL read each, as the put pulls them. */
const ROOTS_PAGE = 4_096;

/**
 * What everything live is reachable from, each a SELECT of `oid` from the aspect that owns it: the
 * refs and kept tips (with peeled targets), the pull requests' heads, bases and merge commits, the
 * merge queue's heads and groups, draft releases' commit targets, and objects
 * made through the API that no ref has reached yet. Run inside packs' SQL
 * (PacksSql.copyRootsPage, selectRootMoved), so no list of them is held, however many.
 */
const STAYING_QUERIES: readonly string[] = [
  ...RefsSql.ROOTS,
  ...PullsSql.ROOTS,
  ...MergeQueueSql.ROOTS,
  ...ReleasesSql.ROOTS,
  ...ObjectsSql.ROOTS,
];

/**
 * Every root: those that stay, and a commit being removed for good while the removal's rounds let go of
 * what holds it (PacksSql.REMOVAL_ROOTS; removal-ops.ts). The rounds' jobs take STAYING_QUERIES.
 */
const ROOT_QUERIES: readonly string[] = [
  ...STAYING_QUERIES,
  ...PacksSql.REMOVAL_ROOTS,
];

/**
 * Rows a page of the copy into pack_job_roots reads: what a request may wait behind, and what one
 * message copies at most (copyPages), so a removal's step stays bounded however many roots there are.
 */
const COPY_PAGE = 4_096;

/** Changes a fold of the roots log takes at once, and roots a page of the seed (syncRoots). */
const FOLD_PAGE = 512;
/** Roots and changes one step of a sync takes, before its caller's message is sent again. */
const SYNC_ROWS = 4_096;
/**
 * Live roots a page of the comparison before a rewrite's swap takes (wrongPage): one page a packs/swap
 * message, so a repository of any size checks in bounded steps.
 */
const COMPARE_PAGE = 512;
/**
 * Rows a page of that comparison reads at most: under 6 a root, its pack_roots row and each root
 * query's index in the same stretch, held by roots-log.test.ts at 5,000 and 20,000 roots.
 */
const COMPARE_ROWS = 6 * COMPARE_PAGE;
/**
 * What a sync costs for each of its items: the rows its pages take, every root a new base lists
 * (rebase), and every root in the delta from the base, read twice: counted here, then listed for the job.
 * The delta grows with the refs that change, up to its bound, and never with the packs. Measured
 * beside 5,000 branches (check.test.ts): a root seeded reads 6 and writes 3 (its row and two indexes), one settled reads 8 and writes 1, one stored reads about 4, and a branch
 * moved, which is two ids, reads 16 and writes 5. A step starts no page once it has taken SYNC_ROWS, and a page takes at most
 * FOLD_PAGE of each log, so only a step that stores a base has more items than that. Cursors are in
 * the message's fixed part (SYNC_CURSORS).
 */
const SYNC_ROW = {
  read: 18,
  written: 6,
  most: SYNC_ROWS + 2 * FOLD_PAGE + MAX_ROOTS + MAX_ROOTS_DELTA,
} as const;
/** A cursor row read and written for each partial page a step may take: one per root query and the two that end it. */
const SYNC_CURSORS = ROOT_QUERIES.length + 2;

/** Changes the log may hold before they're folded though no reclaim is due (foldLong). */
const LOG_LONG = 4_096;
/** pack_work's cursor while pack_roots is seeded: the query it's at, and the last row it took. */
const SEED = "roots-seed";

/**
 * A new roots object is stored once a job's delta from the one in force would list more than an
 * eighth of the roots, at least ROOTS_DELTA_MIN and at most ROOTS_DELTA_MAX ids (under the engine's
 * MAX_ROOTS_DELTA): each root read to write one is paid for by that many changes.
 */
const ROOTS_DELTA_MIN = 512;
const ROOTS_DELTA_MAX = 4_096;

const isOid = (o: string): boolean => /^[0-9a-f]{40}$/.test(o);

/**
 * Bring reclaim's roots up to date for a job about to start that walks every root (a scan, a
 * rewrite, a check): from what changed, never by reading every root
 * (docs/contributing/git.md, Reclaiming what nothing reaches).
 *
 * 1. Each table the root queries read logs its changes (pack_roots_changed, by trigger), but for a
 *    branch or tag moved, which ref_log has already (PacksSql.selectChanged). They're folded into pack_roots a page at a time: each id logged is asked of the root queries (an index
 *    probe each), and only rows whose state changes are written.
 * 2. The engine walks from a roots object in R2 (the base) and the job's delta from it
 *    (PacksSql.selectJobRoots; EngineDomain applies it). A new base is stored once the delta
 *    outgrows its bound.
 * 3. A job's swap asks the log what changed since this fold (PacksSql.selectRootsChanged). So no
 *    fold runs while a job other than `self` (the caller's own) runs: the caller's start finds that
 *    job and waits for it.
 * 4. A rewrite drops what the list doesn't reach, so before its swap the whole list is held against
 *    the queries, a page a packs/swap message (wrongPage). A list that's wrong keeps the old pack, and
 *    is seeded again.
 *
 * The first time, after a list found wrong, and after a deploy that changes the queries, pack_roots
 * is seeded from every root there is (seedPage): what changes meanwhile is logged, and folded after. After a new base is stored, its rows settle a page at a time
 * (PacksSql.settleRootsPage) before the next fold: the first base touches every root. A step takes at most SYNC_ROWS rows, seed and fold together, a
 * page a transaction, so a repository of any size stays within what one message may do: `done`
 * false, there's more, and the caller sends its message again. Never throws: a base that couldn't be stored leaves the one in
 * force, and the start finds the delta too long, or no base, and says so.
 */
async function syncRoots(
  context: Repo.Context,
  self: string | undefined,
): Promise<Copied> {
  const { sql } = context;
  const asked = askedOf(sql);
  // Before the first change: a deletion or a move during the fold marks packs this scan can't vouch for.
  const marked = PacksSql.selectWorkCursor(sql, MARKED);
  if (PacksSql.selectJobRunning(sql, self))
    return { asked, marked, done: true };
  const { entity } = context;
  const shown = visibleQueries(entity);
  const base = PacksSql.selectRootsBase(sql);
  if (base !== undefined && base.queries !== queriesText(entity))
    context.storage.transactionSync(() => {
      PacksSql.dropRootsBase(sql, Date.now());
    });
  let done = false;
  let rows = 0;
  let stored = false;
  for (;;) {
    for (; rows < SYNC_ROWS && !done;) {
      if (rows > 0) await scheduler.wait(0);
      const page = context.storage.transactionSync(() =>
        PacksSql.selectRootsBase(sql) === undefined
          ? { rows: seedPage(sql, entity), done: false }
          : PacksSql.settlingRoots(sql)
            ? { rows: PacksSql.settleRootsPage(sql, FOLD_PAGE), done: false }
            : foldPage(sql, shown),
      );
      rows += page.rows;
      ({ done } = page);
      // The rows it took are the message's items (SYNC_ROW).
      countItems(page.rows);
    }
    if (!done) return { asked, marked, done };
    const base = PacksSql.selectRootsBase(sql);
    const delta = PacksSql.countRootsDelta(sql);
    countItems(delta);
    const bound = Math.min(
      ROOTS_DELTA_MAX,
      Math.max(ROOTS_DELTA_MIN, Math.floor((base?.count ?? 0) / 8)),
    );
    if (base?.key !== null && base?.key !== undefined && delta <= bound)
      return { asked, marked, done };
    // So much changed as the last was stored that another is due: the next step's, so each makes one call here.
    if (stored) return { asked, marked, done: false };
    stored = true;
    await rebase(context, entity);
    // Stored: its rows settle, a page at a time, before anything folds or a job starts.
    if (!PacksSql.settlingRoots(sql)) return { asked, marked, done };
    done = false;
  }
}

/** One page of the log folded into pack_roots, in the caller's transaction. `done`: it was the last. */
function foldPage(
  sql: SqlStorage,
  shown: readonly string[],
): { readonly rows: number; readonly done: boolean } {
  const page = PacksSql.selectChanged(sql, FOLD_PAGE);
  if (page.rows === 0) return { rows: 0, done: true };
  const ids = page.ids.filter((o) => isOid(o) && o !== ZERO_OID);
  const roots = PacksSql.selectRootsAmong(sql, ROOT_QUERIES, ids);
  PacksSql.foldChanged(
    sql,
    [...roots],
    PacksSql.selectRootsAmong(sql, shown, [...roots]),
    ids.filter((o) => !roots.has(o)),
    page,
  );
  return { rows: page.rows, done: page.rows < FOLD_PAGE };
}

/**
 * One page of the roots there are into pack_roots, and the cursor after it, in the caller's
 * transaction: the log has every change since its triggers were made, so a root a page already
 * passed, or that goes after it, is put right by the folds that follow. After the last, the base is
 * there, its object not yet. The cursor names the queries it walks: a deploy that changes them
 * starts the walk again. A seed that found rows there already (a list seeded again) then walks
 * those, so one that isn't a root, or is on the wrong side, is put right too. → the rows it took.
 */
function seedPage(sql: SqlStorage, by: ShownBy): number {
  const shown = visibleQueries(by);
  const queries = queriesText(by);
  const kept = PacksSql.selectWorkCursor(sql, SEED);
  const was = kept === null ? undefined : (JSON.parse(kept) as SeedCursor);
  if (was === undefined) PacksSql.startRefsFold(sql);
  const at: SeedCursor =
    was?.queries === queries
      ? was
      : {
          queries,
          query: 0,
          after: Number.MIN_SAFE_INTEGER,
          listed: PacksSql.anyRoots(sql) ? "" : null,
        };
  const { query, after, listed } = at;
  const from = ROOT_QUERIES[query];
  if (from === undefined) {
    const page =
      listed === null
        ? []
        : PacksSql.selectLiveRootsAfter(sql, listed, FOLD_PAGE);
    const last = page.at(-1);
    if (last === undefined) {
      PacksSql.setRootsBase(sql, { key: null, count: 0, visible: 0, queries });
      PacksSql.setWorkCursor(sql, SEED, null);
      return 0;
    }
    const ids = page.map((r) => r.oid);
    const roots = PacksSql.selectRootsAmong(sql, ROOT_QUERIES, ids);
    PacksSql.foldChanged(
      sql,
      [...roots],
      PacksSql.selectRootsAmong(sql, shown, [...roots]),
      ids.filter((o) => !roots.has(o)),
      undefined,
    );
    const next: SeedCursor = { ...at, listed: last.oid };
    PacksSql.setWorkCursor(sql, SEED, JSON.stringify(next));
    return page.length;
  }
  const page = PacksSql.selectRootsAfter(sql, from, after, FOLD_PAGE);
  const ids = [...new Set(page.map((r) => r.oid))].filter(isOid);
  // No change is folded, and none of a page read now is gone.
  PacksSql.foldChanged(
    sql,
    ids,
    PacksSql.selectRootsAmong(sql, shown, ids),
    [],
    undefined,
  );
  const last = page.length < FOLD_PAGE ? undefined : page.at(-1)?.k;
  const next: SeedCursor =
    last === undefined
      ? { ...at, query: query + 1, after: Number.MIN_SAFE_INTEGER }
      : { ...at, after: last };
  PacksSql.setWorkCursor(sql, SEED, JSON.stringify(next));
  return page.length;
}

type SeedCursor = {
  readonly queries: string;
  readonly query: number;
  readonly after: number;
  /** The last of the rows there before the seed that it has put right; null: there were none. */
  readonly listed: string | null;
};

/** What decides which roots there are, and which side each is on: the list is seeded by these. */
const queriesText = (by: ShownBy): string =>
  [...ROOT_QUERIES, "visible:", ...visibleQueries(by)].join("\n");

/** Whether a root moved since the running job was given its roots (PacksSql.selectRootsChanged). */
const rootsChanged = (sql: SqlStorage, by: ShownBy): boolean =>
  PacksSql.selectRootsChanged(sql, ROOT_QUERIES, queriesText(by));

/**
 * One page of the roots pack_roots has wrong, held against every root the queries find: none, unless
 * a change went unlogged. Asked before a rewrite is swapped in, which is when what the list misses
 * would be lost, one page a packs/swap message from `after` ("" first), so each message reads at most
 * COMPARE_ROWS however many roots there are (JobsOps.swap). Nothing folds while the rewrite's job is
 * there, so every page is held against the list it was given, with the log as it stands. A root made
 * between pages, or after the last, is in the log, and the swap asks it in the same transaction
 * (rootsChanged, in swapRewrite). A root that only changes side on a page already compared isn't
 * asked again, and needn't be: a rewrite drops only what reaches no root, and a root on either side
 * is one. One made visible leaves what it reaches in the hidden output, which is listed marked
 * (UNKNOWN_TIP) so a fetch's grant still lists it until a scan clears it; one made hidden leaves its
 * objects in a visible pack, as they were before the rewrite, until the next scan. → the ids wrong,
 * and where the next page starts, undefined past the last.
 */
function wrongPage(
  sql: SqlStorage,
  by: ShownBy,
  after: string,
): { readonly wrong: readonly string[]; readonly next: string | undefined } {
  return PacksSql.compareRootsPage(
    sql,
    ROOT_QUERIES,
    visibleQueries(by),
    after,
    COMPARE_PAGE,
  );
}

/**
 * Fold the log once it's long, after a job: a repository that's pushed to and never due a reclaim
 * would keep every change. Before the first seed, which reads every root itself, the oldest just go.
 */
async function foldLong(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const { entity } = context;
  for (let rows = 0; rows < SYNC_ROWS; rows += FOLD_PAGE) {
    if (
      PacksSql.lengthOfLog(sql) <= LOG_LONG ||
      PacksSql.selectJobRunning(sql) ||
      syncs.has(context)
    )
      return;
    context.storage.transactionSync(() => {
      const base = PacksSql.selectRootsBase(sql);
      if (base === undefined) {
        // A seed under way needs what was logged since it began.
        if (PacksSql.selectWorkCursor(sql, SEED) === null)
          PacksSql.trimLog(sql, FOLD_PAGE);
      } else if (
        base.queries === queriesText(entity) &&
        !PacksSql.settlingRoots(sql)
      )
        foldPage(sql, visibleQueries(entity));
    });
    await scheduler.wait(0);
  }
}

/**
 * Store a new base: every live root, the visible first, as a roots object in R2 (one put), and the
 * one it replaces garbage. `by`: what the rows were folded by, whatever the repository is by now.
 * Reads every root once; ROOTS_DELTA_MIN changes or more pay for it.
 */
async function rebase(context: Repo.Context, by: ShownBy): Promise<void> {
  const { sql } = context;
  const { count, visible } = PacksSql.countLiveRoots(sql);
  if (count > MAX_ROOTS) return;
  countItems(count);
  const now = Date.now();
  const key = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.roots`;
  // Garbage until it's in force: a put that fails, or a object stored as the DO restarts, goes.
  context.storage.transactionSync(() => {
    PacksSql.insertGarbage(sql, key, "a roots object being stored", now);
  });
  try {
    const granted = await grantFor(context, "job", null, PacksSql.select(sql));
    await context.ports.engine.putRoots(
      granted,
      key,
      liveRootsBody(sql),
      count * ROOT_LINE,
    );
  } catch (error) {
    console.warn(
      failureLine(
        `packs: r${String(context.entity.repoId)}'s roots object not stored`,
        error,
      ),
    );
    return;
  }
  context.storage.transactionSync(() => {
    const old = PacksSql.selectRootsBase(sql);
    PacksSql.deleteGarbage(sql, [key]);
    PacksSql.settleRootsBase(
      sql,
      { key, count, visible, queries: queriesText(by) },
      now,
    );
    if (old?.key !== undefined && old.key !== null)
      PacksSql.insertGarbage(sql, old.key, "a roots object replaced", now);
  });
}

/** pack_roots' live roots, the visible first, as a roots object's bytes, a page at a time. */
function liveRootsBody(sql: SqlStorage): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let after = { oid: "", visible: true };
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const page = PacksSql.selectLiveRootsPage(sql, after, ROOTS_PAGE);
      const last = page[page.length - 1];
      if (last === undefined) {
        c.close();
        return;
      }
      after = last;
      c.enqueue(encoder.encode(page.map((r) => r.oid).join("\n") + "\n"));
    },
  });
}

/**
 * A job's roots from the base and its delta (syncRoots): undefined, said in the log, when there's
 * no base to send, or the delta outgrew what a job carries (a new base couldn't be stored).
 */
function jobRoots(
  sql: SqlStorage,
  repoId: number,
):
  | (PacksSql.JobRoots & {
      readonly job: Pick<Extract<Job, { kind: "scan" }>, "roots">;
    })
  | undefined {
  const roots = PacksSql.selectJobRoots(sql);
  const { delta } = roots ?? { delta: undefined };
  const ids =
    delta === undefined
      ? 0
      : delta.visible.length + delta.kept.length + delta.removed.length;
  if (roots === undefined || ids > MAX_ROOTS_DELTA) {
    console.warn(
      `packs: r${String(repoId)} has ${roots === undefined ? "no roots object" : `a roots delta of ${String(ids)}`}: not started`,
    );
    return undefined;
  }
  return {
    ...roots,
    job: {
      roots: {
        key: roots.key,
        count: roots.count,
        ...(ids === 0 ? {} : { delta: roots.delta }),
      },
    },
  };
}

/**
 * Record what `job`'s roots are sent as (RootsRead), before its start: its report has to say the
 * same, or nothing is swapped in from it (JobsOps.recordReport). A job of another kind sends none.
 */
async function noteRootsSent(
  context: Repo.Context,
  jobId: string,
  job: Job,
): Promise<void> {
  if (job.kind !== "scan" && job.kind !== "rewrite" && job.kind !== "check")
    return;
  const digest = await rootsDigest(job.roots);
  context.storage.transactionSync(() => {
    PacksSql.setRootsSent(context.sql, jobId, {
      key: job.roots.key,
      count: job.roots.count,
      digest,
    });
  });
}

/**
 * Bring pack_job_roots to every root now, for the job about to start, a page at a time, letting the
 * requests that arrived meanwhile run between pages: copied in one statement, 200,000 roots held
 * the object for 0.4 s. Called only while no rewrite runs, whose swap reads the table.
 *
 * The table is kept between jobs, not cleared: the roots that are gone leave it, the new ones join
 * it, and the rest are only read. Cleared and copied whole, every job wrote each root twice over,
 * with its index entry (about 18,000 rows a job on githost/githost, and a job every 20 s); brought up
 * to date, a job writes as many rows as roots changed since the last (docs/contributing/git.md,
 * Reclaiming what nothing reaches). Reading every root once a job stays: the roots object
 * the engine walks from names them all.
 *
 * One copy at a time for an object: a caller that finds one of the same `queries` under way joins
 * it, and one of others waits for it to end and then copies its own. Two at once would clear and
 * fill the one table under each other, and a job started from part of the roots would drop what
 * the rest reach. Of the callers that joined, one starts its job (each start's transaction looks
 * for a running one). `queries` is all of ROOT_QUERIES unless a job asks about some of them (a
 * removal's look, holders.ts).
 *
 * → what ASKED's cursor was as the copy began (askedOf), for its joiners too: a removal asked for
 * since may be missing from the copy, so a scan from it doesn't answer that one.
 *
 * The roots may move between pages. The caller reads the pack list after the copy, in the
 * transaction that starts the job, so each root copied has its objects in a pack the job is given.
 * A root that a page missed is still a root at the rewrite's swap, which finds it (selectRootMoved)
 * and collects again; one that has since gone only keeps its objects for longer.
 */
function copyRoots(
  context: Repo.Context,
  queries: readonly string[] = ROOT_QUERIES,
  how: { readonly self?: string } = {},
): Promise<Copied> {
  if (queries === ROOT_QUERIES) {
    const under = syncs.get(context);
    if (under !== undefined) return under;
    const sync = syncRoots(context, how.self).finally(() => {
      if (syncs.get(context) === sync) syncs.delete(context);
    });
    syncs.set(context, sync);
    return sync;
  }
  const under = copies.get(context);
  if (under !== undefined)
    return under.queries === queries
      ? under.copy
      : under.copy.then(() => copyRoots(context, queries));
  const copy = copyPages(
    context.sql,
    context.entity,
    queries,
    how.self ?? "",
  ).finally(() => {
    if (copies.get(context)?.copy === copy) copies.delete(context);
  });
  copies.set(context, { queries, copy });
  return copy;
}

/** The sync of every root under way for each object, if one is (syncRoots). */
const syncs = new WeakMap<Repo.Context, Promise<Copied>>();

/** The copy under way for each object, if one is, and of which roots. */
const copies = new WeakMap<
  Repo.Context,
  { readonly queries: readonly string[]; readonly copy: Promise<Copied> }
>();

/** The cursors a copy began at: ASKED's and MARKED's; and whether it ended, or is to go on (syncRoots). */
type Copied = {
  readonly asked: string | null;
  readonly marked: string | null;
  readonly done: boolean;
};

/** pack_work's mark for a copy into pack_job_roots under way: its cursor is a CopyCursor. */
const COPYING = "roots-copy";

/**
 * Where a copy of some roots is: the job it's for (`owner`, a job's id), of which roots, the cursors
 * it began at, and the page it takes next. `pass` -1 takes out what's gone; from 0, it's the pass of
 * roots copied in.
 */
type CopyCursor = {
  readonly owner: string;
  readonly queries: string;
  readonly asked: string | null;
  readonly marked: string | null;
  readonly pass: number;
  readonly after: string | number;
};

/** The job a copy into pack_job_roots under way is for, if one is (copyPages). */
function copying(sql: SqlStorage): string | undefined {
  const kept = PacksSql.selectWorkCursor(sql, COPYING);
  return kept === null ? undefined : (JSON.parse(kept) as CopyCursor).owner;
}

/**
 * At most COPY_PAGE of `queries`' roots into pack_job_roots, for the job `owner`: `done` false, there's
 * more, and the caller sends its message again; the place is kept in pack_work, so a copy the size of
 * MAX_ROOTS is as many messages, each bounded. A copy for another job, or of other roots, starts over.
 */
async function copyPages(
  sql: SqlStorage,
  by: ShownBy,
  queries: readonly string[],
  owner: string,
): Promise<Copied> {
  const text = JSON.stringify([queries, by.visibility]);
  const kept = PacksSql.selectWorkCursor(sql, COPYING);
  const was = kept === null ? undefined : (JSON.parse(kept) as CopyCursor);
  let at: CopyCursor =
    was !== undefined && was.owner === owner && was.queries === text
      ? was
      : {
          owner,
          queries: text,
          asked: askedOf(sql),
          // Before the first root: a deletion or a move during the copy marks packs this scan can't vouch for.
          marked: PacksSql.selectWorkCursor(sql, MARKED),
          pass: -1,
          after: "",
        };
  // The roots a clone may reach first, so the roots object lists them first (rootsBody). Only for
  // a copy of every root that stays: a job that asks about some roots (a removal's steps, holders.ts)
  // gets those and no others, or refs would answer for what a removal lets go of.
  const whole = queries === ROOT_QUERIES || queries === STAYING_QUERIES;
  const shown = whole ? visibleQueries(by) : [];
  // Out first (pass -1): what no query has now, and the visible flag of what no visible query has.
  // Then in: what isn't there yet, and the visible flag of what's visible now.
  const passes = [
    ...shown.map((query) => ({
      query,
      visible: true,
    })),
    ...queries.map((query) => ({ query, visible: false })),
  ];
  let rows = 0;
  for (;;) {
    const pass = passes[at.pass];
    if (at.pass >= 0 && pass === undefined) {
      PacksSql.setWorkCursor(sql, COPYING, null);
      return { asked: at.asked, marked: at.marked, done: true };
    }
    if (rows >= COPY_PAGE) {
      PacksSql.setWorkCursor(sql, COPYING, JSON.stringify(at));
      return { asked: at.asked, marked: at.marked, done: false };
    }
    if (rows > 0) await scheduler.wait(0);
    const limit = COPY_PAGE - rows;
    const page =
      pass === undefined
        ? PacksSql.pruneRootsPage(sql, queries, shown, String(at.after), limit)
        : PacksSql.copyRootsPage(
            sql,
            pass.query,
            Number(at.after),
            limit,
            pass.visible,
          );
    rows += page.rows;
    // Each root a page took is one of the message's items (packs-actor.ts's rows for packs/removal).
    countItems(page.rows);
    at =
      page.last === undefined || page.rows < limit
        ? { ...at, pass: at.pass + 1, after: 0 }
        : { ...at, after: page.last };
  }
}

/**
 * pack_work's mark of packs marked for what a clone mayn't be given (noteHidden): its cursor is an id
 * new with each marking; `scan:<job>` once a scan whose roots were copied after the last began; and
 * SCANNED once that scan swapped. A scan clears marks only when the cursor is still its own at its
 * swap: one whose roots predate a marking can't vouch for
 * the pack it marked.
 */
const MARKED = "hidden-marked";
const MARKS_SCANNED = "scanned";
const scanCursor = (jobId: string): string => "scan:" + jobId;

/** Whether a scan whose roots were copied now may clear marks (no marking since the copy began). */
const marksClear = (sql: SqlStorage, jobId: string): boolean =>
  PacksSql.selectWork(sql, MARKED) === undefined ||
  PacksSql.selectWorkCursor(sql, MARKED) === scanCursor(jobId);

/** Whether a marking came after every scan that began since: one is due to look. */
const marksUnscanned = (sql: SqlStorage): boolean => {
  if (PacksSql.selectWork(sql, MARKED) === undefined) return false;
  const c = PacksSql.selectWorkCursor(sql, MARKED);
  return c !== MARKS_SCANNED && !(c ?? "").startsWith("scan:");
};

/**
 * Refs moved, in the write's transaction (RefsOps.applyRefs). A deletion or forced update (`kept`)
 * leaves the old tip reached only by its kept tip: every listed pack is marked (PacksSql.markUnknown,
 * MOVED_TIP) until reclaim's scan clears the mark or its rewrite splits the commits off. What a kept
 * tip reaches may be read by id by any reader, so such a pack is still streamed whole to one
 * (plan.ts holdsUnreadable), and still given to a read by id. A read by id still may be given what they hold: a kept tip's commits may be read.
 * New packs aren't marked: an ordinary fetch of a newer push still streams. Any other move to an
 * object (`moved`) may make a ref reach into a hidden pack (a restore, a branch at an old commit, a
 * merge onto one): the hidden packs are marked, so a clone isn't streamed without them. A push
 * that relied on none (its check sees only marked ones) reaches into none, so the caller leaves it
 * out. One that did marks them again: a scan whose roots were copied before it can't clear a mark it
 * needs. That holds back no rewrite, which goes by what the scan counted (reclaimPick), and ends it.
 * Either way the scan is due soon: RECLAIM_STRAY_MS after the last at most.
 */
function noteHidden(
  sql: SqlStorage,
  marks: { readonly kept: boolean; readonly moved: boolean },
  now: number,
): void {
  const hidden = marks.moved && PacksSql.hasHidden(sql);
  if (!marks.kept && !hidden) return;
  // Not the hidden packs: a deletion or a forced update only takes reach away, so no ref comes to
  // reach into one, and a fetch's grant leaves them out while they're unmarked (packsFor).
  if (marks.kept) PacksSql.markUnknown(sql, "visible", PacksSql.MOVED_TIP);
  // A move takes nothing from what may be read by id, so what they hold still may be.
  if (hidden) PacksSql.markUnknown(sql, "hidden", PacksSql.MOVED_TIP);
  noteMarked(sql, now);
}

/**
 * The repository was made public, or is no longer (`isPublic`), in the write's transaction:
 * saved work (refs.ts isEnded) is shown to every clone but a public repository's (visibleQueries).
 * - **Made public,** the packs may hold some beside what a clone may be given: each is marked, so none is
 *   streamed, until the scan clears it or its rewrite splits the saves off. A cover made with it goes.
 * - **No longer public,** a clone wants what the hidden packs hold: they're marked, as when a ref moves to
 *   one.
 */
function noteVisibility(sql: SqlStorage, isPublic: boolean, now: number): void {
  if (!RefsSql.mayHoldSaved(sql)) return;
  if (isPublic) {
    PacksSql.markUnknown(sql, "visible", PacksSql.SAVED_MARK);
    CoverOps.dropAll(sql, "it may hold saved work, made public", now);
  } else PacksSql.markUnknown(sql, "hidden", PacksSql.MOVED_TIP);
  noteMarked(sql, now);
}

/**
 * Kept tips were taken out for good (an administrator's expiry or removal of one or all, or a
 * removal's letting go), in its transaction: what only they reached may be read by id no more.
 * Every listed pack is marked UNKNOWN_TIP, so none listed since the scan vouches for a read by id
 * until the next scan, which is due soon. What the scan in force found reachable through them it
 * still vouches for until that scan swaps (PacksSql.selectReadable): this isn't removing a commit,
 * which the removals flow does at once (removal-ops.ts). The window's own expiry (refs-actor) doesn't
 * mark: its tips only age out, and the scan it asks for settles them.
 */
function noteExpired(sql: SqlStorage, now: number): void {
  PacksSql.markUnknown(sql, "all");
  noteMarked(sql, now);
  // A clone's cover outlives a deletion (cover-ops keptCounts): it may hold what only the kept tips
  // taken out reached, which no reader may be given now, and no ref_log row says which. Dropped,
  // before the next clone could stream it.
  CoverOps.dropAll(sql, "kept tips taken out for good", now);
}

/** Packs were marked: a scan that copied its roots before now may not clear them, and one is due. */
function noteMarked(sql: SqlStorage, now: number): void {
  PacksSql.setWork(sql, MARKED, now);
  PacksSql.setWorkCursor(sql, MARKED, crypto.randomUUID());
  noteStray(sql, now);
}

/**
 * The job's roots (pack_job_roots), as its roots object's bytes: each an object id and a newline,
 * a page read from SQL each time the put pulls, so at most a page is held.
 */
function rootsBody(sql: SqlStorage): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let after = { oid: "", visible: true };
  return new ReadableStream<Uint8Array>({
    pull(c) {
      const page = PacksSql.selectRootsPage(sql, after, ROOTS_PAGE);
      const last = page[page.length - 1];
      if (last === undefined) {
        c.close();
        return;
      }
      after = last;
      c.enqueue(encoder.encode(page.map((r) => r.oid).join("\n") + "\n"));
    },
  });
}

/**
 * Mark reclaim due by `at`: earlier than a mark already set moves it, and sends packs/reclaim for
 * the new time (one waiting for later is brought forward).
 */
function markReclaim(sql: SqlStorage, at: number): void {
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined && due <= at) return;
  PacksSql.setWork(sql, "reclaim", at);
  stepAt(sql, at);
}

/**
 * Have a packs/reclaim run by `at`. One waiting is brought forward, so a step can run before its mark
 * is due (the mark moved later since): it queues itself here for then, or nothing would come back.
 */
function stepAt(sql: SqlStorage, at: number): void {
  QueueSql.ensure<ReclaimMessage>(
    sql,
    { type: "packs/reclaim" },
    {
      priority: stepPriority(sql),
      scheduled: at,
      failing: failingSince(sql),
    },
  );
}

/**
 * What of reclaim can keep failing: its roots (none to send, or more than a job takes), a scan or a
 * rewrite. Apart, since one goes on working beside another that fails: scans end well while every
 * rewrite is refused.
 */
type Failing = "roots" | "scan" | "rewrite";

const FAILING: readonly Failing[] = ["roots", "scan", "rewrite"];

/**
 * pack_work's mark of since when one of them has failed. A job fails after the step that started it
 * has ended, so the queue can't keep it: each step queued while one stands carries it (stepAt), and
 * past half an hour whoever runs the instance is told (queue-ops.ts sayStuck).
 */
const failingMark = (what: Failing): string => `reclaim-failing-${what}`;

/** Since when reclaim has been failing: the earliest of its marks, or undefined. */
function failingSince(sql: SqlStorage): number | undefined {
  const since = FAILING.flatMap(
    (what) => PacksSql.selectWork(sql, failingMark(what)) ?? [],
  );
  return since.length === 0 ? undefined : Math.min(...since);
}

/** `what` failed: since now, unless it was failing already. */
function failed(sql: SqlStorage, what: Failing, now: number): void {
  if (PacksSql.selectWork(sql, failingMark(what)) === undefined)
    PacksSql.setWork(sql, failingMark(what), now);
  // A step due sooner than the next try carries it too.
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined) stepAt(sql, due);
}

/**
 * `what` works again. One that was failing has a step run now, which says so to whoever was told.
 */
function works(sql: SqlStorage, what: readonly Failing[], now: number): void {
  const over = what.filter(
    (w) => PacksSql.selectWork(sql, failingMark(w)) !== undefined,
  );
  if (over.length === 0) return;
  for (const w of over) PacksSql.clearWork(sql, failingMark(w));
  stepAt(sql, now);
}

/**
 * pack_work's mark while a person waits for reclaim: set by askReclaim, cleared as it settles. Its
 * cursor says whether a scan has looked since they asked: an id new with each ask, then the job id
 * of a scan whose roots were copied after it, then SCANNED once that scan has swapped. Until then
 * the numbers reclaim picks by (pack_live) are older than the ask, and finding nothing to rewrite in
 * them says nothing about what was just removed. Compared, never ordered: two things in one
 * millisecond have no order by the clock.
 */
const ASKED = PacksSql.RECLAIM_ASKED;
const SCANNED = "scanned";

/** What a hold runs next, ahead of the queue (held). */
type HoldStep = SwapMessage | ReclaimMessage;

/** ASKED's cursor. */
const askedOf = (sql: SqlStorage): string | null =>
  PacksSql.selectWorkCursor(sql, ASKED);

/** Whether a person waits whose ask no scan has answered yet. */
const unanswered = (sql: SqlStorage): boolean =>
  PacksSql.selectWork(sql, ASKED) !== undefined && askedOf(sql) !== SCANNED;

/**
 * The packs the last scan found unreachable bytes in, while a person waits for those to go: no merge
 * takes one (JobsOps held), since its output would be a pack no scan has seen.
 */
function owed(sql: SqlStorage): string[] {
  if (settled(sql)) return [];
  return PacksSql.selectUnreachable(sql);
}

/**
 * A merge takes `inputs` in. One that held unreachable bytes copied them into a pack no scan has seen
 * (a merge planned before someone asked): while a person waits, reclaim scans again before it settles.
 * A merge of others doesn't send it back: on a repository that's pushed to all day one runs between
 * every two steps, and what they waited for would never be settled. In the merge's swap, before its
 * inputs leave the list.
 */
function noteMerged(sql: SqlStorage, inputs: readonly string[]): void {
  // Only its own inputs are read (at most JobsOps.MAX_MERGE), not every listed pack's scan.
  if (!settled(sql) && PacksSql.anyUnreachable(sql, inputs))
    PacksSql.setWorkCursor(sql, ASKED, crypto.randomUUID());
}

/**
 * A person took something back and waits for it to go (a kept tip removed, an administrator's
 * expiry): reclaim is due now, and each of its steps goes ahead of the queue's background work until
 * it settles, however much of that is waiting: the message waiting already is raised above it. It settles
 * only after a scan that began after this (next): a pack an older scan left waiting may be rewritten
 * first, and isn't an answer.
 */
function askReclaim(sql: SqlStorage, now: number): void {
  // A pack kept since a rewrite replaced it may hold what's taken back: none is kept past this.
  if (PacksSql.keepNoRewritten(sql) > 0) CollectOps.armAt(sql, now);
  PacksSql.setWork(sql, ASKED, now);
  PacksSql.setWorkCursor(sql, ASKED, crypto.randomUUID());
  PacksSql.setWork(sql, "reclaim", now);
  QueueSql.ensure<ReclaimMessage>(
    sql,
    { type: "packs/reclaim" },
    {
      priority: Queue.PRIORITY_FOREGROUND,
      scheduled: now,
      failing: failingSince(sql),
    },
  );
}

/** Whether no one waits for reclaim: what it was last asked for is settled (ASKED cleared). */
function settled(sql: SqlStorage): boolean {
  return PacksSql.selectWork(sql, ASKED) === undefined;
}

/** A reclaim step's priority, and that of a job's swap it may wait on: foreground while it's asked for. */
function stepPriority(sql: SqlStorage): Queue.Priority {
  return PacksSql.selectWork(sql, ASKED) === undefined
    ? Queue.PRIORITY_BACKGROUND
    : Queue.PRIORITY_FOREGROUND;
}

/**
 * A deletion or a forced update, or a kept tip's expiry, may have left objects unreachable: the scan
 * is due, a day after the last at most. In the write's transaction.
 */
function noteReclaim(sql: SqlStorage, now: number): void {
  markReclaim(
    sql,
    Math.max(now, PacksSql.selectScannedAt(sql) + RECLAIM_EVERY_MS),
  );
}

/** A listed pack holds a tip no ref reached (a push's refused ref): the scan is due, RECLAIM_STRAY_MS after the last at most. */
function noteStray(sql: SqlStorage, now: number): void {
  markReclaim(
    sql,
    Math.max(now, PacksSql.selectScannedAt(sql) + RECLAIM_STRAY_MS),
  );
}

/**
 * pack_work's record of a reachable set the engine read and found changed (its SHA-256 isn't the one
 * its scan computed): its cursor is that set's key. While that's the set in force, the next step
 * scans (scanFirst), which stores a new one.
 */
const REACH_CHANGED = "reach-changed";

/** Whether the set in force was found changed. */
const reachChanged = (sql: SqlStorage): boolean => {
  const key = PacksSql.selectWorkCursor(sql, REACH_CHANGED);
  return key !== null && PacksSql.selectReach(sql)?.key === key;
};

/**
 * The engine read the set stored at `key` and found it changed: a scan is due, RECLAIM_STRAY_MS
 * after the last at most. Once a set, however many reads find it: a repeat, or a set no longer in
 * force, changes nothing. The set stays in force: what only it could vouch for isn't answered until
 * the scan's swap, and is never answered as if there were no set. → whether a scan was asked for.
 */
function noteReachChanged(sql: SqlStorage, key: string, now: number): boolean {
  if (PacksSql.selectReach(sql)?.key !== key || reachChanged(sql)) return false;
  PacksSql.setWorkCursor(sql, REACH_CHANGED, key);
  noteStray(sql, now);
  return true;
}

/** After a job's swap: a reclaim waiting on it goes now (it found the job running). */
function afterJob(sql: SqlStorage, now: number): void {
  const due = PacksSql.selectWork(sql, "reclaim");
  if (due !== undefined) stepAt(sql, Math.max(now, due));
}

/**
 * The pack the rewrite takes next (reclaimPick), from those under the repository's own prefix: a
 * borrowed pack is its owner's to rewrite.
 */
function pickOf(sql: SqlStorage, repoId: number): string | undefined {
  return verdictOf(sql, repoId).key;
}

function verdictOf(
  sql: SqlStorage,
  repoId: number,
): ReturnType<typeof reclaimPick> {
  const own = storageKey(repoId) + "/";
  return reclaimPick(
    PacksSql.selectLive(sql).filter((p) => p.key.startsWith(own)),
    REPACK_MAX_BYTES,
  );
}

/**
 * After a swap: the next rewrite due at once, or the scan a person's ask still waits for (with
 * nothing left to rewrite, the next pass scans), or reclaim settled until something marks it again,
 * said in the log with why, so a repository's storage can be told apart as under the threshold,
 * never scanned, or refused (whose job row says why).
 */
function next(sql: SqlStorage, repoId: number, now: number): void {
  const v = verdictOf(sql, repoId);
  if (v.key !== undefined || unanswered(sql)) {
    markReclaim(sql, now);
    return;
  }
  // What a person waited for is settled here, whatever was marked since: the scan that answered them
  // found what they took back, and every pack it found has been rewritten. What a deletion marked
  // meanwhile is the next scan's, and waiting for it too would never end where branches go all day.
  PacksSql.clearWork(sql, ASKED);
  // Nothing is left to rewrite, so no rewrite is failing.
  works(sql, ["rewrite"], now);
  // A pack was marked after the last scan's roots were copied (a deletion during it): no scan can
  // have cleared that mark, so one is due, a minute on: the markings of that minute go to one scan.
  // At once, a repository force-pushed every few minutes scanned after every swap, back to back. On
  // the stray cadence (RECLAIM_STRAY_MS after the scan that just ended), the marks stood ten minutes,
  // and while a pack is marked the engine builds every clone whole, which costs more than the scan
  // (kept-removed's system test: a deletion during the first scan left its marks past 180 s).
  if (marksUnscanned(sql)) {
    markReclaim(sql, now + RECLAIM_COLLECT_MS);
    return;
  }
  // Found changed while a rewrite held the step its scan was due in.
  if (reachChanged(sql)) noteStray(sql, now);
  else works(sql, FAILING, now);
  console.info(`packs: r${String(repoId)} reclaim settled: ${v.why}`);
}

/** The keys listed before `pick`, oldest first: the packs a rewrite of it leaves their objects to. */
function olderThan(packs: readonly PacksSql.Val[], pick: string): string[] {
  const at = packs.findIndex((p) => p.key === pick);
  return packs.slice(0, Math.max(at, 0)).map((p) => p.key);
}

/**
 * Why a rewrite's stored output can't replace its pack, or undefined when it still can. The engine
 * left out of it every reachable object a pack listed before the pick held; a repack that merged
 * one of those packs since left out of its output what the pick still held (a kept pack), so
 * swapping the rewrite in would drop the object from every pack. So the output
 * is good only while its pack and every pack older than it at planning are still listed.
 */
function staleOf(
  packs: readonly PacksSql.Val[],
  collect: PacksSql.Collect,
): string | undefined {
  const listed = new Set(packs.map((p) => p.key));
  if (!listed.has(collect.pick)) return "its pack left the list";
  return collect.older.every((k) => listed.has(k))
    ? undefined
    : "a pack older than it left the list";
}

/**
 * Whether the step scans whatever there is to rewrite: the last scan was RECLAIM_STRAY_MS ago or
 * more, and it's stale for a read by id or a clone, with packs listed since its set or marks it
 * hasn't looked at, or its set was found changed.
 */
function scanFirst(sql: SqlStorage, now: number): boolean {
  if (now < PacksSql.selectScannedAt(sql) + RECLAIM_STRAY_MS) return false;
  const reach = PacksSql.selectReach(sql);
  return (
    marksUnscanned(sql) ||
    reachChanged(sql) ||
    (reach !== undefined && PacksSql.selectMaxSeq(sql) > reach.seq)
  );
}

/**
 * What tells the rest of githost that strangers may not read this repository any more. One can be
 * tried again long after the change (SwapHold.giveWay), and no hold begins while one waits.
 */
const TELLS_PRIVATE = ["repo/beacon-purge", "issues/deps-private"];

/**
 * Whether the step that's due goes under a hold (swap-hold.ts), begun here if it may be: a person
 * waits, and moved roots have refused this rewrite's swap SwapHold.HOLD_AFTER times. Only a collect:
 * one whose output went stale is a whole rewrite again, which no push should wait for.
 */
function holdNow(sql: SqlStorage, now: number): boolean {
  if (settled(sql)) return false;
  const collect = PacksSql.selectCollect(sql);
  return (
    collect !== undefined &&
    (collect.moved ?? 0) >= SwapHold.HOLD_AFTER &&
    staleOf(PacksSql.select(sql), collect) === undefined &&
    !TELLS_PRIVATE.some((type) => QueueSql.pending(sql, type)) &&
    SwapHold.begin(sql, now)
  );
}

/**
 * The hold under way: when it ends at the latest, and what it waits for now, a step to run (a report
 * to swap, or the collect to start again) or the engine. Ended here once there's nothing left to wait
 * for: the swap went in, or its job failed and is tried again later. Read in memory while none is.
 */
function held(
  sql: SqlStorage,
  now: number,
): { readonly until: number; readonly step: HoldStep | undefined } | undefined {
  const until = SwapHold.until(sql, now);
  if (until === undefined) return undefined;
  const job = PacksSql.selectJobUnderWay(sql);
  if (PacksSql.selectCollect(sql) !== undefined) {
    if (job !== undefined)
      return {
        until,
        step:
          job.state === "reported"
            ? { type: "packs/swap", jobId: job.jobId }
            : undefined,
      };
    const due = PacksSql.selectWork(sql, "reclaim");
    if (due !== undefined && due <= now)
      return { until, step: { type: "packs/reclaim" } };
  }
  SwapHold.end(sql, now);
  return undefined;
}

/** A pack key under the repository's prefix, new. */
const newKey = (repoId: number, now: number): string =>
  `${storageKey(repoId)}/${String(now)}-${crypto.randomUUID()}.pack`;

/**
 * packs/reclaim: start the step that's due (startStep). While reclaim is failing, a step always
 * waits, a job under way or not: what's stuck is read from the queue, and between a job's start and
 * its end nothing else there would say so. It starts nothing that isn't due.
 */
async function reclaim(context: Repo.Context): Promise<void> {
  await startStep(context);
  const { sql } = context;
  if (context.entity.state !== "live")
    for (const what of FAILING) PacksSql.clearWork(sql, failingMark(what));
  else if (failingSince(sql) !== undefined)
    stepAt(sql, Date.now() + STUCK_AFTER_MS);
}

/**
 * Start the step that's due as a Container job, one engine call. Never throws: a start that fails
 * ends its job refused, and reclaim is tried again after RECLAIM_RETRY_MS.
 */
async function startStep(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const wanted = PacksSql.selectWork(sql, "reclaim");
  if (wanted === undefined) return;
  if (wanted > Date.now()) {
    stepAt(sql, wanted);
    return;
  }
  // Before the copy: a running rewrite's swap reads the roots it was started with.
  if (PacksSql.selectJobRunning(sql)) return;
  // A repack due goes between reclaim's jobs. They share one slot, and reclaim's message is
  // queued first after every job (afterJob), so a repository with reclaim to do never repacked:
  // githost/githost gained 2.4 packs a minute while rewrites took one pack each (2026-12-17). The
  // mark stays; the repack's swap, or its finding nothing to merge, sends this again. Only while
  // its message is queued: a mark whose message is gone would wait here for a repack that never runs.
  // Not before a step that holds the pushes: that one goes now.
  const holding = holdNow(sql, Date.now());
  if (
    !holding &&
    PacksSql.selectWork(sql, "repack") !== undefined &&
    QueueSql.pending(sql, "packs/repack") &&
    PacksSql.selectLastEndedKind(sql) !== "repack"
  )
    return;
  // Before the copy too: a pack listed after this may hold what the copy's roots miss, so a scan's
  // set vouches only for packs up to here (selectReadable).
  const seq = PacksSql.selectMaxSeq(sql);
  const copied =
    context.entity.state === "live" ? await copyRoots(context) : null;
  // The roots are still being brought up to date: the next page of them, in a message of its own.
  if (copied?.done === false) {
    stepAt(sql, Date.now());
    return;
  }
  const asked = copied?.asked ?? null;
  const now = Date.now();
  // Decided again: a check may have been asked for, or the repository deleted, during the copy.
  const started = context.storage.transactionSync(() => {
    const due = PacksSql.selectWork(sql, "reclaim");
    if (due === undefined) return undefined;
    if (due > now) {
      stepAt(sql, due);
      return undefined;
    }
    // One job at a time: its swap sends this again (afterJob).
    if (PacksSql.selectJobRunning(sql)) return undefined;
    PacksSql.clearWork(sql, "reclaim");
    if (context.entity.state !== "live") return undefined;
    // The roots object in force and the change since (syncRoots): what the engine walks from.
    const roots = jobRoots(sql, context.entity.repoId);
    if (roots === undefined) {
      failed(sql, "roots", now);
      markReclaim(sql, now + RECLAIM_RETRY_MS);
      return undefined;
    }
    const { count, visible } = roots;
    if (count > MAX_ROOTS) {
      console.warn(
        `packs: r${String(context.entity.repoId)} has ${String(count)} roots, more than a job takes (${String(MAX_ROOTS)}): not reclaimed`,
      );
      failed(sql, "roots", now);
      return undefined;
    }
    works(sql, ["roots"], now);
    const packs = PacksSql.select(sql);
    // Grown with what the job reads, as the Engine DO works it out from the same Sizing (startJob's
    // bytes): a flat 30 minutes refused every scan of githost/githost just before it ended.
    const deadline =
      now + jobDeadlineMs(packs.reduce((n, p) => n + p.bytes, 0));
    let collect = PacksSql.selectCollect(sql);
    const stale = collect === undefined ? undefined : staleOf(packs, collect);
    if (collect !== undefined && stale !== undefined) {
      // A repack merged the pack, or a pack older than it, meanwhile: what its rewrite stored goes.
      for (const k of [
        collect.key,
        ...collect.extras,
        ...(collect.kept === undefined ? [] : [collect.kept]),
      ])
        PacksSql.insertGarbage(sql, k, stale, now);
      PacksSql.setCollect(sql, undefined);
      collect = undefined;
    }
    // A scan due for reads by id goes ahead of a rewrite: on a repository where a root moves every
    // minute or two, a rewrite's swap is refused again and again (a root moved: collected again),
    // and a scan that waited for nothing left to rewrite would never run, leaving the reachable set
    // in force hours old (githost#28). A scan drops nothing and judges against its own snapshot, so
    // it may go between a rewrite's collects; at most one every RECLAIM_STRAY_MS, so rewrites keep
    // their turns. Not once a scan has answered someone who waits: what it found is rewritten first,
    // or each new scan's finds would put theirs off again. Nor under a hold, which is for the rewrite.
    const answered = !settled(sql) && !unanswered(sql);
    const pick =
      !holding && !answered && scanFirst(sql, now)
        ? undefined
        : (collect?.pick ?? pickOf(sql, context.entity.repoId));
    // The roots object lists the visible first (rootsBody): the engine keeps apart what only the
    // rest reach.
    const hidden = packs.filter((p) => p.hidden).map((p) => p.key);
    const split = { visible, hidden };
    // A scan's reachable set (readable.rs), garbage unless its swap puts it in force.
    const reachKey = `${storageKey(context.entity.repoId)}/${String(now)}-${crypto.randomUUID()}.reach`;
    const reach = pick === undefined ? { key: reachKey, seq } : null;
    if (reach !== null)
      PacksSql.insertGarbage(
        sql,
        reach.key,
        "a scan's reachable set",
        deadline,
      );
    const job: Job =
      pick === undefined
        ? {
            kind: "scan",
            ...roots.job,
            ...split,
            reach: reachKey,
          }
        : {
            kind: "rewrite",
            pack: pick,
            ...roots.job,
            key: collect?.key ?? newKey(context.entity.repoId, now),
            extra: newKey(context.entity.repoId, now),
            extraKept: newKey(context.entity.repoId, now),
            kept: collect?.kept ?? newKey(context.entity.repoId, now),
            ...split,
          };
    const def: PacksSql.JobDef = {
      jobId: crypto.randomUUID(),
      kind: job.kind,
      inputs: pick === undefined ? [] : [pick],
      outputKey: job.kind === "rewrite" ? job.key : null,
      startedAt: now,
      deadline,
      reach,
    };
    PacksSql.insertJob(sql, def);
    // The clean-up's scan also ends receives past their expiry, for a repository nobody pushes to.
    if (job.kind === "scan") ReceivesOps.sweepReceives(sql, now);
    // This scan answers what was asked before its roots were copied, and nothing asked since.
    // And the marks made before its roots were copied, and none since.
    if (
      job.kind === "scan" &&
      copied !== null &&
      PacksSql.selectWork(sql, MARKED) !== undefined &&
      PacksSql.selectWorkCursor(sql, MARKED) === copied.marked
    )
      PacksSql.setWorkCursor(sql, MARKED, scanCursor(def.jobId));
    if (job.kind === "scan" && unanswered(sql) && askedOf(sql) === asked)
      PacksSql.setWorkCursor(sql, ASKED, def.jobId);
    OrphansOps.noteWriter(sql, now);
    if (job.kind === "rewrite") {
      // Kept until the swap: a lost start or report starts the same job again, by key.
      PacksSql.setCollect(sql, {
        pick: job.pack,
        key: job.key,
        extras: collect?.extras ?? [],
        older: collect?.older ?? olderThan(packs, job.pack),
        kept: job.kept,
        ...(collect?.moved === undefined ? {} : { moved: collect.moved }),
      });
    }
    QueueSql.enqueue<SwapMessage>(
      sql,
      { type: "packs/swap", jobId: def.jobId },
      { priority: stepPriority(sql), scheduled: def.deadline },
    );
    return { def, job, packs };
  });
  if (started === undefined) return;
  const { def, job, packs } = started;
  try {
    await noteRootsSent(context, def.jobId, job);
    const granted = await grantFor(context, "job", null, packs);
    const accepted = await context.ports.engine.startJob({
      ...granted,
      objects: objectsOf(packs),
      bytes: packs.reduce((n, p) => n + p.bytes, 0),
      job_id: def.jobId,
      job,
    });
    context.storage.transactionSync(() => {
      PacksSql.dropForgotten(sql, accepted.forgotten);
    });
  } catch (error) {
    const at = Date.now();
    context.storage.transactionSync(() => {
      const message = error instanceof Error ? error.message : String(error);
      console.warn(
        failureLine(
          `packs: ${def.kind} ${def.jobId} of r${String(context.entity.repoId)} not started`,
          error,
        ),
      );
      PacksSql.endJob(sql, def.jobId, "refused", "not started: " + message);
      failed(sql, job.kind, at);
      markReclaim(sql, at + RECLAIM_RETRY_MS);
      // A build or a removal's look that found this job running goes now.
      SearchOps.afterJob(sql, at);
      RemovalOps.afterJob(sql, at);
    });
  }
}

/** A scan's swap: pack_live for the packs still listed, and a rewrite due if one is. */
function swapScan(
  sql: SqlStorage,
  repoId: number,
  job: PacksSql.JobVal,
  value: ScanResult,
  now: number,
): void {
  const packs = PacksSql.select(sql);
  // Each pack the report names is an item: its counts read, and written where they changed (replaceLive).
  countItems(value.packs.length);
  const listed = new Set(packs.map((p) => p.key));
  const clear = marksClear(sql, job.jobId);
  PacksSql.replaceLive(
    sql,
    value.packs.filter((p) => listed.has(p.key)),
    now,
    clear,
  );
  if (clear && PacksSql.select(sql).every((p) => p.stray === undefined))
    PacksSql.clearWork(sql, MARKED);
  // This scan looked at every marking so far: what it couldn't clear waits for a rewrite or a move.
  else if (clear && PacksSql.selectWork(sql, MARKED) !== undefined)
    PacksSql.setWorkCursor(sql, MARKED, MARKS_SCANNED);
  PacksSql.setScannedAt(sql, now);
  adoptReach(sql, job, value, now);
  if (askedOf(sql) === job.jobId) PacksSql.setWorkCursor(sql, ASKED, SCANNED);
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  works(sql, ["scan"], now);
  next(sql, repoId, now);
}

/**
 * A scan's reachable set, in force from its swap: what a read by id is checked against from then
 * on (selectReadable), the one it replaces garbage. Only one the job asked for, and never one older
 * than the set in force.
 */
function adoptReach(
  sql: SqlStorage,
  job: PacksSql.JobVal,
  value: ScanResult,
  now: number,
): void {
  const reach = job.reach;
  if (reach === null || reach === undefined || value.reach !== reach.key)
    return;
  const current = PacksSql.selectReach(sql);
  if (current !== undefined && current.seq > reach.seq) return;
  PacksSql.deleteGarbage(sql, [reach.key]);
  if (current !== undefined && current.key !== reach.key)
    PacksSql.insertGarbage(sql, current.key, "a reachable set replaced", now);
  PacksSql.setReach(sql, { ...reach, sha256: value.reachSha256 }, now);
}

/**
 * Said as an error, before its swap, when a rewrite of `pick` made the same pack again: every object
 * it held, listed as it was. Nothing it was picked for has changed, so the next scan would pick it
 * again, and scans and rewrites follow each other without end (githost#802).
 */
function noteSame(
  sql: SqlStorage,
  repoId: number,
  pick: string,
  value: RewriteResult,
): void {
  const was = PacksSql.select(sql).find((p) => p.key === pick);
  if (was === undefined) return;
  const as = was.hidden ? (value.kept?.objects ?? 0) : value.objects;
  if (as !== was.objects) return;
  const { key, why } = verdictOf(sql, repoId);
  console.error(
    `packs: r${String(repoId)}'s rewrite of ${pick} made the same pack again (${String(as)} objects), picked because ${key === pick ? why : "of an earlier scan"}`,
  );
}

/**
 * A rewrite's swap. Its pack left the list (a repack merged it): what it stored goes. A root moved
 * while it ran: collected again, at once. Else the output replaces the pack in place, the extras
 * are listed after the rest (holding only what the old pack alone held, so none overlaps), and the
 * old pack is garbage, which engines are told to forget (PacksSql.selectForgetNow). `wrong`: the
 * roots the list it walked from has wrong (wrongPage); with any, the old pack stays, the list is
 * seeded again, and the rewrite is collected again from that. Undefined, they weren't checked:
 * collected again too. → whether it swapped, for the caller's repack check.
 */
function swapRewrite(
  sql: SqlStorage,
  by: ShownBy,
  job: PacksSql.JobVal,
  value: RewriteResult,
  wrong: readonly string[] | undefined,
  now: number,
): boolean {
  const { repoId } = by;
  const [pick] = job.inputs;
  const { kept } = value;
  const stored = [
    value.key,
    ...value.extras.map((x) => x.key),
    ...(kept === null ? [] : [kept.key]),
  ];
  const collect = PacksSql.selectCollect(sql);
  const stale =
    pick === undefined
      ? "its pack left the list"
      : collect === undefined || collect.pick !== pick
        ? "its collect record is gone"
        : staleOf(PacksSql.select(sql), collect);
  if (pick === undefined || collect === undefined || stale !== undefined) {
    const why = stale ?? "its pack left the list";
    for (const k of stored) PacksSql.insertGarbage(sql, k, why, now);
    PacksSql.setCollect(sql, undefined);
    PacksSql.endJob(sql, job.jobId, "refused", why);
    works(sql, ["rewrite"], now);
    markReclaim(sql, now);
    return false;
  }
  if (value.key !== job.outputKey) {
    for (const k of stored)
      PacksSql.insertGarbage(sql, k, "a rewrite stored another key", now);
    PacksSql.endJob(
      sql,
      job.jobId,
      "refused",
      "the engine stored " + value.key,
    );
    failed(sql, "rewrite", now);
    markReclaim(sql, now + RECLAIM_RETRY_MS);
    return false;
  }
  const moved = rootsChanged(sql, by);
  const listWrong = wrong !== undefined && wrong.length > 0;
  if (moved || wrong === undefined || listWrong) {
    const refusals = (collect.moved ?? 0) + (listWrong ? 0 : 1);
    PacksSql.setCollect(sql, {
      pick,
      key: value.key,
      extras: value.extras.map((x) => x.key),
      older: collect.older,
      ...(collect.kept === undefined ? {} : { kept: collect.kept }),
      ...(refusals === 0 ? {} : { moved: refusals }),
    });
    PacksSql.endJob(
      sql,
      job.jobId,
      "refused",
      moved
        ? "a root moved during the rewrite: collected again"
        : wrong === undefined
          ? "its roots weren't checked: collected again"
          : "its list of roots was wrong: built again, and collected again",
    );
    if (listWrong) {
      console.error(
        `packs: r${String(repoId)}'s list of roots was wrong before a rewrite of ${pick} (${String(wrong.length)} or more, ${wrong.slice(0, 3).join(", ")}): nothing was dropped, and the list is built again`,
      );
      PacksSql.dropRootsBase(sql, now);
      failed(sql, "rewrite", now);
    }
    // The engine did its part, and the refs moved on: that's a busy repository, not a failure.
    else works(sql, ["rewrite"], now);
    // A list wrong again at once would be a fault of the queries' own: not a job a minute for it.
    // While a person waits, at once up to the first hold, and within one: the less has moved since
    // the last collect, the sooner the next ends. After a hold that ran out, a minute on, as ever.
    const atOnce =
      !settled(sql) &&
      (refusals <= SwapHold.HOLD_AFTER ||
        SwapHold.until(sql, now) !== undefined);
    markReclaim(
      sql,
      now + (listWrong ? RECLAIM_RETRY_MS : atOnce ? 0 : RECLAIM_COLLECT_MS),
    );
    return false;
  }
  noteSame(sql, repoId, pick, value);
  if (value.objects > 0)
    PacksSql.replaceInPlace(sql, pick, value, kept !== null);
  else {
    PacksSql.deletePack(sql, pick);
    PacksSql.insertGarbage(sql, value.key, "the rewrite kept nothing", now);
  }
  for (const x of [
    // What only kept roots newly reach is listed hidden, as the kept pack is.
    ...value.extras.map((p) => ({ ...p, hidden: p.hidden === true })),
    ...(kept === null ? [] : [{ ...kept, hidden: true }]),
  ])
    PacksSql.insert(
      sql,
      {
        key: x.key,
        objects: x.objects,
        bytes: x.bytes,
        agent: "githost",
        cut: null,
        merged: [pick],
        // An extra holds what roots that moved during the rewrite reach, kept roots' perhaps: a
        // clone isn't given it until a scan says it may be. The hidden output is marked too, until
        // a scan finds no visible root reaches into it (a kept tip restored, or a branch made at
        // its parent, while the rewrite ran): marked, a fetch's grant lists it (packsFor).
        stray: [PacksSql.UNKNOWN_TIP],
        ...(x.hidden ? { hidden: true } : {}),
      },
      // Only what the old pack alone held.
      {
        kind: "counted",
        duplicates: 0,
        against: PacksSql.select(sql).map((p) => p.key),
      },
      now,
    );
  // The packs' bytes changed (PacksSql counts them): the payer hears within the hour.
  StoredSql.queueSettle(sql, 0);
  // A scan soon, to clear the hidden output's mark. Until it does, planClone streams no whole clone
  // (a marked hidden pack), so a clone is served by the cover, or the engine when none is ready.
  if (kept !== null || value.extras.some((x) => x.hidden === true))
    noteMarked(sql, now);
  // Kept a week, but not while someone waits for a removal: it may hold what they want gone.
  PacksSql.insertGarbage(
    sql,
    pick,
    settled(sql) ? PacksSql.REWRITTEN : PacksSql.REWRITTEN_GONE,
    now,
  );
  PacksSql.addForget(sql, pick, now);
  // A push the engine checked against the old pack is refused as stale (git-receive).
  PacksSql.addRewritten(sql, pick);
  // What only the old pack held is no longer served: nor cached.
  PacksSql.bumpCacheEpoch(sql);
  PacksSql.setCollect(sql, undefined);
  PacksSql.endJob(sql, job.jobId, "swapped", null);
  works(sql, ["rewrite"], now);
  next(sql, repoId, now);
  return true;
}

/** Packs reclaim's state lists; the totals count them all. */
const RECLAIM_STATE_LIST = 200;

/**
 * Reclaim's state (RepoDomain GET /packs/reclaim, an administrator's through api): what the
 * repository stores against what it holds, and what reclaim does next, or why it does nothing: a
 * job under way, a rewrite to collect again, the last step's refusal, or reclaimPick's verdict
 * with its numbers. Local SQL only.
 */
function state(sql: SqlStorage, repoId: number): Packs.ReclaimState {
  const listed = PacksSql.selectReclaimPacks(sql, RECLAIM_STATE_LIST);
  const iso = (ms: number | undefined): string | null =>
    ms === undefined || ms <= 0 ? null : new Date(ms).toISOString();
  const job = PacksSql.selectRunningKind(sql);
  const collect = PacksSql.selectCollect(sql);
  const last = PacksSql.selectLastReclaimJob(sql);
  const error =
    last?.state === "refused" && last.lastError !== null
      ? last.lastError
      : null;
  const verdict = verdictOf(sql, repoId);
  const why =
    job !== undefined
      ? `a ${job} job is under way`
      : collect !== undefined
        ? `the rewrite of ${collect.pick} is collected again on its next start`
        : error !== null
          ? `the last step was refused: ${error}`
          : verdict.key !== undefined
            ? `next rewrites ${verdict.key}: ${verdict.why}`
            : unanswered(sql)
              ? "next scans for what was removed since the last scan began"
              : verdict.why;
  return {
    packs: listed.packs,
    packs_total: listed.total,
    bytes_total: listed.bytes,
    live_total: listed.live,
    scanned_at: iso(PacksSql.selectScannedAt(sql)),
    reach_sha256: PacksSql.selectReach(sql)?.sha256 ?? null,
    due_at: iso(PacksSql.selectWork(sql, "reclaim")),
    job: job ?? null,
    collect:
      collect === undefined ? null : { pick: collect.pick, key: collect.key },
    cap: REPACK_MAX_BYTES,
    error,
    why,
  };
}

/**
 * A reclaim job refused (its engine failed, or its deadline passed): tried again later, from a roots
 * object stored anew, which reads every root once: at most every RECLAIM_RETRY_MS, while jobs fail.
 */
function refused(sql: SqlStorage, what: "scan" | "rewrite", now: number): void {
  failed(sql, what, now);
  PacksSql.distrustRootsBase(sql, now);
  markReclaim(sql, now + RECLAIM_RETRY_MS);
}

export type { HoldStep };
export {
  COMPARE_ROWS,
  COPY_PAGE,
  copying,
  held,
  owed,
  MAX_ROOTS,
  SYNC_CURSORS,
  SYNC_ROW,
  noteRootsSent,
  RECLAIM_STATE_LIST,
  state,
  RECLAIM_EVERY_MS,
  RECLAIM_STRAY_MS,
  RECLAIM_RETRY_MS,
  RECLAIM_COLLECT_MS,
  afterJob,
  askReclaim,
  settled,
  stepPriority,
  copyRoots,
  rootsChanged,
  wrongPage,
  foldLong,
  jobRoots,
  markReclaim,
  noteHidden,
  noteExpired,
  noteVisibility,
  noteMerged,
  noteReachChanged,
  noteReclaim,
  noteStray,
  reclaim,
  ROOT_LINE,
  ROOT_QUERIES,
  STAYING_QUERIES,
  refused,
  rootsBody,
  swapRewrite,
  swapScan,
};

// The pack aspect's messages (backend-actor): a push's two continuations, both must-not-be-lost.
// - packs/receive-expire, queued by receives-ops.ts sweepReceives for a receive past its expiry: a push RepoService
//   never committed (it died, or the client hung up) releases its reservation, and its pack, if the
//   engine stored one, is garbage. A receive committed first is gone, and the message does nothing.
// - packs/settle: the Tenant's usage settled for one reservation (idempotent by its id there): the
//   bytes a push added, or 0 to release what it reserved; or a create's repository slot, counted.
//   Enqueued in the transaction that decided it, so a settle is never lost and never sent for an
//   undecided write. A failed call schedules its own retry, doubling from 2 s up to an hour.
// - packs/repack and packs/swap: a Container job's start and end (jobs-ops.ts).
// - packs/reclaim: reclaim's scan or rewrite, started as a Container job (reclaim-ops.ts).
// - packs/index: code search's index build, started as a Container job (search/search-ops.ts).
// - packs/commits: a step of commit search's walk, one engine log page (search/commits-ops.ts).
// - packs/mirror: the mirror's push (mirror-ops.ts).
// - packs/collect: garbage packs deleted from R2 past their grace, a page at a time (collect-ops.ts).
// - packs/orphans: packs a job stored and never listed, found a page at a time (orphans-ops.ts).
import { failureLine } from "@githost/lib/failure-line";
import * as ForksSql from "../forks/forks-sql.ts";
import type { SqlStorage } from "@cloudflare/workers-types";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as RepoSql from "../repo/repo-sql.ts";
import type * as Repo from "../repo/repo.ts";
import { storageKey } from "../git/git-fetch.ts";
import type * as Jobs from "./jobs.ts";
import * as JobsOps from "./jobs-ops.ts";
import * as PacksSql from "./packs-sql.ts";
import * as CheckOps from "./check-ops.ts";
import * as CoverOps from "./cover-ops.ts";
import * as CollectOps from "./collect-ops.ts";
import * as OrphansOps from "./orphans-ops.ts";
import * as ReclaimOps from "./reclaim-ops.ts";
import * as RemovalOps from "./removal-ops.ts";
import * as CommitsOps from "../search/commits-ops.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as SearchOps from "../search/search-ops.ts";
import type * as Mirror from "../mirror/mirror.ts";
import * as MirrorOps from "../mirror/mirror-ops.ts";
import { LISTED_MOST } from "./jobs-table.ts";

interface PacksReceiveExpireMessage {
  readonly type: "packs/receive-expire";
  readonly id: string;
}

/** A reservation settled: released, with the repository's stored total told in the same call. */
interface PacksSettleMessage {
  readonly type: "packs/settle";
  /** Absent only from one queued before every settle had one: it tells the total. */
  readonly reservationId?: string | undefined;
  /**
   * 1: a create's slot, counted however late this runs (the Tenant drops an expired reservation,
   * and with it the slot it held). Absent: the reservation's own.
   */
  readonly repos?: 1 | undefined;
  /** Failed calls so far: the next waits twice as long. */
  readonly failures: number;
}

type PacksMessage =
  | PacksReceiveExpireMessage
  | PacksSettleMessage
  | CheckOps.CheckMessage
  | CoverOps.CoverMessage
  | CoverOps.CoverSwapMessage
  | CoverOps.CoverReachMessage
  | RemovalOps.RemovalMessage
  | RemovalOps.RemovalStartMessage
  | Mirror.MirrorMessage
  | CollectOps.CollectMessage
  | OrphansOps.OrphansMessage
  | Jobs.CommitsMessage
  | Jobs.IndexMessage
  | Jobs.ReclaimMessage
  | Jobs.RepackMessage
  | Jobs.SwapMessage;

const SETTLE_FIRST_MS = 2_000;
const SETTLE_MAX_MS = 3_600_000;

/**
 * Settle a reservation, in the caller's transaction, beside the write that stored what it was held for
 * or decided against it: the payer lets it go and is told the repository's stored total, which has
 * what was stored. Nothing for "", a hold the Tenant didn't need (Usage.ReserveBody.counted).
 */
function enqueueSettleOf(
  sql: SqlStorage,
  reservationId: string,
  repos?: 1,
): void {
  if (reservationId === "") return;
  QueueSql.enqueue<PacksSettleMessage>(
    sql,
    { type: "packs/settle", reservationId, repos, failures: 0 },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/**
 * Count `delta` bytes in the repository's stored total, in the caller's transaction, settling the
 * reservation that held room for them, if one did, which tells the payer; else it's told as any change is.
 */
function enqueueStored(
  sql: SqlStorage,
  delta: number,
  reservationId: string,
): void {
  if (reservationId === "") {
    StoredSql.addStoredBytes(sql, delta);
    return;
  }
  RepoSql.addStored(sql, delta);
  enqueueSettleOf(sql, reservationId);
}

/**
 * Whether nothing was held for this receive (Usage.ReserveBody.counted): what it stores reaches the
 * Tenant in the stored total its facts take there.
 */
const countsPushed = (receive: PacksSql.Receive): boolean =>
  receive.reservation === "";

/** Settle a receive, whether or not it stored anything. */
function enqueueSettle(context: Repo.Context, receive: PacksSql.Receive): void {
  enqueueSettleOf(context.sql, receive.reservation);
}

/** End a receive no commit applied: its reservation released, its pack (if stored) garbage. In the caller's transaction. */
function expireReceive(
  context: Repo.Context,
  receive: PacksSql.Receive,
  reason: string,
  now: number,
): void {
  PacksSql.insertGarbage(context.sql, receive.packKey, reason, now);
  enqueueSettle(context, receive);
}

async function receiveExpire(
  context: Repo.Context,
  message: PacksReceiveExpireMessage,
): Promise<void> {
  const receive = context.storage.transactionSync(() => {
    const taken = PacksSql.takeReceive(context.sql, message.id);
    if (taken !== undefined)
      expireReceive(context, taken, "receive expired", Date.now());
    return taken;
  });
  // A staged push's upload, which the receive owned: a push its client left mid-pack
  // never reached RepoService's own abort, which went with the cancelled invocation. One completed
  // already answers an error: nothing left to end.
  const uploadId = receive?.uploadId ?? null;
  if (receive === undefined || uploadId === null) return;
  try {
    await context.env.packs
      .resumeMultipartUpload(`packs/${receive.packKey}`, uploadId)
      .abort();
  } catch (error) {
    console.log(
      failureLine(
        `packs/receive-expire ${receive.packKey}: upload ${uploadId} not aborted`,
        error,
      ),
    );
  }
}

async function receiveSettle(
  context: Repo.Context,
  message: PacksSettleMessage,
): Promise<void> {
  const repo = context.entity;
  try {
    await context.ports.tenant.settle(repo.tenantId, {
      repoId: repo.repoId,
      reservationId: message.reservationId,
      stored: StoredSql.selectTold(context.sql),
      repos: message.repos,
    });
  } catch (error) {
    const failures = message.failures + 1;
    console.warn(
      failureLine(
        `packs/settle r${String(repo.repoId)} ${message.reservationId ?? ""} (failure ${String(failures)})`,
        error,
      ),
    );
    QueueSql.enqueue<PacksSettleMessage>(
      context.sql,
      { ...message, failures },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled:
          Date.now() +
          Math.min(SETTLE_MAX_MS, SETTLE_FIRST_MS * 2 ** (failures - 1)),
        failing: true,
      },
    );
  }
}

async function receivePacksMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: PacksMessage,
): Promise<void> {
  switch (message.type) {
    case "packs/receive-expire":
      return receiveExpire(access.context, message);
    case "packs/settle":
      return receiveSettle(access.context, message);
    case "packs/repack":
      return JobsOps.repack(access.context);
    case "packs/reclaim":
      return ReclaimOps.reclaim(access.context);
    case "packs/index":
      return SearchOps.index(access.context);
    case "packs/check":
      return CheckOps.start(access.context, message);
    case "packs/cover":
      return CoverOps.start(access.context, message);
    case "packs/cover-swap":
      CoverOps.swap(access.context, message);
      return;
    case "packs/cover-reach":
      return CoverOps.reach(access.context, message);
    case "packs/removal":
      return RemovalOps.look(access.context, message);
    case "packs/removal-start":
      return RemovalOps.start(access.context, message);
    case "packs/mirror":
      return MirrorOps.start(access.context);
    case "packs/commits":
      return CommitsOps.walk(access.context);
    case "packs/collect":
      return CollectOps.collect(access.context);
    case "packs/orphans":
      return OrphansOps.sweep(access.context);
    case "packs/swap":
      return JobsOps.swap(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

/** Whether a Domain message is this aspect's: its type's prefix. */
function isPacksMessage(message: Queue.Message): message is PacksMessage {
  return message.type.startsWith("packs/");
}

/**
 * After a purge begins, how long its packs stay: a fetch planned just before can still be reading
 * them.
 */
const PURGE_GRACE_MS = 15 * 60_000;

/**
 * The deletion saga's packs, after the name (repo-actor.ts): every object stored under the repository's prefix
 * deleted, live packs, garbage and orphans alike, by listing R2 rather than trusting the tables.
 * One page per step: EngineService list, then delete of what it listed, 2 subrequests, under a
 * job grant that writes this prefix only. Answers "done" once a list comes back empty, recorded
 * (`purged`), or the delay before the next step: the rest of the grace from `purgedAt`, or 0 for
 * the next page. A failed call throws, and the saga backs off.
 *
 * A repository in a fork network releases each page to the network's ledger first, and
 * deletes only what the ledger answers no one holds: a pack a fork still borrows stays, an orphan
 * the ledger deletes with its last borrow. Kept keys stay listed, so its listing pages on by cursor
 * (`purge-cursor`) and ends at the last page. 3 subrequests a step, and the step that finds its
 * code search segments gone (`search-purged`) one more, as does the step that finds its flights' parts
 * gone (`flights-purged`).
 */
async function purgeStep(
  context: Repo.Context,
  purgedAt: number,
  now: number,
): Promise<number | "done"> {
  if (PacksSql.selectPurged(context.sql)) return "done";
  const after = purgedAt + PURGE_GRACE_MS;
  if (now < after) return after - now;
  const repo = storageKey(context.entity.repoId);
  // Its code search segments first, a page a step (2 subrequests): no fork borrows them.
  if (PacksSql.selectCount(context.sql, "search-purged") === 0) {
    const segments = await context.ports.engine.listPacks(repo, null, "search");
    if (segments.objects.length > 0) {
      await context.ports.engine.deletePacks(
        repo,
        segments.objects.map((o) => o.key),
      );
      return 0;
    }
    PacksSql.setCount(context.sql, "search-purged", 1);
  }
  // Its flights' parts, a page a step (2 subrequests): a clone being followed
  // when the purge began is long over by now (PURGE_GRACE_MS), and no fork reads another's flight.
  // R2's lifecycle rule on flights/ would take them within a day; the purge doesn't wait for it.
  if (PacksSql.selectCount(context.sql, "flights-purged") === 0) {
    const parts = await context.ports.engine.listPacks(repo, null, "flights");
    if (parts.objects.length > 0) {
      await context.ports.engine.deletePacks(
        repo,
        parts.objects.map((o) => o.key),
      );
      return 0;
    }
    PacksSql.setCount(context.sql, "flights-purged", 1);
  }
  const networkId = ForksSql.selectNetwork(context.sql);
  if (networkId !== undefined && PacksSql.selectOwnPurged(context.sql))
    return releaseBorrowedStep(context, networkId, repo);
  const page = await context.ports.engine.listPacks(
    repo,
    networkId === undefined ? null : PacksSql.selectPurgeCursor(context.sql),
  );
  if (page.objects.length === 0) return ownDone(context, networkId, repo);
  const keys = page.objects.map((o) => o.key);
  const deletable =
    networkId === undefined
      ? keys
      : await context.ports.forks.release(
          networkId,
          context.entity.repoId,
          keys,
        );
  if (deletable.length > 0)
    await context.ports.engine.deletePacks(repo, deletable);
  if (networkId === undefined) return 0;
  if (page.cursor === null) return ownDone(context, networkId, repo);
  PacksSql.setPurgeCursor(context.sql, page.cursor);
  return 0;
}

/** One owner's borrowed keys: those listed here first, then those held for a deleted head's pulls. */
function nextBorrowed(
  context: Repo.Context,
  repo: string,
  limit: number,
): string[] {
  const listed = PacksSql.selectBorrowed(context.sql, repo + "/", limit);
  return listed.length > 0 ? listed : ForksSql.selectHeld(context.sql, limit);
}

/** The own prefix is done: a purge that borrowed goes on to release what it did; any other is done. */
function ownDone(
  context: Repo.Context,
  networkId: number | undefined,
  repo: string,
): number | "done" {
  if (networkId === undefined || nextBorrowed(context, repo, 1).length === 0) {
    PacksSql.markPurged(context.sql);
    return "done";
  }
  PacksSql.markOwnPurged(context.sql);
  return 0;
}

/**
 * A networked purge's second part: the keys it borrowed, one owner's ≤ 1,000 a step, released to
 * the ledger (1); what that leaves no one holding (orphans their owner released first) is deleted
 * under its owner's prefix (≤1), and the keys leave the list. 2 subrequests.
 */
async function releaseBorrowedStep(
  context: Repo.Context,
  networkId: number,
  repo: string,
): Promise<number | "done"> {
  const keys = nextBorrowed(context, repo, 1000);
  if (keys.length === 0) {
    PacksSql.markPurged(context.sql);
    return "done";
  }
  const deletable = await context.ports.forks.release(
    networkId,
    context.entity.repoId,
    keys,
  );
  if (deletable.length > 0) {
    const first = deletable[0] ?? "";
    await context.ports.engine.deletePacks(
      first.slice(0, first.indexOf("/")),
      deletable,
    );
  }
  context.storage.transactionSync(() => {
    for (const key of keys) PacksSql.deletePack(context.sql, key);
    ForksSql.dropHeld(context.sql, keys);
  });
  return 0;
}

/** Whether the purge's packs are all deleted. */
const purged = (context: Repo.Kept): boolean =>
  PacksSql.selectPurged(context.sql);

const packsPolicies: Queue.Policies<PacksMessage> = {
  "packs/receive-expire": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "A push never committed holds its reservation against the payer's limit, and its stored pack is reachable by nothing, until this runs. Queued by the first start or clean-up scan after the receive's expiry (receives-ops.ts).",
    // A staged push's upload aborted.
    cost: 1,
    // One receive taken, its pack made garbage and its settle queued: 4 read, 9 written
    // (storage-rows.test.ts).
    rows: { read: 10, written: 15 },
  },
  "packs/settle": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "A push's usage, decided in its commit's transaction, or a create's slot, in its construction's: lost, the payer's count is wrong forever. Queued so neither makes the call, and retried by itself.",
    cost: 1,
    rows: { read: 20, written: 4 },
  },
  "packs/repack": {
    kind: "may-be-dropped",
    why: "A merge repackPlan says is due, marked by a pack insert: ordered against the swap that lists its output. Lost, the next insert marks it again, and only streaming efficiency waits. Its one call starts the Container job.",
    cost: 1,
    // Its items are the packs it merges: about 4 rows a pack, to tell which side of a scan each is on
    // (selectMergeSides), its row in the list, and while a removal waits its last scan's row (what
    // reclaim owes, ReclaimOps.owed); at most JobsOps.MAX_MERGE (64). Measured with 5, 15 and 41
    // packs and nobody waiting: 31, 81 and 211 rows read; 225 merging 34 while a removal waited.
    // And the list itself, read to plan the merge.
    rows: {
      read: 50 + LISTED_MOST,
      written: 16,
      each: { read: 6, written: 0, most: JobsOps.MAX_MERGE },
    },
  },
  "packs/reclaim": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Reclaim's next step (a scan, or a rewrite of the pack it picked): how a pushed-away object leaves storage. Lost, its mark stays set and nothing sends it again until the next deletion or forced update. Two calls: the job's roots stored (EngineService put), then the Container job started; a failed start is recorded and retried by itself, never thrown.",
    cost: 2,
    // Its items are the roots its sync takes and stores (ReclaimOps.SYNC_ROW): none on most
    // steps, a seed's on the first and after a deploy that changes the root queries.
    rows: {
      read: 100 + LISTED_MOST + ReclaimOps.SYNC_CURSORS,
      // While it's failing, its mark and the step kept waiting are written too (failingSince).
      written: 35 + ReclaimOps.SYNC_CURSORS,
      each: ReclaimOps.SYNC_ROW,
    },
  },
  "packs/index": {
    kind: "may-be-dropped",
    why: "A code index build, marked by a push to HEAD's branch or a query that found the index behind: ordered against the pack jobs, one at a time. Lost, its mark stays set and the next job's end, push or query sends it again; only the index's freshness waits. Its one call starts the Container job; a failed start is recorded and marked again, never thrown.",
    cost: 1,
    // The pack list when it isn't kept in memory, a row a pack, and 13 read past it (commit-removed.test.ts, 57 packs).
    rows: { read: 20 + LISTED_MOST, written: 17 },
  },
  "packs/mirror": {
    kind: "may-be-dropped",
    why: "The mirror's push, wanted when its default branch or a v* tag moves, when it's set up, or when an admin asks: ordered against the pack jobs, one at a time. Lost, its want stays on the mirror's row and the next pack job's end, push or ask sends it again; only the mirror's freshness waits. At most four calls: for a repository that isn't public, whether whoever set the mirror up still has a role and an account that can act, then the key as given to the mirror, and the Container job's start (or, when they can't reach it, the owner's people, to tell them, and nothing more); a failed start is recorded and tried again later, never thrown.",
    cost: 4,
    // Its items are the refs it pushes, a row each, MAX_TAGS tags and the default branch at most.
    // Past them, 9 read and 8 written (mirror.test.ts, 2 tags and 200), and the pack list when
    // it isn't kept in memory, a row a pack.
    rows: {
      read: 12 + LISTED_MOST,
      written: 15,
      each: { read: 1, written: 0, most: MirrorOps.MAX_TAGS + 1 },
    },
  },
  "packs/cover": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A clone's cover, which full clones wait for: lost, its row stays running until its deadline's packs/cover-swap fails it, and clones asking meanwhile wait on it. Two calls: the roots object's put, then the Container job's start; a failed start ends the cover failed, never thrown.",
    cost: 2,
    rows: { read: 30, written: 11 },
  },
  "packs/cover-swap": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A cover's report made the ready cover, or its deadline: lost, the cover stays building and clones wait on it until the next ask finds it past its deadline. No call: one transaction.",
    cost: 0,
    rows: { read: 60, written: 20 },
  },
  "packs/cover-reach": {
    kind: "must-not-be-lost",
    ifStuck: "waiting",
    why: "A suspended rest's reach check, after a clone ref moved away from a tip it holds: lost, the rest stays suspended, never served, and full clones wait on it and then have the engine build theirs. At most MAX_REACH (8) engine reach calls, one per tip that moved away; an error drops the rest, never thrown.",
    cost: 8,
    // Measured at 37 read and 2 written with ten branches (cover.test.ts), and two reads more for
    // each clone ref (its name index's entry and its row): whether a tip moved away from is still
    // reached is judged against every ref a clone is given, as the advertisement and a cover's start
    // read them. It's asked only when a ref moves away from what a ready rest holds, and the other
    // way out, dropping the rest, costs the repository a new cover's build. The fixed part only; the
    // per-ref part is in tests/system/rows.json's `grows`.
    rows: { read: 56, written: 5 },
  },
  "packs/check": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "An administrator's connectivity check, recorded as the running pack job: lost, its job holds the repository's one job slot until its deadline swap refuses it. Two calls: the roots object's put, then the Container job's start; a failed start ends the job refused, never thrown.",
    cost: 2,
    // Its items are its sync's roots, as packs/reclaim's: a check whose roots are stored reads 14
    // rows and writes 1, with 1 branch or 5,000 (check.test.ts).
    rows: {
      read: 80 + ReclaimOps.SYNC_CURSORS,
      written: 15 + ReclaimOps.SYNC_CURSORS,
      each: ReclaimOps.SYNC_ROW,
    },
  },
  "packs/removal": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A removal's step, which an administrator waits for: its job reserved and a page of its roots copied, then sent again for the next page, or packs/removal-start once they're all copied. Lost, the removal stays where it is and no other can be asked. No calls. Sent again when a pack job it waited for ends.",
    cost: 0,
    // Its items are the roots it copies, at most a page a message (ReclaimOps.COPY_PAGE): a full page
    // of 4,096 read 8,204 rows and wrote 12,301 (removal.test.ts).
    rows: {
      read: 120 + LISTED_MOST,
      written: 27,
      each: { read: 2, written: 3, most: ReclaimOps.COPY_PAGE },
    },
  },
  "packs/removal-start": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A removal step's job started, its roots all copied. Lost, the job's row stays running until its deadline, and the removal with it. Two calls: the roots object's put, then the Container job's start; a failed start ends the removal failed, never thrown.",
    cost: 2,
    // Its items are the roots it sends, up to ReclaimOps.MAX_ROOTS: each read to count it, to stream
    // the list to the engine outside any transaction, and once more as the copy's last page is read.
    // 4,106 roots read 12,363 rows and wrote 40 (removal.test.ts).
    rows: {
      read: 120,
      written: 40,
      each: { read: 3, written: 0, most: ReclaimOps.MAX_ROOTS },
    },
  },
  "packs/commits": {
    kind: "may-be-dropped",
    why: "A step of commit search's walk, marked by a push to HEAD's branch, by the step before, or by a query that found the index behind. Lost, its mark stays set, and the next push, or a query once it's overdue, sends it again; only the index's freshness waits. Its one call is the engine's log page; a failure is logged and put off (1 h, 6 h, then 24 h in a row), never thrown.",
    cost: 1,
    // A fixed part and a part per commit the step adds, up to a page (commits-ops.ts WALK_ROWS).
    rows: CommitsOps.WALK_ROWS,
  },
  "packs/collect": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Garbage packs leave R2 only through it: lost, its mark stays set and nothing arms another, so a pushed-away object reclaim rewrote out stays stored. One page per step, at most 1,000 keys, one EngineService delete (and the ledger's release first in a fork network); a failure retries itself with backoff, never thrown.",
    cost: 2,
    // Its items are the rows it deletes. What it reads past those grows with all the garbage waiting:
    // each page is found by a scan of it, and so is when the next is due. The rows suite leaves more the
    // longer it runs: 294 read in an ordinary run, 385 in one of 68 minutes, where the two scans were 198 and 182.
    // An index in that order would cost more than it saves here: a row written costs as much as 1,000 read, and
    // each garbage row would write its index entry and delete it. It pays once a step that deletes one row
    // reads past about 2,000, so the limit is half that, which no run of the suite should reach by being slow.
    // Not measured: how much waits in a busy repository on githost.ai, where what a rewrite replaced stays a week.
    // Thousands of rows there would make the index right.
    rows: {
      read: 1_000,
      written: 8,
      each: { read: 1, written: 1, most: CollectOps.COLLECT_PAGE },
    },
  },
  "packs/orphans": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A page of the orphan sweep: packs a job stored and never listed (a rewrite's extras whose report never came) leave R2 only through it. Lost, its mark stays set and nothing arms another. One page per step, at most 1,000 keys, one EngineService list; a failed list retries itself, never thrown.",
    cost: 1,
    // Its items are the keys its page lists: each looked up (3 read) and, an orphan, made garbage
    // (2 written). Measured at 9 read and 11 written past them (orphans.test.ts, 3 and 300 keys).
    rows: {
      read: 20,
      written: 20,
      // The engine's LIST_PAGE, as a number: config reaches only data (orphans.test.ts holds them equal).
      each: { read: 4, written: 3, most: 1_000 },
    },
  },
  "packs/swap": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A job's end, on its report or at its deadline: only it lists the output or makes it garbage, and frees the repository for its next job. One transaction, no call; a rewrite's checks its roots first, a page a message. Every failure is recorded as a refusal.",
    cost: 0,
    // Its items are the packs the job may retire (its inputs): each kept a week, then deleted
    // through its pack_garbage row. A merge takes at most MAX_MERGE. Each input reads about 6: 4 to
    // tell which side of a scan it's on (selectMergeJudged), its row out of the list, and its last
    // scan, for whether reclaim owed it (ReclaimOps.noteMerged). A merge of 33 read 348 in all. And
    // the list, read again after each write to it: for its log line, and to plan the next merge and
    // the next reclaim step, up to five times (723 read beside 85 listed). Each input wrote 4.4 in a merge of 64 (commit-removed's system test).
    // A scan's swap writes each listed pack's row of what it found (pack_live), whatever its inputs.
    // Planning the next merge judges which side of the reachable set each key of its plan is on,
    // about 4 rows a key, at most MAX_MERGE keys, twice where a hidden merge is planned first, and a
    // rewrite's swap plans twice (noteInsert, then noteRepack). And a rewrite's swap checks one page
    // of its roots first (ReclaimOps.wrongPage), sending itself again until the last: at most
    // COMPARE_ROWS a message, however many roots (githost/githost#651).
    // A removal's clearing reads every review comment a few times, so those are its items: a step whose
    // comments are more roots than MAX_ROOTS never gets this far. 3,010 read 15,567 rows (removal.test.ts).
    rows: {
      read:
        170 +
        5 * LISTED_MOST +
        4 * 4 * JobsOps.MAX_MERGE +
        ReclaimOps.COMPARE_ROWS,
      written: 21 + LISTED_MOST,
      each: { read: 6, written: 5, most: ReclaimOps.MAX_ROOTS },
    },
  },
};

export type {
  PacksMessage as Message,
  PacksReceiveExpireMessage as ReceiveExpireMessage,
  PacksSettleMessage as SettleMessage,
};
export {
  countsPushed,
  enqueueSettle,
  enqueueSettleOf,
  enqueueStored,
  expireReceive,
  isPacksMessage,
  packsPolicies as policies,
  PURGE_GRACE_MS,
  purged,
  purgeStep,
  receivePacksMessage as receive,
};

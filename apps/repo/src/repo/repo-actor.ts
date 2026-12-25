// The repo aspect's messages: the delete and transfer sagas.
// Each is one message pointing at its job row, must not be lost, and never lets a throw out: a failed
// step is recorded on the row and the message reschedules itself with backoff, doubling from 2 s up
// to an hour. Each step's flag is set in the transaction after its call answers, so a death between
// the answer and the write reruns the call, and every receiver is idempotent.
//
// Interleaving
// - await on each step's call (directory, Tenant): requests run meanwhile, and every route's gate
//   answers not-found on the tombstone, so nothing writes. After: the job row is re-read before the
//   next step.
// - The wipe (deleteAll) is last, after every external resource is gone (backend-domain).
import { failureLine } from "@githost/lib/failure-line";
import * as ImagesActor from "../images/images-actor.ts";
import * as LfsActor from "../lfs/lfs-actor.ts";
import * as AuditActs from "../audit/audit-acts.ts";
import * as AuditSql from "@githost/lib/audit-sql";
import * as SavedNamesMark from "../saved-names/saved-names-mark.ts";
import * as KeysTold from "../keys/keys-told.ts";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ForksOps from "../forks/forks-ops.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import * as ImportsOps from "../imports/imports-ops.ts";
import { MAX_OPEN_IMPORTS } from "../imports/imports.ts";
import * as ObjectPurgeOps from "../object-purge/object-purge-ops.ts";
import * as PacksActor from "../packs/packs-actor.ts";
import * as SiteAdmins from "../notify/site-admins.ts";
import * as ReplicationOps from "../replication/replication-ops.ts";
import { BEACON_MAX_AGE_S } from "./beacon-port.ts";
import * as PitrOps from "./pitr-ops.ts";
import type * as Repo from "./repo.ts";
import * as RepoOps from "./repo-ops.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as RepoSql from "./repo-sql.ts";
import * as WikiTell from "../wiki/wiki-tell.ts";

interface RepoDeleteMessage {
  readonly type: "repo/delete";
}

interface RepoPurgeMessage {
  readonly type: "repo/purge";
}

interface RepoRestoreMessage {
  readonly type: "repo/restore";
}

interface RepoTransferMessage {
  readonly type: "repo/transfer";
  readonly generation: number;
}

/**
 * repo/beacon-purge: a change that stops a stranger reading the repository at a name the beacon
 * may have kept (made not public, renamed, transferred, deleted), enqueued in that change's
 * transaction. `since`: when it was made; past the beacon's max-age every kept answer has expired.
 */
interface RepoBeaconPurgeMessage {
  readonly type: "repo/beacon-purge";
  readonly since: number;
  readonly attempt: number;
  /** Whose answers: its wiki's, or its own when there's none. */
  readonly repoId?: number;
}

/** The streams' epoch it was found at: repo/pitr-ops.ts foundRecovered. */
interface RepoRecoveredMessage {
  readonly type: "repo/recovered";
  readonly epoch: number;
}

type RepoMessage =
  | RepoBeaconPurgeMessage
  | RepoRecoveredMessage
  | RepoDeleteMessage
  | RepoPurgeMessage
  | RepoRestoreMessage
  | RepoTransferMessage;

/** The saga's own backoff: doubling from 2 s, up to an hour. */
const SAGA_FIRST_MS = 2_000;
const SAGA_MAX_MS = 3_600_000;

const sagaBackoff = (failures: number): number =>
  Math.min(SAGA_MAX_MS, SAGA_FIRST_MS * 2 ** Math.max(0, failures - 1));

/** How long the delete waits for the stream to ack its `deleted` event before looking again. */
const DRAIN_POLL_MS = 5_000;

/** How long a waiting purge goes before it looks again: a tenth of how long it has waited, at most an hour. */
const purgePoll = (since: number, now: number): number =>
  // Whole milliseconds: the queue's times are integers, and it refuses any other.
  Math.min(
    SAGA_MAX_MS,
    Math.max(DRAIN_POLL_MS, Math.floor((now - since) / 10)),
  );

const DAY_MS = 24 * 3600_000;
/** Site administrators hear that a purge is waiting once it has for this long, and then each TELL_AGAIN_MS. */
const TELL_AFTER_MS = DAY_MS;
const TELL_AGAIN_MS = 7 * DAY_MS;

/** What a purge waits for, said to a site administrator: `account` is whose the repository was. */
type Waiting = (account: string) => string;

const ON_CHANGES: Waiting = () =>
  "githost is still sending out its last changes";
const ON_AUDIT: Waiting = (account) =>
  `githost is still saving its audit log to ${account}`;
const ON_SECRETS: Waiting = (account) =>
  `githost is still saving its secrets' audit log to ${account}`;
const ON_BASES: Waiting = () =>
  "githost is still telling its forks and the repositories its pull requests are open in";
const ON_FAILURE: Waiting = () => "the last try failed. githost keeps trying";

/** The purge's one line in a site administrator's notifications, as `title` says it now. */
function tellOfPurge(
  context: Repo.Context,
  who: SiteAdmins.SiteAdmins,
  title: (name: string) => string,
  now: number,
): void {
  const repo = context.entity;
  const id = `delete-waits:${String(repo.repoId)}`;
  // The number too: the name may be another repository's by now, and the logs go by the number.
  const name = `${SiteAdmins.nameFor(repo, who)} (repository ${String(repo.repoId)})`;
  SiteAdmins.tell(
    context,
    who,
    {
      event: `${id}:${String(now)}`,
      id,
      title: title(name),
      url: "/docs/selfhost/retention#when-a-deletion-doesnt-finish",
    },
    now,
  );
}

/**
 * Tell the site administrators that this purge has waited more than a day, on `what`: it waits as long as
 * it must (its audit log's copies are the only ones left once it's gone), so somebody has to know.
 * A failed read of who they are is logged, and the next try tells them. At most one subrequest.
 */
async function tellWaiting(
  context: Repo.Context,
  job: RepoSql.Deletion,
  what: Waiting,
  now: number,
): Promise<void> {
  const since = job.purgedAt;
  if (since === null || now - since < TELL_AFTER_MS) return;
  if (job.toldAt !== null && now - job.toldAt < TELL_AGAIN_MS) return;
  let who: SiteAdmins.SiteAdmins;
  try {
    who = await context.ports.directory.siteAdmins(context.entity.ownerId);
  } catch (error) {
    console.error(
      failureLine("repo/delete: site administrators unread", error),
    );
    return;
  }
  const days = Math.floor((now - since) / DAY_MS);
  const waited = days === 1 ? "a day" : String(days) + " days";
  const account =
    who.owner === null ? "its owner's account" : `${who.owner}'s account`;
  context.storage.transactionSync(() => {
    RepoSql.setDeletionTold(context.sql, now);
    tellOfPurge(
      context,
      who,
      (name) =>
        `${name} still isn't deleted for good after ${waited}: ${what(account)}.`,
      now,
    );
  });
}

/** Site administrators heard that it was waiting: the same line now says it's done. One subrequest. */
async function tellDone(context: Repo.Context, now: number): Promise<void> {
  const who = await context.ports.directory.siteAdmins(context.entity.ownerId);
  context.storage.transactionSync(() => {
    RepoSql.setDeletionTold(context.sql, null);
    tellOfPurge(
      context,
      who,
      (name) => `${name} has now been deleted for good.`,
      now,
    );
  });
}

const describe = (e: unknown): string =>
  e instanceof Error ? e.message : String(e);

/**
 * repo/delete: the window's parts after the request's tombstone (the directory row deleted, the
 * stream drained, the slot uncounted); then, once a purge began, the purge's (the stream drained of
 * `purged` and the audit log's copies, the Tenant's rows, the directory row and its name, the packs). Forward-only: the client
 * was told 204 (or 202).
 */
async function receiveRepoDelete(context: Repo.Context): Promise<void> {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined) return;
  const again = (delayMs: number, failing?: true): void => {
    QueueSql.enqueue(
      context.sql,
      { type: "repo/delete" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + delayMs,
        failing,
      },
    );
  };
  /** Look again later, since the purge waits for `what`. */
  const waits = async (what: Waiting): Promise<void> => {
    const now = Date.now();
    again(purgePoll(job.purgedAt ?? now, now));
    await tellWaiting(context, job, what, now);
  };
  const repo = context.entity;
  try {
    if (!job.marked) {
      await context.ports.directory.markDeleted(
        job.repoId,
        job.byId,
        job.startedAt,
      );
      RepoSql.markDeletionPart(context.sql, "marked");
    }
    if (!job.drained) {
      if (!ReplicationOps.drained(context)) {
        again(DRAIN_POLL_MS);
        return;
      }
      RepoSql.markDeletionPart(context.sql, "drained");
    }
    if (!job.uncounted) {
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: job.repoId,
        id: `delete:${String(job.repoId)}:${String(job.startedAt)}`,
        repos: -1,
      });
      RepoSql.markDeletionPart(context.sql, "uncounted");
    }
    // The window: restorable until the purge begins (repo/purge, or an admin's POST /purge).
    if (job.purgedAt === null) return;
    if (!job.purgeDrained) {
      if (!ReplicationOps.drained(context)) {
        await waits(ON_CHANGES);
        return;
      }
      RepoSql.markDeletionPart(context.sql, "purge_drained");
    }
    if (!job.unlisted) {
      // The audit log goes with this object: first every copy of it reaches the owner's Tenant.
      if (!AuditSql.drained(context.sql)) {
        await waits(ON_AUDIT);
        return;
      }
      // Its storage stops counting here, with the purge and not the 15 minutes later its packs go.
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: job.repoId,
        gone: true,
      });
      if (!(await KeysTold.tellPurged(context, job.cause))) {
        await waits(ON_SECRETS);
        return;
      }
      await context.ports.tenant.unlist(repo.tenantId, job.repoId, job.cause);
      RepoSql.markDeletionPart(context.sql, "unlisted");
    }
    // Part 5: the name, the open imports, the objects outside the packs, then the packs.
    if (!job.released) {
      // Its wiki purges itself, told before the directory forgets which it is.
      await WikiTell.purge(context);
      await context.ports.directory.release(job.repoId);
      RepoSql.markDeletionPart(context.sql, "released");
    }
    // Open imports (≤ MAX_OPEN_IMPORTS): their uploads aborted, their objects deleted. Idempotent:
    // each ends with its row, so a retried step ends only what's left.
    await ImportsOps.purgeAll(context);
    // Its images, uncounted from their uploaders' storage, a page of payers a step.
    if (!(await ImagesActor.uncountStep(context))) {
      again(0);
      return;
    }
    // Images, release assets and CI's objects, a page a step (2 subrequests), each step its own
    // run so it never adds to the packs' page below.
    if (!(await ObjectPurgeOps.purgeStep(context))) {
      again(0);
      return;
    }
    // The packs (the packs aspect's): every object under the repository's prefix deleted once no
    // fetch can still be reading it, a page per step. Only after the purge began: a restorable
    // repository keeps its packs through its window.
    if (!PacksActor.purged(context)) {
      // The bases its pulls head from borrow its packs first (forks/head-gone, which may be held).
      if (ForksOps.telling(context)) {
        await waits(ON_BASES);
        return;
      }
      // Its Git LFS files before its packs, whose last step ends its part in the fork network.
      const files = await LfsActor.purgeStep(context);
      if (files !== "done") {
        again(files);
        return;
      }
      const step = await PacksActor.purgeStep(
        context,
        job.purgedAt,
        Date.now(),
      );
      if (step !== "done") {
        again(step);
        return;
      }
    }
    if (job.toldAt !== null) await tellDone(context, Date.now());
    // The wipe waits for that to arrive (deletionDone).
    if (!ReplicationOps.drained(context))
      again(purgePoll(job.purgedAt, Date.now()));
  } catch (error) {
    const failures = RepoSql.failDeletion(context.sql, describe(error));
    console.warn(
      failureLine(
        `repo/delete r${String(job.repoId)} (failure ${String(failures)})`,
        error,
      ),
    );
    again(sagaBackoff(failures), true);
    await tellWaiting(context, job, ON_FAILURE, Date.now());
    return;
  }
  // Part 6, the wipe, is the Domain's, after the drain: it deletes everything, the queue included,
  // so it can't run inside a message the drain still has to ack (repo-domain.ts, alarm).
}

/**
 * repo/purge, scheduled at the window's end: the purge begins, unless a restore ended the deletion
 * or an admin's purge began it. A purge message from an earlier deletion (restored, then deleted
 * again) finds the newer window not yet over and waits for it.
 */
function receiveRepoPurge(context: Repo.Context): Promise<void> {
  const job = RepoSql.selectDeletion(context.sql);
  if (job === undefined || job.purgedAt !== null) return Promise.resolve();
  // One that went with its parent goes for good when its parent says it has: that word may be a restore,
  // still on its way here as the window ends (forks/with-parent).
  if (ForksSql.selectParentTold(context.sql)?.fate === "with")
    return Promise.resolve();
  const now = Date.now();
  if (now < job.restorableUntil) {
    QueueSql.enqueue(
      context.sql,
      { type: "repo/purge" },
      { priority: Queue.PRIORITY_BACKGROUND, scheduled: job.restorableUntil },
    );
    return Promise.resolve();
  }
  AuditActs.byNobody(
    context,
    { now, from: { act: job.cause?.act ?? null, why: "window-ended" } },
    () => RepoOps.beginPurge(context, null, now),
  );
  return Promise.resolve();
}

/** repo/restore: the directory row back to ready, then the payer's reservation settled as the slot. */
async function receiveRepoRestore(context: Repo.Context): Promise<void> {
  const job = RepoSql.selectRestore(context.sql);
  if (job === undefined) return;
  const repo = context.entity;
  try {
    if (!job.relisted) {
      await context.ports.directory.restore(repo.repoId);
      RepoSql.markRestorePart(context.sql, "relisted");
    }
    if (!job.settled) {
      await context.ports.tenant.settle(repo.tenantId, {
        repoId: repo.repoId,
        reservationId: job.reservationId,
        stored: RepoSql.selectStored(context.sql),
        repos: 1,
      });
      RepoSql.markRestorePart(context.sql, "settled");
    }
    RepoSql.deleteRestore(context.sql);
  } catch (error) {
    const failures = RepoSql.failRestore(context.sql, describe(error));
    console.warn(
      failureLine(
        `repo/restore r${String(repo.repoId)} (failure ${String(failures)})`,
        error,
      ),
    );
    QueueSql.enqueue(
      context.sql,
      { type: "repo/restore" },
      {
        priority: Queue.PRIORITY_BACKGROUND,
        scheduled: Date.now() + sagaBackoff(failures),
        failing: true,
      },
    );
  }
}

/** Whether every part before the wipe is done: the Domain wipes the object after this drain. */
function deletionDone(context: Repo.Kept): boolean {
  const job = RepoSql.selectDeletion(context.sql);
  return (
    job !== undefined &&
    job.purgedAt !== null &&
    job.marked &&
    job.drained &&
    job.uncounted &&
    job.purgeDrained &&
    job.unlisted &&
    job.released &&
    PacksActor.purged(context) &&
    // Site administrators who heard that it was waiting hear that it's done first (tellDone).
    job.toldAt === null &&
    ReplicationOps.drained(context)
  );
}

/**
 * repo/transfer: end what its keys' users were given, settle the old payer, list the directory row at the owner this object holds now
 * (POST /transfer moved it already; this converges a raced or interrupted move), settle the new
 * payer's reservation. Within one payer only the relist runs.
 */
async function receiveRepoTransfer(
  context: Repo.Context,
  message: RepoTransferMessage,
): Promise<void> {
  const job = RepoSql.selectTransfer(context.sql, message.generation);
  if (job === undefined) return;
  const repoId = context.entity.repoId;
  const mark = (part: RepoSql.TransferPart): void => {
    RepoSql.markTransferPart(context.sql, message.generation, part);
  };
  try {
    await KeysTold.tellMoved(context, job.fromTenant, job.cause);
    if (!job.uncounted) {
      await context.ports.tenant.settle(job.fromTenant, {
        repoId,
        id: `transfer-out:${String(repoId)}:${String(message.generation)}`,
        repos: -1,
        // Back with that payer since, and it's told the total: it counts it still.
        ...(job.fromTenant === context.entity.tenantId ? {} : { gone: true }),
      });
      mark("uncounted");
    }
    if (!job.relisted) {
      const { ownerId, tenantId } = context.entity;
      const moved = await context.ports.directory.move(
        repoId,
        ownerId,
        tenantId,
      );
      // Nothing to retry: the owner this object holds has the name taken or is gone. Kept on the
      // row for whoever reads it; the object stays reachable by id.
      if (moved !== "moved")
        console.error(
          "repo/transfer: relisting",
          repoId,
          "at owner",
          ownerId,
          moved,
        );
      mark("relisted");
    }
    if (!job.settled) {
      await context.ports.tenant.settle(job.toTenant, {
        repoId,
        reservationId: job.reservationId,
        // Moved on since: a payer that isn't its own now counts none of it.
        stored:
          job.toTenant === context.entity.tenantId
            ? StoredSql.selectTold(context.sql)
            : undefined,
        repos: 1,
      });
      mark("settled");
    }
    context.storage.transactionSync(() => {
      RepoSql.deleteTransfer(context.sql, message.generation);
      // Its new owner's home hears what's saved here, now that the last owner's keys are gone.
      SavedNamesMark.changed(context.sql);
    });
  } catch (error) {
    const failures = RepoSql.failTransfer(
      context.sql,
      message.generation,
      describe(error),
    );
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + sagaBackoff(failures),
      failing: true,
    });
  }
}

/** A refused purge's retry: doubling from 2 s, as the sagas'. */
const purgeBackoff = (attempt: number): number =>
  SAGA_FIRST_MS * 2 ** Math.max(0, attempt);

/**
 * repo/beacon-purge: the beacon's tag purged in every tier. Refused (the account's purge rate) or
 * failed, it reschedules itself with backoff while a kept answer could still be live, then stops:
 * past BEACON_MAX_AGE_S since the change, the max-age has already done the purge's work.
 */
async function receiveBeaconPurge(
  context: Repo.Context,
  message: RepoBeaconPurgeMessage,
): Promise<void> {
  const repoId = message.repoId ?? context.entity.repoId;
  let ok: boolean;
  try {
    ok = await context.ports.beacon.purge(repoId);
  } catch (error) {
    console.warn(failureLine(`repo/beacon-purge r${String(repoId)}`, error));
    ok = false;
  }
  if (ok) return;
  const at = Date.now() + purgeBackoff(message.attempt);
  if (at >= message.since + BEACON_MAX_AGE_S * 1000) {
    console.error(
      `repo/beacon-purge r${String(repoId)}: refused until the beacon's max-age ran out`,
    );
    return;
  }
  QueueSql.enqueue(
    context.sql,
    { ...message, attempt: message.attempt + 1 },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

async function receiveRepoMessage(
  access: Queue.ReceiveAccess<Repo.Context>,
  message: RepoMessage,
): Promise<void> {
  switch (message.type) {
    case "repo/beacon-purge":
      return receiveBeaconPurge(access.context, message);
    case "repo/delete":
      return receiveRepoDelete(access.context);
    case "repo/purge":
      return receiveRepoPurge(access.context);
    case "repo/recovered":
      return PitrOps.foundRecovered(access.context, message.epoch);
    case "repo/restore":
      return receiveRepoRestore(access.context);
    case "repo/transfer":
      return receiveRepoTransfer(access.context, message);
    default:
      return Queue.unknownMessage(message);
  }
}

const repoPolicies: Queue.Policies<RepoMessage> = {
  "repo/beacon-purge": {
    kind: "must-not-be-lost",
    ifStuck: "access",
    why: "Lost, a repository made private stays \"public\" in the beacon's tiers until its max-age runs out. Queued so a refused purge (the account's purge rate) retries after the change commits, without holding the request.",
    cost: 1,
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 20, written: 10 },
  },
  "repo/delete": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "A tombstoned repository whose wipe is lost leaves rows and R2 objects nobody can reach. Scheduled: it waits on the stream's ack between parts. Its costliest step is a purge that began early, with every part still to do: marked, uncounted, its usage, its keys, unlist, its wiki found, its wiki told and release (1 each), its open imports' uploads aborted (1 each), then a page of its objects listed and deleted, or its images uncounted from two payers (2), or its Git LFS files listed, released and deleted (3). The packs' page (3) is a later run's. One that waited a day reads who the site administrators are (1).",
    cost: 12 + MAX_OPEN_IMPORTS,
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    // Its items are a page of its Git LFS files, let go or deleted.
    rows: {
      read: 40,
      written: 20,
      each: { read: 4, written: 3, most: LfsActor.PAGE },
    },
  },
  "repo/purge": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "The window's end: lost, a deleted repository is never purged, its name held and its storage kept forever.",
    cost: 0,
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 60, written: 30 },
  },
  "repo/recovered": {
    kind: "must-not-be-lost",
    ifStuck: "untold",
    why: "A repository recovered to a moment before, whose recovery never said so: until its streams start over, its owner's Tenant and everyone's inbox take what it says next for what they had already. The next delivery finds it again.",
    cost: 1,
    // As POST /pitr/ended, but for what was carried over the recovery: nobody did.
    rows: { read: 3200, written: 500 },
  },
  "repo/restore": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A restored repository whose directory row stays deleted can't be found by name, and its payer's reservation never becomes its slot.",
    cost: 2,
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 20, written: 10 },
  },
  "repo/transfer": {
    kind: "must-not-be-lost",
    ifStuck: "money",
    why: "Usage counted at both payers until it settles: losing it over-counts the old payer forever. Ordered after the move's transaction.",
    // Its keys' home told, the old payer settled, the directory's row moved and the new payer settled.
    cost: 4,
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 20, written: 10 },
  },
};

export type {
  RepoBeaconPurgeMessage as BeaconPurgeMessage,
  RepoMessage as Message,
  RepoDeleteMessage as DeleteMessage,
  RepoPurgeMessage as PurgeMessage,
  RepoRestoreMessage as RestoreMessage,
  RepoTransferMessage as TransferMessage,
};
export {
  receiveRepoMessage as receive,
  deletionDone,
  repoPolicies as policies,
  sagaBackoff,
};

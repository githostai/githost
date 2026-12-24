// The lfs aspect's queued work (backend-actor), and its part of a purge (purgeStep):
// - lfs/expire: files whose uploads were signed for and never verified. R2 is asked once more, since a
//   client can send a file and lose its connection before saying so: one that's there is here, and any
//   other's row and bytes go. One list a step, for the files one batch asked for together.
// - lfs/sweep: the keys no row names any longer, a page a step. In a fork network, the ledger says
//   which of them no other repository's row names (network-sql.ts), and only those are deleted.
// - lfs/copy: a template's files, for a repository started from it (lfs-copy.ts).
// - lfs/fetch, lfs/follow and lfs/merged: a fork network's files (lfs-borrow.ts).
import { failureLine } from "@githost/lib/failure-line";
import type { R2Object } from "@cloudflare/workers-types";
import { countItems } from "@githost/lib/row-meter-part";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import * as ForksSql from "../forks/forks-sql.ts";
import { MAX_LEDGER_KEYS } from "../network/network.ts";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import * as LfsBorrow from "./lfs-borrow.ts";
import * as LfsCopy from "./lfs-copy.ts";
import { ensureExpire, ensureSweep } from "./lfs-due.ts";
import * as LfsSql from "./lfs-sql.ts";
import type * as Lfs from "./lfs.ts";
import {
  batchPrefix,
  EXPECTED_MS,
  MAX_BATCH,
  MAX_LENT,
  ownPrefix,
} from "./lfs.ts";

interface LfsExpireMessage {
  readonly type: "lfs/expire";
}
interface LfsSweepMessage {
  readonly type: "lfs/sweep";
}
type LfsMessage =
  | LfsExpireMessage
  | LfsSweepMessage
  | LfsBorrow.Message
  | LfsCopy.Message;

/** How long after a failed step it's tried again. */
const RETRY_MS = 3600_000;

/** Keys one step deletes: R2's most, and the ledger's. */
const PAGE = MAX_LEDGER_KEYS;

/** How long an address to read a file from may still be in use after the file is let go. */
const READ_GRACE_MS = 15 * 60_000;

const hexOf = (bytes: ArrayBuffer): string =>
  [...new Uint8Array(bytes)]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");

/** Whether what R2 holds is the file: its size, and its SHA-256 wherever R2 kept the one it was sent with. */
function isFile(object: R2Object, file: Lfs.Asked): boolean {
  const { sha256 } = object.checksums;
  return (
    object.size === file.bytes &&
    (sha256 === undefined || hexOf(sha256) === file.oid)
  );
}

/**
 * Let go of `files`, in the caller's transaction: their rows deleted, their bytes uncounted where they
 * count here, and their keys left for the sweep, until no address signed for one works any longer.
 */
function letGo(
  context: Repo.Context,
  files: readonly Lfs.Val[],
  now: number,
): void {
  let freed = 0;
  for (const file of files) {
    LfsSql.remove(context.sql, file.oid);
    LfsSql.insertGone(
      context.sql,
      file.key,
      // An address signed just before a file was found here still writes to it, so both wait.
      Math.max(now + READ_GRACE_MS, file.at + EXPECTED_MS),
    );
    if (file.standing === "own") freed += file.bytes;
  }
  StoredSql.addStoredBytes(context.sql, -freed);
  ensureSweep(context, now);
}

/** One batch's overdue files looked for in R2 (one list), then each here or let go. */
async function expire(context: Repo.Context): Promise<void> {
  const { sql } = context;
  const before = Date.now() - EXPECTED_MS;
  const overdue = LfsSql.selectOverdue(sql, before, MAX_BATCH);
  countItems(overdue.length);
  const first = overdue[0];
  if (first === undefined) {
    ensureExpire(context, Date.now());
    return;
  }
  const prefix = batchPrefix(first.key);
  const listed = await context.env.packs.list({ prefix, limit: 1000 });
  const found = new Map(listed.objects.map((o) => [o.key, o]));
  const now = Date.now();
  context.storage.transactionSync(() => {
    const gone: Lfs.Val[] = [];
    for (const file of overdue.filter((f) => f.key.startsWith(prefix))) {
      // Signed for again, or verified, while R2 was asked.
      const held = LfsSql.select(sql, file.oid);
      if (held?.state !== "expected" || held.at !== file.at) continue;
      const object = found.get(held.key);
      if (object !== undefined && isFile(object, held))
        LfsSql.markHere(sql, held, now);
      else gone.push(held);
    }
    if (gone.length > 0) {
      letGo(context, gone, now);
      LfsBorrow.askAgain(
        sql,
        gone.map((f) => f.oid),
      );
    }
    ensureExpire(context, now);
  });
}

/**
 * A page of the keys let go: deleted, but for those another repository in the network still names. 2
 * calls. Answers when the next is due; undefined when none is left.
 */
async function sweep(context: Repo.Context): Promise<number | undefined> {
  const { sql, entity, ports } = context;
  const now = Date.now();
  const page = LfsSql.selectGone(sql, PAGE);
  const due = page.filter((g) => g.after <= now);
  countItems(due.length);
  if (due.length > 0) {
    const keys = due.map((g) => g.key);
    const networkId = ForksSql.selectNetwork(sql);
    const deletable =
      networkId === undefined
        ? keys
        : await ports.forks.release(networkId, entity.repoId, keys);
    if (deletable.length > 0) await context.env.packs.delete([...deletable]);
    context.storage.transactionSync(() => {
      LfsSql.forgetGone(sql, due);
    });
  }
  return LfsSql.selectGone(sql, 1)[0]?.after;
}

/**
 * A page of the repository's own folder in R2: once its rows are gone, what's left there is what a fork
 * still names, and anything whose row was lost (a repository taken back to an earlier moment forgets
 * the files that came after it). The ledger tells one from the other. 3 calls.
 */
async function emptyFolder(context: Repo.Context): Promise<void> {
  const { sql, entity, ports } = context;
  const after = LfsSql.selectPurged(sql);
  const page = await context.env.packs.list({
    prefix: ownPrefix(entity.repoId),
    limit: PAGE,
    ...(after === "" ? {} : { startAfter: after }),
  });
  const keys = page.objects.map((o) => o.key);
  if (keys.length > 0) {
    const networkId = ForksSql.selectNetwork(sql);
    const deletable =
      networkId === undefined
        ? keys
        : await ports.forks.release(networkId, entity.repoId, keys);
    if (deletable.length > 0) await context.env.packs.delete([...deletable]);
  }
  LfsSql.setPurged(sql, keys.at(-1) ?? after, !page.truncated);
}

/**
 * One step of a purge, for repo/delete: a page of files let go, of keys deleted, or last, of what's left
 * in R2. "done", with no call, once that's over; else how long before the next step. At most 3 calls. A
 * failure throws, and the purge tries again.
 */
async function purgeStep(context: Repo.Context): Promise<number | "done"> {
  if (LfsSql.isPurged(context.sql)) return "done";
  const now = Date.now();
  const files = LfsSql.selectPage(context.sql, PAGE);
  if (files.length > 0) {
    countItems(files.length);
    context.storage.transactionSync(() => {
      letGo(context, files, now);
    });
    return 0;
  }
  const next = await sweep(context);
  if (next !== undefined) return Math.max(0, next - Date.now());
  await emptyFolder(context);
  return 0;
}

/** Never throws: a failed step queues the same message again, for an hour on. */
async function receiveLfsMessage(
  receive: Queue.ReceiveAccess<Repo.Context>,
  message: LfsMessage,
): Promise<void> {
  const { context } = receive;
  try {
    switch (message.type) {
      case "lfs/expire":
        await expire(context);
        break;
      case "lfs/sweep":
        await sweep(context);
        ensureSweep(context, Date.now());
        break;
      case "lfs/fetch":
        await LfsBorrow.fetchStep(context, message);
        break;
      case "lfs/follow":
        await LfsBorrow.followStep(context, message);
        break;
      case "lfs/merged":
        LfsBorrow.mergedStep(context, message);
        break;
      case "lfs/copy":
        await LfsCopy.copyStep(context, message);
        break;
      default:
        Queue.unknownMessage(message);
    }
  } catch (error) {
    console.error(failureLine(message.type + " failed; queued again", error));
    QueueSql.enqueue(context.sql, message, {
      priority: Queue.PRIORITY_BACKGROUND,
      scheduled: Date.now() + RETRY_MS,
      failing: true,
    });
  }
}

const lfsPolicies: Queue.Policies<LfsMessage> = {
  "lfs/expire": {
    kind: "must-not-be-lost",
    ifStuck: "tidying",
    why: "Files kept in Git LFS that were signed for and never verified: each is looked for in R2 once more, a day after its last signing, and becomes here, or its row and its bytes in the owner's storage go. Lost, a push that broke off would hold its storage for good.",
    cost: 1,
    rows: {
      read: 20,
      written: 10,
      each: { read: 6, written: 6, most: MAX_BATCH },
    },
  },
  "lfs/sweep": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "Deletes from R2 the Git LFS files no row names any longer, after the transaction that let them go (R2 isn't in it), once no address signed for them works. Lost, their bytes would stay in the bucket for good. In a fork network the ledger is asked first which of them nobody else holds.",
    cost: 2,
    rows: { read: 20, written: 6, each: { read: 3, written: 2, most: PAGE } },
  },
  "lfs/fetch": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "The Git LFS files a fork's pull request names, or a private fork's parent's: lost, the commits are here and the files they stand for aren't, though the other repository has them. A page's names asked of it, and the ledger's borrow of what it has.",
    cost: 2,
    rows: {
      read: 30,
      written: 10,
      each: { read: 12, written: 9, most: MAX_LENT },
    },
  },
  "lfs/follow": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "A fork's copy of its parent's Git LFS files: lost, the fork has the commits and not the files they stand for. A page of what came to the parent since, and the ledger's borrow of what the fork doesn't have.",
    cost: 2,
    rows: {
      read: 30,
      written: 10,
      each: { read: 9, written: 7, most: MAX_LENT },
    },
  },
  "lfs/copy": {
    kind: "must-not-be-lost",
    ifStuck: "unfinished",
    why: "The Git LFS files of a repository started from a template: lost, it has the template's commits' files and only pointers to these. The template's answer of which it has (1), the payer's reserve (1), and each file read and written in R2 (2).",
    cost: 2 + 2 * LfsCopy.COPIED,
    rows: {
      read: 40,
      written: 14,
      each: { read: 12, written: 8, most: LfsCopy.COPIED },
    },
  },
  "lfs/merged": {
    kind: "must-not-be-lost",
    ifStuck: "stored",
    why: "What a merged pull request brought in Git LFS counts in this repository's storage from then: lost, it never would. Local SQL only.",
    cost: 0,
    rows: {
      read: 30,
      written: 10,
      each: { read: 12, written: 9, most: MAX_LENT },
    },
  },
};

export type { LfsMessage as Message };
export {
  PAGE,
  isFile,
  letGo,
  lfsPolicies as policies,
  purgeStep,
  receiveLfsMessage as receive,
};

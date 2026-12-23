// Files in Git LFS shared within a fork network, as its packs are: a repository takes another's file by
// borrowing its key from the network's ledger, and keeps it whatever becomes of the other.
//
// - A fork takes every file its parent has, as it lists every pack (follow): when it's made, and when a
//   public one is brought up to date.
// - A base takes only the files that the commits of a fork's pull request name (note, then lfs/fetch),
//   and so does a fork that isn't public when it's brought up to date: its readers may not read the
//   other repository, so it's never asked for more than those commits, which were lent already, name.
// - The lender's own row says which bytes a file is and where: nothing the borrower says is believed.
//   One that isn't there, or has another size than the pointer says, stays missing here.
//
// What counts in whose storage: a file a fork took from what it was forked from counts there, and one a
// pull request brought counts here from its merge, as the commits it brings do. Before that, whoever
// opened it pays, and nobody can fill this repository's storage by opening one.
import type { SqlStorage } from "@cloudflare/workers-types";
import { HttpError } from "@githost/lib/http-error";
import { countItems } from "@githost/lib/row-meter-part";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { REACH } from "../forks/forks.ts";
import * as ForksSql from "../forks/forks-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as StoredSql from "../stored/stored-sql.ts";
import { ensureSweep } from "./lfs-due.ts";
import * as LfsSql from "./lfs-sql.ts";
import type * as Lfs from "./lfs.ts";
import { MAX_LENT } from "./lfs.ts";

/** The files missing here that repository `from`'s commits name, asked of it a page a step. */
interface LfsFetchMessage {
  readonly type: "lfs/fetch";
  readonly from: number;
  readonly after: string;
}
/** Every file that came to repository `from` since this fork last took them, a page a step. */
interface LfsFollowMessage {
  readonly type: "lfs/follow";
  readonly from: number;
  /** Where the last page ended; null: from where the last time did. */
  readonly after: Lfs.Since | null;
}
/** Pull request `pull` is merged: what it names is this repository's own. */
interface LfsMergedMessage {
  readonly type: "lfs/merged";
  readonly pull: number;
}
type LfsBorrowMessage = LfsFetchMessage | LfsFollowMessage | LfsMergedMessage;

const BACKGROUND = { priority: Queue.PRIORITY_BACKGROUND } as const;

/** Repositories asked again for one file whose upload here never came. */
const MAX_ASKED = 3;

/**
 * How far before the last file taken the next time starts: a file that came in the same moment, after
 * the page was read, is looked at then.
 */
const OVERLAP_MS = 1000;

/** Ask `from` for what its commits name and isn't here, in the caller's transaction. */
function askFor(sql: SqlStorage, from: number): void {
  if (LfsSql.selectSought(sql, from, "", 1).length > 0)
    QueueSql.enqueue<LfsFetchMessage>(
      sql,
      { type: "lfs/fetch", from, after: "" },
      BACKGROUND,
    );
}

/**
 * Commits of this repository's own name these files, in the caller's transaction: what isn't here is
 * missing, and what came for a pull request counts from now. Answers those that are here.
 */
function noteOwn(sql: SqlStorage, named: LfsSql.Named): LfsSql.Named {
  const here = LfsSql.noteMissing(sql, named);
  StoredSql.addStoredBytes(sql, LfsSql.own(sql, named));
  return here;
}

/**
 * Commits that came from repository `from` are stored here, and `told` is what their pointers name: what
 * isn't here is asked of it, and so is what it lacked before. In the caller's transaction.
 */
function note(
  sql: SqlStorage,
  told: { readonly named: LfsSql.Named } | undefined,
  from: LfsSql.From,
): void {
  if (told !== undefined) {
    // Each is one of the caller's items: its `each`, ≤ MAX_NAMED.
    countItems(told.named.length);
    LfsSql.noteNamed(sql, told.named, from);
    if (from.pull === null) noteOwn(sql, told.named);
  }
  askFor(sql, from.repoId);
}

/** This fork takes the files of `from`, whose packs it lists, in the caller's transaction. */
function follow(sql: SqlStorage, from: number): void {
  QueueSql.enqueue<LfsFollowMessage>(
    sql,
    { type: "lfs/follow", from, after: null },
    BACKGROUND,
  );
}

/** Pull request `number` was merged, in that transaction. */
function merged(sql: SqlStorage, number: number): void {
  if (LfsSql.selectByPull(sql, number, 1).length > 0)
    QueueSql.enqueue<LfsMergedMessage>(
      sql,
      { type: "lfs/merged", pull: number },
      BACKGROUND,
    );
}

/**
 * POST /lfs/lent, in the lender: files of its own that another repository in its network asks for. As
 * with its packs (ForksOps.lend), never to one more widely read than it is.
 */
function lend(context: Repo.Context, loan: Lfs.Loan): readonly Lfs.Lent[] {
  const { sql, entity } = context;
  if (
    loan.borrower.repoId === entity.repoId ||
    ForksSql.selectNetwork(sql) !== loan.networkId ||
    REACH[loan.borrower.visibility] > REACH[entity.visibility]
  )
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "this repository's files can't be lent to that one",
    });
  // Deleted, it still answers for what its pull requests brought elsewhere, and makes no more forks.
  if ("since" in loan.ask && entity.state !== "live")
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "this repository was deleted",
    });
  const { ask } = loan;
  const files =
    "since" in ask
      ? LfsSql.selectSince(sql, ask.since, MAX_LENT)
      : LfsSql.selectLent(sql, ask.named);
  countItems("since" in ask ? files.length : ask.named.length);
  return files;
}

/** Whether `repoId` is what this repository was forked from, or its network started from. */
const isAbove = (context: Repo.Context, repoId: number): boolean =>
  repoId === context.entity.parentId ||
  repoId === ForksSql.selectNetwork(context.sql);

/**
 * Take `files`, those this repository has no row for: their keys borrowed first (≤ 1 call), so none is
 * deleted under a row, then `insert` in one transaction with `then`. A key borrowed for a file that came
 * another way meanwhile is given back by the sweep. One an administrator removed stays removed, whichever
 * fork still has it, until somebody who may push here sends it (lfs_removed).
 */
async function take(
  context: Repo.Context,
  networkId: number,
  files: readonly Lfs.Lent[],
  insert: (file: Lfs.Lent, now: number) => void,
  then: () => void,
): Promise<void> {
  const { sql, entity } = context;
  const wants = (oid: string): boolean =>
    LfsSql.select(sql, oid) === undefined &&
    LfsSql.selectRemoved(sql, oid) === undefined;
  const wanted = files.filter((f) => wants(f.oid));
  if (wanted.length > 0)
    await context.ports.forks.borrow(
      networkId,
      entity.repoId,
      wanted.map((f) => f.key),
    );
  context.storage.transactionSync(() => {
    const now = Date.now();
    for (const file of wanted)
      if (wants(file.oid)) insert(file, now);
      else if (LfsSql.select(sql, file.oid)?.key !== file.key) {
        LfsSql.insertGone(sql, file.key, now);
        ensureSweep(context, now);
      }
    then();
  });
}

/** lfs/fetch: a page of what's missing, asked of the lender (1) and borrowed (1). */
async function fetchStep(
  context: Repo.Context,
  message: LfsFetchMessage,
): Promise<void> {
  const { sql, entity } = context;
  const { from, after } = message;
  const networkId = ForksSql.selectNetwork(sql);
  const sought = LfsSql.selectSought(sql, from, after, MAX_LENT);
  const last = sought.at(-1);
  if (networkId === undefined || last === undefined) return;
  countItems(sought.length);
  const lent = await context.ports.forks.files(from, {
    networkId,
    borrower: { repoId: entity.repoId, visibility: entity.visibility },
    ask: { named: sought.map((s) => s.oid) },
  });
  // Gone, or not to be read as widely as this one: what it had stays missing.
  if (lent === "gone") return;
  await take(
    context,
    networkId,
    lent.filter((f) =>
      sought.some((s) => s.oid === f.oid && s.bytes === f.bytes),
    ),
    (file, now) => {
      // Missing from this repository's own commits too, a merge while the lender was asked included.
      const standing = isAbove(context, from)
        ? "above"
        : LfsSql.isMissing(sql, file.oid)
          ? "own"
          : "pull";
      LfsSql.insertBorrowed(sql, file, standing, now);
      if (standing === "own") StoredSql.addStoredBytes(sql, file.bytes);
    },
    () => {
      for (const { oid } of sought)
        if (LfsSql.select(sql, oid)?.state === "here")
          LfsSql.setAsked(sql, from, oid);
      if (sought.length === MAX_LENT)
        QueueSql.enqueue<LfsFetchMessage>(
          sql,
          { type: "lfs/fetch", from, after: last.oid },
          BACKGROUND,
        );
    },
  );
}

/** lfs/follow: a page of the parent's files (1), borrowed (1). */
async function followStep(
  context: Repo.Context,
  message: LfsFollowMessage,
): Promise<void> {
  const { sql, entity } = context;
  const { from } = message;
  const networkId = ForksSql.selectNetwork(sql);
  if (networkId === undefined) return;
  const lent = await context.ports.forks.files(from, {
    networkId,
    borrower: { repoId: entity.repoId, visibility: entity.visibility },
    ask: {
      since: message.after ?? { at: LfsSql.selectFollowed(sql, from), oid: "" },
    },
  });
  if (lent === "gone") return;
  countItems(lent.length);
  const last = lent.at(-1);
  if (last === undefined) return;
  await take(
    context,
    networkId,
    lent,
    (file, now) => {
      LfsSql.insertBorrowed(sql, file, "above", now);
    },
    () => {
      if (lent.length === MAX_LENT)
        QueueSql.enqueue<LfsFollowMessage>(
          sql,
          { type: "lfs/follow", from, after: { at: last.at, oid: last.oid } },
          BACKGROUND,
        );
      else LfsSql.setFollowed(sql, from, Math.max(0, last.at - OVERLAP_MS));
    },
  );
}

/** lfs/merged: a page of what the pull request names, this repository's own from now. No call. */
function mergedStep(context: Repo.Context, message: LfsMergedMessage): void {
  const { sql } = context;
  context.storage.transactionSync(() => {
    const named = LfsSql.selectByPull(sql, message.pull, MAX_LENT);
    for (const { oid, bytes, from } of named) {
      LfsSql.removeNamed(sql, oid, message.pull);
      note(sql, { named: [[oid, bytes]] }, { repoId: from, pull: null });
    }
    merged(sql, message.pull);
  });
}

/** Files let go of here that another repository's commits name: it's asked for them again. */
function askAgain(sql: SqlStorage, oids: readonly string[]): void {
  for (const oid of oids)
    for (const from of LfsSql.selectAskable(sql, oid, MAX_ASKED))
      askFor(sql, from);
}

export type { LfsBorrowMessage as Message };
export {
  askAgain,
  fetchStep,
  follow,
  followStep,
  lend,
  mergedStep,
  merged,
  note,
  noteOwn,
};

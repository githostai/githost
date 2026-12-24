// Comments on a whole file (githost#811): which files a pull request changes, asked as one is
// written, and again after its head or base moves. A comment on a file is outdated once its path is no
// longer among the pull request's changes. A push that only changes the file leaves it, and it doesn't
// follow a file that was moved: "this belongs in another folder" is answered by the move.
//
// pulls/files does it for one pull request, queued in the transaction that moved it when it has a
// current file comment. It asks about them all, whatever the push changed, so the newest step is
// right whichever of them ran; and it writes only while the head and base it read still stand.
import { failureLine } from "@githost/lib/failure-line";
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";

/** The changed paths one read answers: the engine's own cap (owners::MAX_PATHS). */
const FILES_PATHS = 1000;
/** Failed reads before a step gives up. Its comments stay current until the next push asks again. */
const FILES_TRIES = 5;
const FILES_RETRY_MS = 30_000;

/** pulls/files: which of pull `number`'s file comments are on a file it no longer changes. */
interface PullsFilesMessage {
  readonly type: "pulls/files";
  readonly number: number;
  /** How many reads have failed so far. */
  readonly tries: number;
}

interface ChangedFiles {
  readonly paths: ReadonlySet<string>;
  /** Every path the pull request changes is in `paths`: false past FILES_PATHS. */
  readonly whole: boolean;
}

/**
 * The paths `head` changes since its merge base with `base`, for pull `number`; a renamed file's old
 * path and its new one. At most 2 subrequests: a fork head's loan, and the engine.
 */
async function changedFiles(
  context: Repo.Context,
  number: number,
  base: Repo.Oid,
  head: Repo.Oid,
): Promise<ChangedFiles> {
  const answer = await context.ports.engine.code<
    CodeActions["mergeability"]["answer"]
  >(
    await codeGrant(context, null, "code", number, [base, head]),
    "mergeability",
    {
      ours: base,
      theirs: head,
      methods: [],
      paths: FILES_PATHS,
    },
  );
  if (!answer.ok) throw new Error("engine: " + answer.message);
  const read = answer.value.paths;
  return {
    paths: new Set(read?.paths),
    whole: read !== undefined && !read.truncated,
  };
}

/** Pull `number`'s head or base moved, in this transaction: its file comments are looked at soon. */
function wantFiles(sql: Repo.Context["sql"], number: number): void {
  if (PullsSql.hasFileComments(sql, number)) enqueue(sql, number, 0);
}

function enqueue(
  sql: Repo.Context["sql"],
  number: number,
  tries: number,
): void {
  QueueSql.enqueue(
    sql,
    { type: "pulls/files", number, tries } satisfies PullsFilesMessage,
    {
      priority: Queue.PRIORITY_BACKGROUND,
      ...(tries === 0
        ? {}
        : { scheduled: Date.now() + FILES_RETRY_MS, failing: true }),
    },
  );
}

/** pulls/files. It never lets a throw out: a failed read schedules its own retry. */
async function filesStep(
  context: Repo.Context,
  message: PullsFilesMessage,
): Promise<void> {
  const { sql } = context;
  const { number, tries } = message;
  const pull = PullsSql.selectRow(sql, number);
  // A merged pull request is a record: what its comments were on doesn't change.
  if (pull === undefined || pull.mergedAt !== null) return;
  let files: ChangedFiles;
  try {
    files = await changedFiles(context, number, pull.baseOid, pull.headOid);
  } catch (error) {
    if (tries + 1 < FILES_TRIES) enqueue(sql, number, tries + 1);
    else
      console.error(
        failureLine(
          "pulls/files: pull " + String(number) + "'s files couldn't be read",
          error,
        ),
      );
    return;
  }
  // A file that isn't on a list cut short may still be in the pull request.
  if (!files.whole) return;
  context.storage.transactionSync(() => {
    const now = PullsSql.selectRow(sql, number);
    // It moved while this was asked, and whatever moved it queued a step of its own.
    if (now?.headOid !== pull.headOid || now.baseOid !== pull.baseOid) return;
    PullsSql.outdateFileComments(sql, number, [...files.paths]);
  });
}

export type { PullsFilesMessage as Message };
export {
  FILES_TRIES as TRIES,
  changedFiles as changed,
  filesStep as step,
  wantFiles as want,
};

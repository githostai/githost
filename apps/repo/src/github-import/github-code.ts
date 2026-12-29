// The code of a project a copy brings from GitHub (githost#1180): the pack job that fetches it, as the copy's row keeps
// it, and what the job's end does to the copy. github-code-ops.ts begins the job and lands what it stored. This half is
// apart so that the pack jobs (packs/jobs-ops.ts) can call it.
import type { FetchProgress } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import type { SqlStorage } from "@cloudflare/workers-types";
import type * as GithubImport from "./github-import.ts";
import * as GithubImportSql from "./github-import-sql.ts";

/** The fetch under way. */
interface GithubCodeFetch {
  readonly jobId: string;
  /** Where its pack goes. */
  readonly key: string;
  /** The room held for it with whoever pays, "" for none, and how many bytes that is. */
  readonly reservation: string;
  readonly held: number;
  /** What it was told to stop at. */
  readonly maxBytes: number;
  /** Where it's for closed pull requests' commits (github-commits-ops.ts): the last one's number. */
  readonly through?: number | undefined;
  /** With `through`: whoever pays had less spare room than was asked for, so `held` is all there was. */
  readonly isShort?: boolean | undefined;
}

/** github-import/step: the next piece of the copy that's running. */
interface GithubImportStepMessage {
  readonly type: "github-import/step";
  readonly run: string;
}

function queueStep(sql: SqlStorage, run: string, at: number): void {
  QueueSql.enqueue<GithubImportStepMessage>(
    sql,
    { type: "github-import/step", run },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** github-import/files: the next few files kept in Git LFS, of the copy that's running (github-files-ops.ts). */
interface GithubImportFilesMessage {
  readonly type: "github-import/files";
  readonly run: string;
}

function queueFiles(sql: SqlStorage, run: string, at: number): void {
  QueueSql.enqueue<GithubImportFilesMessage>(
    sql,
    { type: "github-import/files", run },
    { priority: Queue.PRIORITY_BACKGROUND, scheduled: at },
  );
}

/** Our own JSON, read back as written. */
const fetchOf = (
  row: Pick<GithubImportSql.Row, "fetch">,
): GithubCodeFetch | undefined =>
  row.fetch === null ? undefined : (JSON.parse(row.fetch) as GithubCodeFetch);

const codeOf = (
  row: Pick<GithubImportSql.Row, "code">,
): GithubImport.Code | undefined =>
  row.code === null ? undefined : (JSON.parse(row.code) as GithubImport.Code);

/** Where a fetch is, as the page says it. */
function progressOf(
  progress: FetchProgress,
): Pick<GithubImport.Code, "step" | "objects" | "bytes" | "heardAt"> {
  return {
    step: progress.step,
    objects:
      progress.of === 0
        ? undefined
        : {
            // Every object has arrived by then, and each is counted again as it's put together.
            arrived:
              progress.step === "checking"
                ? progress.resolved
                : progress.arrived,
            of: progress.of,
          },
    bytes: progress.bytes,
    heardAt: progress.heard_at,
  };
}

/**
 * The job ended, however it did: the copy's next step takes what it said. False: the copy that began it has ended, or
 * began another, so nobody will. In the caller's transaction.
 */
function ended(sql: SqlStorage, jobId: string, now: number): boolean {
  const row = GithubImportSql.select(sql);
  if (
    row === undefined ||
    row.state !== "running" ||
    fetchOf(row)?.jobId !== jobId
  )
    return false;
  queueStep(sql, row.run, now);
  return true;
}

export type {
  GithubCodeFetch as Fetch,
  GithubImportFilesMessage as FilesMessage,
  GithubImportStepMessage as StepMessage,
};
export { codeOf, ended, fetchOf, progressOf, queueFiles, queueStep };

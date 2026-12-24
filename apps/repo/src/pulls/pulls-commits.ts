// The commits a merged pull request brought in (pull_commits), so GET /commits/:oid/pulls names it for
// any of them, as GitHub does, and not only for its head and the commit the merge made (#624).
//
// A merge wants the step (wantCommits, in its transaction), and so did the migration that made the
// table, for the pulls merged before it. A step reads one page of the newest merged pull not yet kept:
// what its head has that its base branch didn't just before the merge (`head ^old`, as the ref log
// says), so commits that came from merging the base branch into it aren't its own. The page's rows and
// the next page, or the pull's mark, are written in one transaction, so a step that runs twice writes
// nothing new. PULL_COMMITS_MAX in all. A rebase's new commits are kept as it merges (MergePath),
// since the merge knows them.
//
// No pull holds up the rest: one whose commits the engine says it can't read (400, 404: let go of, or
// collected) is marked and passed over, and so is one that fails any other way COMMITS_TRIES times.
import { wordsShown } from "@githost/lib/failure-line";
import type { CodeEngineCommit } from "@githost/engine/contract";
import { countItems } from "@githost/lib/row-meter-part";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import * as IssuesClosing from "../issues/issues-closing.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import { ZERO_OID } from "../refs/refs.ts";
import type * as Repo from "../repo/repo.ts";
import * as PullsSql from "./pulls-sql.ts";

/** Reads of one page that fail before its pull is passed over: the waits are 1, 4, 16 and 64 minutes. */
const COMMITS_TRIES = 5;
const COMMITS_RETRY_MS = 60_000;

/** Where a pull's walk stands: what it starts from next, how many commits it has read, and this page's failures. */
interface CommitsWalk {
  readonly number: number;
  readonly start: readonly Repo.Oid[];
  readonly read: number;
  readonly tries: number;
}

/** pulls/commits: the next page of `walk`, or with none, the next pull not yet kept. */
interface PullsCommitsMessage {
  readonly type: "pulls/commits";
  readonly walk: CommitsWalk | null;
}

/** A pull merged: its commits are read soon. In the merge's transaction. */
function wantCommits(sql: Repo.Context["sql"]): void {
  QueueSql.ensure<PullsCommitsMessage>(
    sql,
    { type: "pulls/commits", walk: null },
    { priority: Queue.PRIORITY_BACKGROUND },
  );
}

/** The pull's commits are kept, or can't be: on to the next one. */
function done(sql: Repo.Context["sql"], number: number): void {
  PullsSql.markCommitsKept(sql, number);
  if (PullsSql.selectUnkept(sql) !== undefined) wantCommits(sql);
}

/** A page of the engine's log, or why there's none; `gone`: asking again won't help. */
async function readPage(
  context: Repo.Context,
  number: number,
  params: {
    readonly start: readonly Repo.Oid[];
    readonly hide: readonly Repo.Oid[];
    readonly limit: number;
  },
): Promise<
  | { readonly ok: true; readonly value: readonly CodeEngineCommit[] }
  | { readonly ok: false; readonly gone: boolean; readonly message: string }
> {
  try {
    const answer = await context.ports.engine.code<CodeEngineCommit[]>(
      await codeGrant(context, null, "code", number),
      "log",
      params,
    );
    return answer.ok
      ? answer
      : {
          ok: false,
          gone: answer.status === 400 || answer.status === 404,
          message: answer.message,
        };
  } catch (error) {
    return {
      ok: false,
      gone: false,
      message: error instanceof Error ? error.message : String(error),
    };
  }
}

/**
 * What pull `number`'s base branch had just before the merge: the tip the merge's commit replaced
 * there. A merge someone pushed inside a larger push has no move of its own in the log, so that's the
 * tip the push replaced; past the branch's latest moves, the base the pull recorded.
 */
function baseBefore(
  sql: Repo.Context["sql"],
  pull: PullsSql.PullRow,
  mergedAt: number,
): Repo.Oid {
  const ref = pull.baseRef.startsWith("refs/")
    ? pull.baseRef
    : "refs/heads/" + pull.baseRef;
  const old = RefsSql.selectTipBefore(sql, ref, pull.mergedOid, mergedAt);
  return old === undefined || old === ZERO_OID ? pull.baseOid : old;
}

/** pulls/commits: one page of one pull. Subrequests: a fork head's loan 1, the engine 1. */
async function commitsStep(
  context: Repo.Context,
  message: PullsCommitsMessage,
): Promise<void> {
  const { sql } = context;
  const number = message.walk?.number ?? PullsSql.selectUnkept(sql);
  if (number === undefined) return;
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined || pull.mergedAt === null) return;
  if (PullsSql.isLetGo(sql, number)) {
    context.storage.transactionSync(() => done(sql, number));
    return;
  }
  const walk: CommitsWalk = message.walk ?? {
    number,
    start: [pull.headOid],
    read: 0,
    tries: 0,
  };
  const { start: all, read } = walk;
  const start = all.slice(0, IssuesClosing.CLOSING_STARTS);
  const answer = await readPage(context, number, {
    start,
    hide: [baseBefore(sql, pull, pull.mergedAt)],
    limit: Math.min(
      IssuesClosing.CLOSING_PAGE,
      IssuesClosing.PULL_COMMITS_MAX - read,
    ),
  });
  if (!answer.ok) {
    const { gone, message: why } = answer;
    if (!gone && walk.tries + 1 < COMMITS_TRIES) {
      QueueSql.enqueue(
        sql,
        {
          type: "pulls/commits",
          walk: { ...walk, tries: walk.tries + 1 },
        } satisfies PullsCommitsMessage,
        {
          priority: Queue.PRIORITY_BACKGROUND,
          scheduled: Date.now() + COMMITS_RETRY_MS * 4 ** walk.tries,
          failing: true,
        },
      );
      return;
    }
    console.error(
      "pulls/commits: can't read pull " +
        String(number) +
        "'s commits: " +
        wordsShown(why),
    );
    context.storage.transactionSync(() => done(sql, number));
    return;
  }
  const commits = answer.value;
  countItems(commits.length);
  const next = IssuesClosing.frontier(all, start.length, commits);
  const total = read + commits.length;
  context.storage.transactionSync(() => {
    PullsSql.insertCommits(
      sql,
      number,
      commits.map((c) => c.oid),
    );
    if (next.length === 0 || total >= IssuesClosing.PULL_COMMITS_MAX) {
      done(sql, number);
      return;
    }
    QueueSql.enqueue(
      sql,
      {
        type: "pulls/commits",
        walk: {
          number,
          start: next.slice(0, IssuesClosing.CLOSING_FRONTIER),
          read: total,
          tries: 0,
        },
      } satisfies PullsCommitsMessage,
      { priority: Queue.PRIORITY_BACKGROUND },
    );
  });
}

export type { PullsCommitsMessage as Message };
export { commitsStep as step, wantCommits as want };

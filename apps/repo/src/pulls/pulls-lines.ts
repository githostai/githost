// Where review comments' lines are at a pull request's head now (githost#849). A push outdates only the
// comments on lines it changed, and the others follow their lines, as on GitHub.
//
// The engine finds each line from where the comment was first written, not from where the last push left it.
// So the steps of two pushes may run in either order, and a comment that was outdated is current again
// once a later push has its lines back.
//
// pulls/lines does it for one pull request, queued in the transaction that moved its head or base: a page
// of comments a step, newest first, each page one question to the engine however many files they're on.
// It writes only while the head and base it asked about still stand, and a comment's `line`, `start_line`
// and `commit_oid` together: until then `commit_oid` says which commit the line is right for, which is
// how applying a suggestion knows to ask for itself (pulls-suggest.ts).
import { failureLine } from "@githost/lib/failure-line";
import { type CodeActions, VISITORS_BUSY_TYPE } from "@githost/engine/contract";
import { HttpError } from "@githost/lib/http-error";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import { suggestionOf } from "./pulls-applied.ts";
import * as PullsSql from "./pulls-sql.ts";
import type * as Pulls from "./pulls.ts";

/** The comments one step looks at. The engine answers 300 lines a call, and a comment asks at most two. */
const LINES_PAGE = 150;
/** Failed reads before a step gives up and outdates what it couldn't place. */
const LINES_TRIES = 5;
const LINES_RETRY_MS = 30_000;

/** pulls/lines: where pull `number`'s line comments are at `head`, those before comment `before` (null: the newest). */
interface PullsLinesMessage {
  readonly type: "pulls/lines";
  readonly number: number;
  /** Its head and base when asked. Once either has moved, what moved it asked again. */
  readonly head: Repo.Oid;
  readonly base: Repo.Oid;
  readonly before: number | null;
  /** How many reads have failed so far. */
  readonly tries: number;
}

/** Where a comment's lines are at the head; null when they changed, or the diff no longer shows them. */
type Place = PullsSql.LinePlace | null;

type Ask = CodeActions["lines"]["params"]["comments"][number];

/** What the engine is asked for one comment: its range, or each end when they're on different sides. */
function asksOf(c: PullsSql.LineOrigin): readonly Ask[] {
  const { side, line, startLine, lastLine } = c;
  const suggested = suggestionOf(c.body ?? "") ?? [];
  const range = startLine === null ? 1 : line - startLine + 1;
  // Its range, or one end of it, as written and as last placed.
  const ask = (
    on: Pulls.DiffSide,
    of: (
      end: number,
      start: number | null,
    ) => {
      readonly start: number | null;
      readonly line: number;
    },
  ): Ask => ({
    commit: c.commitOid,
    base: c.baseOid,
    path: c.path,
    side: on,
    ...of(line, startLine),
    // Its first commit may be gone after a rewrite: nothing keeps it for a comment's sake.
    last:
      lastLine === null
        ? null
        : {
            commit: c.lastCommitOid,
            base: c.lastBaseOid,
            ...of(lastLine, c.lastStartLine),
          },
    applied:
      c.appliedOid === null
        ? null
        : {
            oid: c.appliedOid,
            // The text says it's in only where it keeps the comment's lines and adds to them.
            text: suggested.length > range ? suggested.join("\n") : "",
          },
  });
  const startSide = c.startSide ?? side;
  if (startLine === null || startSide === side)
    return [ask(side, (end, start) => ({ start, line: end }))];
  return [
    ask(side, (end) => ({ start: null, line: end })),
    ask(startSide, (end, start) => ({ start: null, line: start ?? end })),
  ];
}

/**
 * Where each of `comments`, on pull `number`, is in the diff from `base` to `head`. At most 2 subrequests,
 * however many comments and files: a fork head's loan, and the engine. Throws when the engine can't say.
 * `visitor`: it's for somebody who isn't signed in, and takes its turn among theirs.
 */
async function placesOf(
  context: Repo.Context,
  number: number,
  base: Repo.Oid,
  head: Repo.Oid,
  comments: readonly PullsSql.LineOrigin[],
  visitor = false,
): Promise<ReadonlyMap<number, Place>> {
  if (comments.length === 0) return new Map();
  const asks = comments.map(asksOf);
  const params: CodeActions["lines"]["params"] = {
    base,
    head,
    comments: asks.flat(),
  };
  const answer = await context.ports.engine.code<
    CodeActions["lines"]["answer"]
  >(
    {
      ...(await codeGrant(context, null, "code", number)),
      ...(visitor ? { visitor: true } : {}),
    },
    "lines",
    { ...params },
  );
  if (!answer.ok) throw new Error("engine: " + answer.message);
  let next = 0;
  return new Map(
    comments.map((c, i): [number, Place] => {
      const end = answer.value[next] ?? null;
      const split = asks[i]?.length === 2;
      const start = split ? (answer.value[next + 1] ?? null) : null;
      next += split ? 2 : 1;
      if (end === null || (split && start === null)) return [c.commentId, null];
      return [
        c.commentId,
        {
          line: end.line,
          startLine: split ? (start?.line ?? null) : end.start,
        },
      ];
    }),
  );
}

/**
 * `pending`, a reader's own drafts on pull `number`, with each line draft written on an earlier commit placed
 * at `head`, the commit their page draws: one question to the engine however many there are, and none when
 * they're all on it. Nothing is stored. Where the engine can't say, or the head has moved on, they stay
 * unplaced, which hides a line that may still be right and never shows a wrong one.
 */
async function placeDrafts(
  context: Repo.Context,
  number: number,
  head: Repo.Oid,
  pending: Pulls.PendingReviewVal,
): Promise<Pulls.PendingReviewVal> {
  const { sql } = context;
  const pull = PullsSql.selectRow(sql, number);
  if (pull?.headOid !== head) return pending;
  const bases = new Map<Repo.Oid, Repo.Oid | null>();
  const baseAt = (commit: Repo.Oid): Repo.Oid | null => {
    const known = bases.get(commit);
    if (known !== undefined) return known;
    const base = PullsSql.selectBaseAt(sql, number, commit);
    bases.set(commit, base);
    return base;
  };
  const moved = pending.comments.flatMap((c): PullsSql.LineOrigin[] => {
    if (c.line === null || c.at !== null || c.inReplyTo !== undefined)
      return [];
    const old = c.side === "LEFT" || c.startSide === "LEFT";
    return [
      {
        commentId: c.commentId,
        path: c.path,
        side: c.side ?? "RIGHT",
        startSide: c.startSide ?? null,
        line: c.line,
        startLine: c.startLine ?? null,
        commitOid: c.commitOid,
        baseOid: old ? baseAt(c.commitOid) : null,
        appliedOid: null,
        body: null,
        // It has only ever been where it was written.
        lastLine: null,
        lastStartLine: null,
        lastCommitOid: c.commitOid,
        lastBaseOid: null,
      },
    ];
  });
  let places: ReadonlyMap<number, Place>;
  try {
    places = await placesOf(context, number, pull.baseOid, head, moved);
  } catch (error) {
    console.error(
      failureLine(
        "pulls: where a reader's drafts on " +
          String(number) +
          " are couldn't be read",
        error,
      ),
    );
    return pending;
  }
  return {
    ...pending,
    comments: pending.comments.map((c) => ({
      ...c,
      at: c.at ?? places.get(c.commentId) ?? null,
    })),
  };
}

/**
 * `threads` of pull `number`, for a page that draws them on the diff at `head`: until pulls/lines has placed them
 * there, moments after a push, their lines are the last head's, which on this diff may be other lines. One question
 * to the engine, only then, by each thread's first comment. Nothing is stored. Where the engine can't say, or the
 * head has moved on, those are outdated, as for a reader's own drafts: never on a wrong line.
 */
async function placeThreads<T extends Pulls.ReviewThreadVal>(
  context: Repo.Context,
  number: number,
  head: Repo.Oid,
  threads: readonly T[],
  visitor: boolean,
): Promise<readonly T[]> {
  const { sql } = context;
  const roots = new Map<number, number>();
  for (const t of threads) {
    const first = t.comments[0];
    if (first !== undefined && first.line !== null && first.commitOid !== head)
      roots.set(t.threadId, first.commentId);
  }
  if (roots.size === 0) return threads;
  const pull = PullsSql.selectRow(sql, number);
  let places: ReadonlyMap<number, Place> = new Map();
  if (pull?.headOid === head)
    try {
      places = await placesOf(
        context,
        number,
        pull.baseOid,
        head,
        PullsSql.selectLineOrigins(
          sql,
          number,
          [...roots.values()],
          roots.size,
        ),
        visitor,
      );
    } catch (error) {
      // One turned away for want of a place is no failure, and the engine's object says there are such.
      if (!(error instanceof HttpError && error.type === VISITORS_BUSY_TYPE))
        console.error(
          failureLine(
            "pulls: where the threads on " +
              String(number) +
              " are couldn't be read",
            error,
          ),
        );
    }
  return threads.map((t) => {
    const root = roots.get(t.threadId);
    if (root === undefined) return t;
    const at = places.get(root) ?? null;
    return {
      ...t,
      outdated: at === null,
      comments: t.comments.map((c) => ({
        ...c,
        outdated: at === null,
        line: at?.line ?? null,
        startLine: at?.startLine ?? null,
        commitOid: at === null ? c.commitOid : head,
      })),
    };
  });
}

/** Pull `number`'s head or base moved, in this transaction: its line comments are placed soon. */
function wantLines(sql: Repo.Context["sql"], number: number): void {
  if (!PullsSql.hasLineComments(sql, number)) return;
  const pull = PullsSql.selectRow(sql, number);
  if (pull === undefined) return;
  enqueue(sql, {
    type: "pulls/lines",
    number,
    head: pull.headOid,
    base: pull.baseOid,
    before: null,
    tries: 0,
  });
}

function enqueue(sql: Repo.Context["sql"], message: PullsLinesMessage): void {
  QueueSql.enqueue(sql, message, {
    priority: Queue.PRIORITY_BACKGROUND,
    ...(message.tries === 0
      ? {}
      : { scheduled: Date.now() + LINES_RETRY_MS, failing: true }),
  });
}

/**
 * pulls/lines. It never lets a throw out: a failed read schedules its own retry, and the last outdates
 * the comments not placed at this head, which only hides a line that may still be right (the comment
 * shows against its own commit), never shows one that's wrong. The next push looks at them again.
 */
async function linesStep(
  context: Repo.Context,
  message: PullsLinesMessage,
): Promise<void> {
  const { sql } = context;
  const { number, head, base, before, tries } = message;
  // It moved since, or while the engine was asked, and whatever moved it queued a step of its own. One merged
  // since is looked at: its head stays, and nothing would look again.
  const stands = (): boolean => {
    const pull = PullsSql.selectRow(sql, number);
    return pull?.headOid === head && pull.baseOid === base;
  };
  if (!stands()) return;
  const comments = PullsSql.selectLineOrigins(sql, number, before, LINES_PAGE);
  const last = comments.at(-1);
  if (last === undefined) return;
  let places: ReadonlyMap<number, Place> | null;
  try {
    places = await placesOf(context, number, base, head, comments);
  } catch (error) {
    if (tries + 1 < LINES_TRIES) {
      enqueue(sql, { ...message, tries: tries + 1 });
      return;
    }
    console.error(
      failureLine(
        "pulls/lines: where pull " +
          String(number) +
          "'s comments are couldn't be read; outdating those written before its head",
        error,
      ),
    );
    places = null;
  }
  context.storage.transactionSync(() => {
    if (!stands()) return;
    if (places === null)
      PullsSql.outdateUnplaced(
        sql,
        comments.map((c) => c.commentId),
        head,
      );
    else PullsSql.placeLines(sql, places, head);
    if (comments.length === LINES_PAGE)
      enqueue(sql, { ...message, before: last.commentId, tries: 0 });
  });
}

export type { PullsLinesMessage as Message };
export {
  LINES_PAGE as PAGE,
  LINES_TRIES as TRIES,
  linesStep as step,
  placeDrafts,
  placeThreads,
  placesOf as places,
  wantLines as want,
};

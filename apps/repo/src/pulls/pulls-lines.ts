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
import type { CodeActions } from "@githost/engine/contract";
import * as Queue from "@githost/lib/queue";
import * as QueueSql from "@githost/lib/queue-sql";
import { codeGrant } from "../code/code-ops.ts";
import type * as Repo from "../repo/repo.ts";
import { suggestionOf } from "./pulls-applied.ts";
import * as PullsSql from "./pulls-sql.ts";

/** The comments one step looks at. The engine answers 300 lines a call, and a comment asks at most two. */
const LINES_PAGE = 150;
/** Failed reads before a step gives up and outdates what it couldn't place. */
const LINES_TRIES = 5;
const LINES_RETRY_MS = 30_000;

/** pulls/lines: where pull `number`'s line comments are now, those before comment `before` (null: the newest). */
interface PullsLinesMessage {
  readonly type: "pulls/lines";
  readonly number: number;
  readonly before: number | null;
  /** How many reads have failed so far. */
  readonly tries: number;
}

/** Where a comment's lines are at the head; null when they changed, or the diff no longer shows them. */
type Place = PullsSql.LinePlace | null;

type Ask = CodeActions["lines"]["params"]["comments"][number];

/** What the engine is asked for one comment: its range, or each end when they're on different sides. */
function asksOf(c: PullsSql.LineOrigin): readonly Ask[] {
  const at = {
    commit: c.commitOid,
    ...(c.baseOid === null ? {} : { base: c.baseOid }),
    path: c.path,
    applied:
      c.appliedOid === null
        ? null
        : {
            oid: c.appliedOid,
            text: (suggestionOf(c.body ?? "") ?? []).join("\n"),
          },
  };
  const { side, line, startLine } = c;
  const startSide = c.startSide ?? side;
  if (startLine === null || startSide === side)
    return [{ ...at, side, start: startLine, line }];
  return [
    { ...at, side, start: null, line },
    { ...at, side: startSide, start: null, line: startLine },
  ];
}

/**
 * Where each of `comments`, on pull `number`, is in the diff from `base` to `head`. At most 2 subrequests,
 * however many comments and files: a fork head's loan, and the engine. Throws when the engine can't say.
 */
async function placesOf(
  context: Repo.Context,
  number: number,
  base: Repo.Oid,
  head: Repo.Oid,
  comments: readonly PullsSql.LineOrigin[],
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
  >(await codeGrant(context, null, "code", number), "lines", { ...params });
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

/** Pull `number`'s head or base moved, in this transaction: its line comments are placed soon. */
function wantLines(sql: Repo.Context["sql"], number: number): void {
  if (PullsSql.hasLineComments(sql, number)) enqueue(sql, number, null, 0);
}

function enqueue(
  sql: Repo.Context["sql"],
  number: number,
  before: number | null,
  tries: number,
): void {
  QueueSql.enqueue(
    sql,
    {
      type: "pulls/lines",
      number,
      before,
      tries,
    } satisfies PullsLinesMessage,
    {
      priority: Queue.PRIORITY_BACKGROUND,
      ...(tries === 0 ? {} : { scheduled: Date.now() + LINES_RETRY_MS }),
    },
  );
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
  const { number, before, tries } = message;
  const pull = PullsSql.selectRow(sql, number);
  // A merged pull request is a record: where its comments were doesn't change.
  if (pull === undefined || pull.mergedAt !== null) return;
  const comments = PullsSql.selectLineOrigins(sql, number, before, LINES_PAGE);
  const last = comments.at(-1);
  if (last === undefined) return;
  let places: ReadonlyMap<number, Place> | null;
  try {
    places = await placesOf(
      context,
      number,
      pull.baseOid,
      pull.headOid,
      comments,
    );
  } catch (error) {
    if (tries + 1 < LINES_TRIES) {
      enqueue(sql, number, before, tries + 1);
      return;
    }
    console.error(
      "pulls/lines: where pull " +
        String(number) +
        "'s comments are couldn't be read; outdating those written before its head:",
      error instanceof Error ? error.message : String(error),
    );
    places = null;
  }
  context.storage.transactionSync(() => {
    const now = PullsSql.selectRow(sql, number);
    // It moved while this was asked, and whatever moved it queued a step of its own.
    if (now?.headOid !== pull.headOid || now.baseOid !== pull.baseOid) return;
    if (places === null)
      PullsSql.outdateUnplaced(
        sql,
        comments.map((c) => c.commentId),
        pull.headOid,
      );
    else PullsSql.placeLines(sql, places, pull.headOid);
    if (comments.length === LINES_PAGE) enqueue(sql, number, last.commentId, 0);
  });
}

export type { PullsLinesMessage as Message };
export {
  LINES_PAGE as PAGE,
  LINES_TRIES as TRIES,
  linesStep as step,
  placesOf as places,
  wantLines as want,
};

// Whether a pull request is the same change on its new base (docs/contributing/pull-requests.md "When a base is
// deleted"): when the one below it in a stack merges, what its reviewers approved is what still merges, or it
// isn't. The engine compares it from where its base branch was when each of them approved it, and when auto-merge
// was turned on, and from wherever the branch was taken back from while they may have been reading (tipsRead). Whatever can't be told is a change they didn't see.
import { failureLine } from "@githost/lib/failure-line";
import type { CodeActions } from "@githost/engine/contract";
import { codeGrant } from "../code/code-ops.ts";
import * as PullsOps from "../pulls/pulls-ops.ts";
import * as PullsSql from "../pulls/pulls-sql.ts";
import { ZERO_OID } from "../refs/refs.ts";
import * as RefsSql from "../refs/refs-sql.ts";
import type * as Repo from "../repo/repo.ts";
import * as MergeSql from "./merge-sql.ts";

/** The base's moves looked through for where it was: an approval from before them can't be compared. */
const MAX_MOVES = 50;
/** Tips of its base one pull request is compared from; with a page of five, within one call's pairs (merge.rs SAME_PAIRS). */
const MAX_TIPS = 4;
/** Times a page waits for an engine that can't be reached, before it moves with nothing compared. */
const MAX_TRIES = 5;

/** What there is to compare of one pull request. */
interface Ask {
  readonly head: Repo.Oid;
  /** Where its base was as it was read, for each approval and for auto-merge; null when that can't be told. */
  readonly tips: readonly Repo.Oid[] | null;
}

interface Compared {
  readonly ask: Ask;
  readonly same: PullsOps.SameChange;
}

const isOpenInto = (
  sql: Repo.Context["sql"],
  baseRef: string,
  number: number,
): boolean =>
  MergeSql.selectOpenPage(sql, baseRef, number - 1, 1)[0] === number;

type Moves = readonly RefsSql.Move[];

/** Where `baseRef` has been lately, for every pull request of a page (askOf). */
const movesOf = (access: Repo.ContextAccess, baseRef: string): Moves =>
  RefsSql.selectMoves(access.context.sql, "refs/heads/" + baseRef, MAX_MOVES);

/** When something was approved or set to merge, and when its head was first the commit that was read. */
interface Read {
  readonly since: Repo.Millis | undefined;
  readonly until: Repo.Millis;
}

/**
 * Where the base may have been as somebody read a pull request from `since`, and approved it at `until`: where it
 * was then, and each place it was taken back from meanwhile. A page opened before a rewind showed less than the
 * change is from there, and nothing says when it was opened. A move that only adds shows them no more, so it's
 * left out. Null when the moves looked through don't go back that far.
 */
function tipsRead(
  moves: Moves,
  since: Repo.Millis,
  until: Repo.Millis,
): readonly Repo.Oid[] | null {
  const then = moves.find((m) => m.at <= until)?.new ?? ZERO_OID;
  const oldest = moves.at(-1);
  if (
    then === ZERO_OID ||
    (moves.length === MAX_MOVES && oldest !== undefined && oldest.at >= since)
  )
    return null;
  return [
    then,
    ...moves
      .filter((m) => m.replaced === 1 && m.at >= since && m.at <= until)
      .map((m) => m.old),
  ];
}

/** Pull `number`'s ask, or undefined when it isn't open into `baseRef` any more. */
function askOf(
  access: Repo.ContextAccess,
  baseRef: string,
  number: number,
  moves: Moves,
): Ask | undefined {
  const { sql } = access.context;
  const row = PullsSql.selectRow(sql, number);
  if (row?.baseRef !== baseRef || !isOpenInto(sql, baseRef, number))
    return undefined;
  const { headOid: head } = row;
  const auto = MergeSql.selectEnabledAt(sql, number);
  const read = (commit: Repo.Oid | undefined, until: Repo.Millis): Read => ({
    since:
      commit === undefined
        ? undefined
        : PullsSql.selectHeadFirstAt(sql, number, commit),
    until,
  });
  const reads: Read[] = PullsOps.approvalsOf(sql, row).map((r) =>
    read(r.commitOid, r.submittedAt),
  );
  if (auto !== undefined)
    reads.push(read(PullsSql.selectHeadAt(sql, number, auto), auto));
  const tips = new Set<Repo.Oid>();
  for (const { since, until } of reads) {
    // Read on a commit nobody recorded, or on another base, which it has left since: this base's moves don't
    // say what was there.
    if (since === undefined || PullsSql.baseChangedSince(sql, number, since))
      return { head, tips: null };
    const seen = tipsRead(moves, since, until);
    if (seen === null) return { head, tips: null };
    for (const tip of seen) tips.add(tip);
  }
  return { head, tips: tips.size > MAX_TIPS ? null : [...tips] };
}

/** Whether `was` still answers for `ask`: the same head, from every tip it's asked of now. */
function covers(was: Compared | undefined, ask: Ask): boolean {
  if (was?.ask.head !== ask.head) return false;
  if (ask.tips === null || was.ask.tips === null) return was.same === "unknown";
  const from = new Set(was.ask.tips);
  return ask.tips.every((tip) => from.has(tip));
}

/**
 * Each of `numbers` as merging it into `to` would change what merging it into `baseRef` did, in at most one engine
 * call, and none when nothing rides on it. "later" while the engine can't be reached.
 */
async function compare(
  access: Repo.ContextAccess,
  baseRef: string,
  to: Repo.Oid,
  numbers: readonly number[],
  tries: number,
): Promise<ReadonlyMap<number, Compared> | "later"> {
  const { context } = access;
  const moves = movesOf(access, baseRef);
  const asks = numbers.flatMap((number) => {
    const ask = askOf(access, baseRef, number, moves);
    return ask === undefined ? [] : [{ number, ask }];
  });
  const pairs = asks.flatMap(({ ask }) =>
    (ask.tips ?? []).map((from) => ({ from, head: ask.head })),
  );
  let same: readonly (boolean | null)[] = [];
  if (pairs.length > 0)
    try {
      const answer = await context.ports.engine.code<
        CodeActions["same-change"]["answer"]
      >(await codeGrant(context, null), "same-change", { to, pairs });
      // Refused: nothing is known.
      if (answer.ok) ({ same } = answer.value);
    } catch (error) {
      if (tries < MAX_TRIES) {
        console.error(
          failureLine(`merge/base: ${baseRef} not compared, again`, error),
        );
        return "later";
      }
      console.error(
        failureLine(`merge/base: ${baseRef} moves uncompared`, error),
      );
    }
  let next = 0;
  return new Map(
    asks.map(({ number, ask }) => {
      const answers = (ask.tips ?? []).map(() => same[next++] ?? null);
      return [
        number,
        {
          ask,
          same:
            ask.tips === null || answers.includes(null)
              ? "unknown"
              : answers.includes(false)
                ? "different"
                : "same",
        },
      ];
    }),
  );
}

export type { Compared };
export { compare, covers, askOf, movesOf };

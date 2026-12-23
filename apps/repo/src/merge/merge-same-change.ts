// Whether a pull request is the same change on its new base (docs/contributing/pull-requests.md "When a base is
// deleted"): when the one below it in a stack merges, what its reviewers approved is what still merges, or it
// isn't. The engine compares it from where its base branch was when each of them approved it, and when auto-merge
// was turned on, since that's the change they read. Whatever can't be told is a change they didn't see.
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
  /** Where its base was as each approval was given and auto-merge turned on; null when that can't be told. */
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

type Moves = ReturnType<typeof RefsSql.selectMoves>;

/** Where `baseRef` has been lately, for every pull request of a page (askOf). */
const movesOf = (access: Repo.ContextAccess, baseRef: string): Moves =>
  RefsSql.selectMoves(access.context.sql, "refs/heads/" + baseRef, MAX_MOVES);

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
  const auto = MergeSql.selectEnabledAt(sql, number);
  const times = [
    ...PullsOps.approvalsOf(sql, row).map((r) => r.submittedAt),
    ...(auto === undefined ? [] : [auto]),
  ];
  if (times.length === 0) return { head: row.headOid, tips: [] };
  // Approved on another base, and kept then: this one's moves don't say what was read.
  if (PullsSql.baseChangedSince(sql, number, Math.min(...times)))
    return { head: row.headOid, tips: null };
  const tips = new Set(
    times.map((at) => moves.find((m) => m.at <= at)?.new ?? ZERO_OID),
  );
  return {
    head: row.headOid,
    tips: tips.has(ZERO_OID) || tips.size > MAX_TIPS ? null : [...tips],
  };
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
        console.error(`merge/base: ${baseRef} not compared, again:`, error);
        return "later";
      }
      console.error(`merge/base: ${baseRef} moves uncompared:`, error);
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

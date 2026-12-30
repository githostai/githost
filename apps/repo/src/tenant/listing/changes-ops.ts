// The agents' changes that wait for a person to move them: finished, with nobody else about to (githost#1197). In their own
// repositories that's whoever's agent opened one, worked out as Home is read. In an organization's it's those whose agent
// answers to them (githost#1207), and the organization's Tenant tells their own (needs/needs-ops.ts).
import type { SqlStorage } from "@cloudflare/workers-types";
import { isAgentId } from "@githost/directory/read";
import * as ReviewsSql from "../reviews/reviews-sql.ts";
import * as Listing from "./listing.ts";
import * as ListingSql from "./listing-sql.ts";
import * as Standing from "./standing.ts";

/**
 * What waits for `person` to merge it, the latest first: approved, with nobody else about to. A lead that approves and
 * works on for hours says nothing of whether it will, so it's theirs after a while all the same.
 */
function toMerge(
  sql: SqlStorage,
  person: number,
  now: number,
  of: ReviewsSql.Whose,
): readonly Listing.ToMerge[] {
  const known = new Map<number, boolean>([[person, true]]);
  const rows = new Map<number, ReturnType<typeof ListingSql.select>>();
  const rowOf = (id: number): ReturnType<typeof ListingSql.select> => {
    if (!rows.has(id)) rows.set(id, ListingSql.select(sql, id));
    return rows.get(id);
  };
  const stopped = (id: number): boolean => {
    const before = known.get(id);
    if (before !== undefined) return before;
    const row = rowOf(id);
    const is = row !== undefined && Standing.leavesTo(row, person, now);
    known.set(id, is);
    return is;
  };
  // One that waits for a review isn't about to mend it either.
  const leavesConflict = (id: number): boolean => {
    const row = rowOf(id);
    return row !== undefined && Standing.leavesTo(row, person, now, true);
  };
  // Those approved too lately to be theirs yet are left out before the most are counted, so they hide none that are.
  return ReviewsSql.selectToMerge(
    sql,
    person,
    now - Listing.TO_MERGE_AT_REST_MS,
    of,
  )
    .map(({ conflicts, ...p }) => ({
      ...p,
      approvers: JSON.parse(p.approvers) as number[],
      ...(conflicts === 0
        ? {}
        : {
            conflicts:
              conflicts === 1 ? ("approved" as const) : ("asked" as const),
          }),
    }))
    .filter(
      (p) =>
        p.since <= now - Listing.TO_MERGE_MS ||
        (p.conflicts === undefined
          ? [p.accountId, ...p.approvers].every(stopped)
          : p.since <= now - Listing.TO_MEND_MS && leavesConflict(p.accountId)),
    );
}

/**
 * What stands still, the latest first (githost#1197): an agent's change that's ready, that nothing has happened on for an
 * hour, and whose next step is an agent's that isn't at work, as far as is known here, or nobody's. However it came to that:
 * three ways were found one by one, each with Home saying that nothing waited. A person who was asked has it on their own Home.
 */
function still(
  sql: SqlStorage,
  person: number,
  now: number,
  of: ReviewsSql.Whose,
): readonly Listing.Still[] {
  const known = new Map<number, boolean>();
  const works = (id: number): boolean => {
    const before = known.get(id);
    if (before !== undefined) return before;
    const row = ListingSql.select(sql, id);
    const is = row !== undefined && Standing.atWork(row, now);
    known.set(id, is);
    return is;
  };
  return ReviewsSql.selectStill(
    sql,
    person,
    now - Listing.STILL_FOR_MS,
    now - Listing.STILL_MS,
    of,
  ).flatMap(
    ({ kind, accounts, inConflict, sentBack, ...p }): Listing.Still[] => {
      const on = JSON.parse(accounts) as number[];
      if (on.some((id) => !isAgentId(id) || works(id))) return [];
      return [
        {
          ...p,
          waits:
            kind === "reviewers"
              ? "review"
              : kind === "author"
                ? "author"
                : "merge",
          on: kind === "reviewers" ? on : [],
          ...(kind === "author" && inConflict === 1
            ? { inConflict: true as const }
            : {}),
          ...(kind === "author" && sentBack === 1
            ? { sentBack: true as const }
            : {}),
        },
      ];
    },
  );
}

/** The latest of those that stand still, and how many more there are. */
const named = (all: readonly Listing.Still[]): Listing.StillAll => ({
  pulls: all.slice(0, Listing.MAX_STILL),
  more: Math.max(0, all.length - Listing.MAX_STILL),
});

/**
 * When what `person` hears of an organization's changes is next to be worked out again, though nothing happens: as one has
 * waited long enough. Null: only something happening changes it. One that has stood still for too long to be said is
 * left out as it's shown.
 */
function nextDue(sql: SqlStorage, person: number, now: number): number | null {
  const waits = [
    Listing.TO_MERGE_AT_REST_MS,
    Listing.TO_MEND_MS,
    Listing.TO_MERGE_MS,
    Listing.STILL_MS,
  ].map((ms) => {
    const since = ReviewsSql.nextWaiting(sql, person, now - ms);
    return since === null ? null : since + ms;
  });
  const quiet = ReviewsSql.nextQuiet(
    sql,
    person,
    now - Listing.STILL_FOR_MS,
    now - Listing.STILL_MS,
  );
  const due = [
    ...waits,
    quiet === null ? null : quiet + Listing.STILL_MS,
  ].filter((at): at is number => at !== null);
  return due.length === 0 ? null : Math.min(...due);
}

export { named, nextDue, still, toMerge };

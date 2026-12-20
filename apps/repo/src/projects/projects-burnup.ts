// GitHub's burn-up (Insights' default chart): how many of a Project's items are open, completed, not
// planned or closed, at the end of each day (or week) of a range. Pure: it walks back from what each
// item is now through the changes kept since the range began (projects-sql.ts selectStates).
import type { StateRow } from "./projects-sql.ts";
import * as Projects from "./projects.ts";

const DAY = 86_400_000;
const WEEK = 7 * DAY;
const DAYS: Readonly<
  Record<Exclude<Projects.BurnupRange, "max" | "custom">, number>
> = {
  "2w": 14,
  "1m": 30,
  "3m": 90,
};

/**
 * The span a range covers, and the changes to read for it (those after `since`). Everything, and a
 * custom range, read every change: where their items' past begins is only known from it.
 */
function askedSpan(
  q: Pick<Projects.TimeChart, "range" | "from" | "to">,
  now: number,
): { readonly since: number; readonly from: number; readonly to: number } {
  if (q.range !== "max" && q.range !== "custom") {
    const from = now - DAYS[q.range] * DAY;
    return { since: from, from, to: now };
  }
  return { since: 0, from: q.from ?? 0, to: Math.min(q.to ?? now, now) };
}

/**
 * When the first of `items` was added: its oldest change kept, which a Project restored with older
 * history holds from before the item's own `createdAt`. `now` when there are none.
 */
function firstAdd(
  items: readonly Projects.ItemVal[],
  states: readonly StateRow[],
  now: number,
): number {
  const ids = new Set(items.map((i) => i.itemId));
  let first = now;
  for (const i of items) if (i.createdAt < first) first = i.createdAt;
  for (const r of states) if (r.at < first && ids.has(r.item_id)) first = r.at;
  return first;
}

/** Whether `states` hold every one of `items`' adds: past the most read, an older one isn't there. */
function addsRead(
  items: readonly Projects.ItemVal[],
  states: readonly StateRow[],
): boolean {
  const added = new Set(
    states.filter((r) => r.was === null).map((r) => r.item_id),
  );
  return items.every((i) => added.has(i.itemId));
}

interface BurnupInput {
  /** The items counted: live, readable to the caller, and kept by the filter. */
  readonly items: readonly Projects.ItemVal[];
  /** What each adds to its state: 1, or a number field's value now, which is all that's kept of it. */
  readonly amountOf: (i: Projects.ItemVal) => number;
  /** The changes after `from`, through now, newest first (selectStates): any item's, the rest skipped. */
  readonly states: readonly StateRow[];
  readonly from: number;
  readonly to: number;
}

/** Without what adding and taking away decimals leaves behind: 0.1 and 0.2 less both is 0. */
const even = (n: number): number => Math.round(n * 1e6) / 1e6;

type Counts = Record<Projects.ItemState, number>;

const zero = (): Counts => ({
  open: 0,
  completed: 0,
  not_planned: 0,
  closed: 0,
});

/**
 * One point a day from `from` to `to` (a week past BURNUP_DAILY_DAYS), the last at `to`. Each item
 * walks back from its state now: a change after `from` undoes to the state it left, and an add (`was`
 * null) to not being there. What it was then is counted at `from`, and each change from its time on.
 * An item with no change after `from` was then what it is now: every item has its add kept.
 */
function burnupPoints(input: BurnupInput): {
  readonly step: "day" | "week";
  readonly points: Projects.BurnupPoint[];
} {
  const { from, to } = input;
  const byItem = new Map<number, StateRow[]>();
  for (const r of input.states) {
    const rows = byItem.get(r.item_id);
    if (rows === undefined) byItem.set(r.item_id, [r]);
    else rows.push(r);
  }
  const start = zero();
  const deltas: {
    at: number;
    amount: number;
    add: Projects.ItemState | null;
    drop: Projects.ItemState | null;
  }[] = [];
  for (const i of input.items) {
    if (i.content.type === "Redacted") continue;
    const amount = input.amountOf(i);
    let now: Projects.ItemState | null = Projects.itemStateOf(i.content);
    const rows = byItem.get(i.itemId) ?? [];
    for (const r of rows) {
      // Newest first: before this change the item was `r.was` (null: not yet added).
      if (r.at <= from) break;
      deltas.push({ at: r.at, amount, add: now, drop: r.was });
      now = r.was;
    }
    if (now !== null) start[now] += amount;
  }
  deltas.sort((a, b) => a.at - b.at);
  const step = to - from > Projects.BURNUP_DAILY_DAYS * DAY ? "week" : "day";
  const every = step === "week" ? WEEK : DAY;
  const n = Math.max(0, Math.floor((to - from) / every));
  const counts = start;
  const points: Projects.BurnupPoint[] = [];
  let d = 0;
  for (let k = n; k >= 0; k -= 1) {
    const at = to - k * every;
    for (; d < deltas.length && (deltas[d]?.at ?? Infinity) <= at; d += 1) {
      const change = deltas[d];
      if (change === undefined) break;
      if (change.add !== null) counts[change.add] += change.amount;
      if (change.drop !== null) counts[change.drop] -= change.amount;
    }
    points.push({
      at,
      open: even(counts.open),
      completed: even(counts.completed),
      notPlanned: even(counts.not_planned),
      closed: even(counts.closed),
    });
  }
  return { step, points };
}

export type { BurnupInput };
export { addsRead, askedSpan, firstAdd, burnupPoints, DAY };

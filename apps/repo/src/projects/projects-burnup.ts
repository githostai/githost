// GitHub's burn-up (Insights' default chart): how many of a Project's items are open, completed, not
// planned or closed, at the end of each day (or week) of a range, in the reader's time zone. Pure: it walks back from what each
// item is now through the changes kept since the range began (projects-sql.ts selectStates).
import { zoneDays } from "@githost/lib/zone-days";
import type { StateCounts, StateRow } from "./projects-sql.ts";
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
  /** The reader's time zone, whose days the points end. */
  readonly zone: string;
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
 * One point a day from `from` to `to` (pointTimes). Each item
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
  const { step, times } = pointTimes(from, to, input.zone);
  const counts = start;
  const points: Projects.BurnupPoint[] = [];
  let d = 0;
  for (const at of times) {
    for (; d < deltas.length && (deltas[d]?.at ?? Infinity) <= at; d += 1) {
      const change = deltas[d];
      if (change === undefined) break;
      if (change.add !== null) counts[change.add] += change.amount;
      if (change.drop !== null) counts[change.drop] -= change.amount;
    }
    points.push(pointOf(at, counts));
  }
  return { step, points };
}

/**
 * A point a day from `from` to `to` (a week past BURNUP_DAILY_DAYS), oldest first: each at the end of
 * its day in `zone`, so a day has one count whatever range it's in and whenever it's asked, but the
 * last at `to`, which is now for a range that ends today.
 */
function pointTimes(
  from: number,
  to: number,
  zone: string,
): { readonly step: "day" | "week"; readonly times: number[] } {
  const step = to - from > Projects.BURNUP_DAILY_DAYS * DAY ? "week" : "day";
  const every = step === "week" ? WEEK : DAY;
  const { dayOf, momentOn } = zoneDays(zone);
  // Days are stepped by date, not by 24 hours, which a clock change would put into the next one.
  const last = Date.parse(dayOf(to) + "T00:00:00Z");
  const times = [to];
  for (let k = 1; ; k += 1) {
    const day = new Date(last - k * every).toISOString().slice(0, 10);
    const end = momentOn(day, "23:59:59.999");
    if (end === undefined || end < from) break;
    times.push(end);
  }
  return { step, times: times.reverse() };
}

function pointOf(at: number, c: Counts): Projects.BurnupPoint {
  return {
    at,
    open: even(c.open),
    completed: even(c.completed),
    notPlanned: even(c.not_planned),
    closed: even(c.closed),
  };
}

interface LoggedInput {
  /** What each state holds now, of every item: the log serves only charts that count them all. */
  readonly now: Readonly<StateCounts>;
  /** When the log begins (projects-sql.ts logFrom). */
  readonly logFrom: number;
  /**
   * The changes from before the log after `from`, newest first (selectStatesBefore), of the items
   * counted: the walk from where the log begins back to the days before it.
   */
  readonly states: readonly StateRow[];
  readonly from: number;
  readonly to: number;
  /** The reader's time zone, whose days the points end. */
  readonly zone: string;
  /** For each time, what the changes after it did (projects-sql.ts changesAfter). */
  readonly changesAfter: (times: readonly number[]) => readonly StateCounts[];
}

/**
 * The same points, read from the log: a time from the log's start on is what each state holds now less
 * what the changes since did; one before it is that at the log's start, less the earlier changes read.
 */
function loggedPoints(input: LoggedInput): {
  readonly step: "day" | "week";
  readonly points: Projects.BurnupPoint[];
} {
  const { step, times } = pointTimes(input.from, input.to, input.zone);
  const before = (c: Readonly<StateCounts>, after: StateCounts): Counts => ({
    open: c.open - after.open,
    completed: c.completed - after.completed,
    not_planned: c.not_planned - after.not_planned,
    closed: c.closed - after.closed,
  });
  const logged = times.filter((t) => t >= input.logFrom);
  const early = times.filter((t) => t < input.logFrom);
  const asked = early.length > 0 ? [input.logFrom - 1, ...logged] : logged;
  const after = input.changesAfter(asked);
  const atLog = before(input.now, after[0] ?? zero());
  const points: Projects.BurnupPoint[] = [];
  // Before the log, newest first: undo each earlier change once its time is past.
  const counts = { ...atLog };
  const earlyPoints: Projects.BurnupPoint[] = [];
  let r = 0;
  for (let k = early.length - 1; k >= 0; k -= 1) {
    const t = early[k] ?? 0;
    for (; r < input.states.length; r += 1) {
      const row = input.states[r];
      if (row === undefined || row.at <= t) break;
      counts[row.state] -= 1;
      if (row.was !== null) counts[row.was] += 1;
    }
    earlyPoints.push(pointOf(t, counts));
  }
  points.push(...earlyPoints.reverse());
  const offset = early.length > 0 ? 1 : 0;
  logged.forEach((t, k) => {
    points.push(pointOf(t, before(input.now, after[k + offset] ?? zero())));
  });
  return { step, points };
}

export type { BurnupInput, LoggedInput };
export { addsRead, askedSpan, firstAdd, burnupPoints, loggedPoints, DAY };

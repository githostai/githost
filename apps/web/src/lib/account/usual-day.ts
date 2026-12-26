// What a usual day costs, beside today's spend: Home and Spend (pages/agents/spend.astro) say the same amount in the
// same words, so somebody who goes from one to the other has one number to hold on to (githost#388).
import type { Spend } from "@githost/rest/home";
import { usd } from "../money.ts";
import { dateWords } from "./spent-words.ts";

/** The days a usual one is told from, today included: as many as Home's `month` has. */
export const USUAL_FROM = 30;

/** A day's spend this many times the usual is worth saying first. */
const HIGH = 2;
/** Under this many dollars a day, no multiple of it is worth a word. */
const SMALL_USD = 1;

/** As many days as say what a usual one costs. */
const USUAL_DAYS = 7;

export interface Usual {
  /** A usual whole day, in dollars: the middle of the last seven that weren't high. */
  readonly usd: number;
  /** Today so far, in usual days. */
  readonly times: number;
  /** Today is high already. */
  readonly high: boolean;
  /** The first of the high days in a row that yesterday ends, as YYYY-MM-DD: null where yesterday wasn't one. */
  readonly since: string | null;
}

const middle = (usd: readonly number[]): number =>
  usd.toSorted((a, b) => a - b)[Math.floor((usd.length - 1) / 2)] ?? 0;

/**
 * What a usual day costs, and since when they've been high; null until seven whole days are counted, or where there's
 * nothing to compare. A high day is never part of the usual, so spend that stays high is still said to be high, for as
 * long as a day from before it is kept (githost#388).
 */
export function usualOf(
  spend: Pick<Spend, "month" | "since" | "time_zone" | "today_usd">,
): Usual | null {
  const { month, since: counted } = spend;
  if (counted === null) return null;
  // The first day anything was spent may be half counted, and so may the one counting began in.
  const first = month.findIndex((d) => d.usd > 0);
  const whole = month
    .slice(first + 1, -1)
    .filter((d) => d.date > dayIn(counted, spend.time_zone));
  if (first < 0 || whole.length < USUAL_DAYS) return null;
  const highAt = (day: number, usual: number): boolean =>
    usual > 0 && day >= HIGH * usual && day >= SMALL_USD;
  const begins = middle(whole.slice(0, USUAL_DAYS).map((d) => d.usd));
  let kept: readonly number[] = whole
    .slice(0, USUAL_DAYS)
    .map((d) => d.usd)
    .filter((usd) => !highAt(usd, begins));
  let since: string | null = null;
  whole.forEach((d, i) => {
    if (highAt(d.usd, middle(kept))) since ??= d.date;
    else {
      since = null;
      if (i >= USUAL_DAYS) kept = [...kept, d.usd].slice(-USUAL_DAYS);
    }
  });
  const usd = middle(kept);
  if (usd <= 0) return null;
  return {
    usd,
    times: spend.today_usd / usd,
    high: highAt(spend.today_usd, usd),
    since,
  };
}

/**
 * The newest day before today that shows an amount, of a week that today ends, as "yesterday" or "on Thursday":
 * what Home's Spend says beside its bars until there's a usual day, where nothing is known of today (githost#388).
 */
export function lastSpent(
  week: Spend["days"],
  shows: (usd: number) => boolean,
): { readonly usd: number; readonly when: string } | null {
  const at = week.findLastIndex((d, i) => i < week.length - 1 && shows(d.usd));
  const day = week[at];
  if (day === undefined) return null;
  return {
    usd: day.usd,
    when:
      at === week.length - 2
        ? "yesterday"
        : `on ${new Intl.DateTimeFormat("en-US", { weekday: "long", timeZone: "UTC" }).format(new Date(`${day.date}T00:00:00Z`))}`,
  };
}

/** The reader's day a moment is in, as YYYY-MM-DD. */
const dayIn = (at: string, zone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date(at));

const NUMBERS = ["", "", "twice", "three", "four", "five", "six", "seven"];
/** "twice the usual", "three times the usual", "over ten times the usual". */
export function timesWords(times: number): string {
  const n = Math.floor(times);
  // 5.9 times isn't "five times" to somebody who has both amounts before them.
  if (times - n >= 0.75 && n < 10)
    return `nearly ${NUMBERS[n + 1] ?? String(n + 1)} times the usual`;
  if (n === 2) return "twice the usual";
  if (n > 10) return "over ten times the usual";
  return `${NUMBERS[n] ?? String(n)} times the usual`;
}

/** What's only about right, without cents from $10. */
const roughly = (n: number): string =>
  n < 10 ? usd(n) : "$" + Math.round(n).toLocaleString("en-US");

/**
 * The usual day under today's amount: "Three times the usual, about $80 a day. High since Dec 21", or "A usual day is
 * about $80".
 */
export function usualWords({ usd: day, times, high, since }: Usual): string {
  if (high)
    return (
      timesWords(times).replace(/^./, (c) => c.toUpperCase()) +
      `, about ${roughly(day)} a day` +
      (since === null ? "" : `. High since ${dateWords(since)}`)
    );
  return since === null
    ? `A usual day is about ${roughly(day)}`
    : `High since ${dateWords(since)}. A usual day was about ${roughly(day)}`;
}

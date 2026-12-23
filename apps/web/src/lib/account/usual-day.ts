// What a usual day costs, beside today's spend: Home and Spend (pages/agents/spend.astro) say the same amount in the
// same words, so somebody who goes from one to the other has one number to hold on to (githost#388).
import type { Spend } from "@githost/rest/home";
import { usd } from "../money.ts";

/** A day's spend this many times the usual is worth saying first. */
const HIGH = 2;
/** Under this many dollars a day, no multiple of it is worth a word. */
const SMALL_USD = 1;

/** The days it takes to say what a usual one costs: today, and the seven before it. */
export const USUAL_DAYS = 8;

export interface Usual {
  /** A usual whole day, in dollars: the middle of the seven before today. */
  readonly usd: number;
  /** Today so far, in usual days. */
  readonly times: number;
  readonly high: boolean;
}

/** What a usual day costs; null until seven whole days are counted, or where there's nothing to compare. */
export function usualOf(
  spend: Pick<Spend, "days" | "since" | "time_zone" | "today_usd">,
): Usual | null {
  const before = spend.days.slice(-USUAL_DAYS, -1);
  const first = before[0];
  if (
    first === undefined ||
    before.length < 7 ||
    spend.since === null ||
    // The first day whole: counting had begun by the time it did. Compared as days, in the reader's zone.
    dayIn(spend.since, spend.time_zone) >= first.date
  )
    return null;
  const usd = before.map((d) => d.usd).sort((a, b) => a - b)[3] ?? 0;
  if (usd <= 0) return null;
  const times = spend.today_usd / usd;
  return { usd, times, high: times >= HIGH && spend.today_usd >= SMALL_USD };
}

/** The reader's day a moment is in, as YYYY-MM-DD. */
const dayIn = (at: string, zone: string): string =>
  new Intl.DateTimeFormat("en-CA", { timeZone: zone }).format(new Date(at));

const NUMBERS = ["", "", "twice", "three", "four", "five", "six", "seven"];
/** "twice the usual", "three times the usual", "over ten times the usual". */
export function timesWords(times: number): string {
  const n = Math.floor(times);
  if (n === 2) return "twice the usual";
  if (n > 10) return "over ten times the usual";
  return `${NUMBERS[n] ?? String(n)} times the usual`;
}

/** The usual day under today's amount: "Three times the usual, about $80.10 a day", "A usual day is about $80.10". */
export function usualWords(usual: Usual): string {
  return usual.high
    ? `${timesWords(usual.times).replace(/^./, (c) => c.toUpperCase())}, about ${usd(usual.usd)} a day`
    : `A usual day is about ${usd(usual.usd)}`;
}

// The day a piece of work may have to wait for, spotted in the words around it. Prices "from January 1" merged in December
// are live too soon, and nobody but their agent has read the day (githost#1110). It's only what makes a hint worth
// saying: a day written another way ("next month", another language) is missed, and one that has nothing to do with
// merging is asked about for nothing.

const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
const DAY_MS = 24 * 60 * 60_000;
/** A day named without its year is to come if it's within this: past it, it was most likely the last one. */
const AHEAD_MS = 183 * DAY_MS;
/** The most of a text that's looked through: a hint isn't worth more of a Worker's time. */
const MAX_LOOKED = 10_000;

/** A day that something begins on, or ends with, is one a change may have to wait for. "On Friday, January 8" is an evening. */
const WAITS = /^(?:from|until|till|after|starting|as of) $/i;

const SPOKEN = new RegExp(
  String.raw`(?:\b(?<before>(?:[Ff]rom|[Uu]ntil|[Tt]ill|[Bb]efore|[Aa]fter|[Ii]n|[Bb]y|[Ss]tarting|[Aa]s of) ))?(?:\b(?<iso>20\d\d-\d\d-\d\d)\b|\b(?:(?<first>\d{1,2})(?:st|nd|rd|th|\.)? )?(?<month>${MONTHS.join("|")})\b(?: (?<then>\d{1,2})(?:st|nd|rd|th)?\b)?(?:,? (?<year>20\d\d)\b)?)`,
  "gu",
);

/** A day to come, as a text names it. */
export interface ComingDay {
  readonly said: string;
  /** The text says that something begins on it or holds until it, and doesn't only name it. */
  readonly waits: boolean;
}

/**
 * The first day or month still to come that a text names, or the first it says to wait for where there's one; undefined
 * for none. Code and addresses don't count.
 */
export function comingDay(text: string, now: number): ComingDay | undefined {
  let named: ComingDay | undefined;
  const own = text
    .slice(0, MAX_LOOKED)
    .replaceAll(/`[^`\n]*`/gu, " ")
    .replaceAll(/\]\([^)\s]*\)|https?:\/\/\S+/gu, " ");
  for (const { 0: said, groups } of own.matchAll(SPOKEN)) {
    const { iso, before, first, month, then, year } = groups ?? {};
    const day = {
      said: said.slice(before?.length ?? 0),
      waits: before !== undefined && WAITS.test(before),
    };
    if (iso !== undefined) {
      if (Date.parse(iso) > now) {
        if (day.waits) return day;
        named ??= day;
      }
      continue;
    }
    if (month === undefined) continue;
    const date = first ?? then;
    // "May" alone may be the verb.
    if (
      month === "May" &&
      date === undefined &&
      year === undefined &&
      before === undefined
    )
      continue;
    const on = (y: number): number =>
      Date.UTC(y, MONTHS.indexOf(month), Number(date ?? 1));
    const thisYear = new Date(now).getUTCFullYear();
    const at =
      year !== undefined
        ? on(Number(year))
        : on(thisYear) > now
          ? on(thisYear)
          : on(thisYear + 1);
    if (at > now && (year !== undefined || at - now <= AHEAD_MS)) {
      if (day.waits) return day;
      named ??= day;
    }
  }
  return named;
}

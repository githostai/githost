// A stretch of Activity: an hour, a day or a night somebody goes back to (githost/githost#998). They
// say it as people do, a day and an hour on their own clock (`?day=last-night&hour=2`), and the page
// answers at the moments it means (`?from=…&to=…`), so its link opens on the same stretch for
// somebody in another zone, in that reader's time.

import { zoneDays, type ZoneDays } from "@githost/lib/zone-days";
import { currentZone, dateValue, dayHeading } from "../format.ts";

export interface Stretch {
  /** Its first moment, in milliseconds. */
  readonly from: number;
  /** The moment after its last. */
  readonly to: number;
}

export interface Choice {
  readonly value: string;
  readonly text: string;
}

const HOUR = 3_600_000;
/** How far back the feed goes (repo's feed window): the days to choose from. */
export const DAYS = 90;
/** The day that spans two: from yesterday evening to this morning. */
export const LAST_NIGHT = "last-night";

const days = (): ZoneDays => zoneDays(currentZone() ?? "UTC");
/** The day `n` after `day`, both as a date field holds them. */
const dayAfter = (day: string, n: number): string =>
  new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000)
    .toISOString()
    .slice(0, 10);
const atHour = (day: string, hour: number): number | undefined =>
  days().momentOn(day, `${String(hour).padStart(2, "0")}:00:00.000`);

function wholeDay(day: string): Stretch | undefined {
  const from = atHour(day, 0);
  const to = from === undefined ? undefined : atHour(dayAfter(day, 1), 0);
  return from === undefined || to === undefined ? undefined : { from, to };
}

/** The days to choose from, newest first: "Today", "Last night", "Yesterday", "Mon, Dec 21"… */
export function dayChoices(now = Date.now()): Choice[] {
  const today = dateValue(now);
  const named = new Intl.DateTimeFormat("en-US", {
    weekday: "short",
    month: "short",
    day: "numeric",
    timeZone: "UTC",
  });
  return [
    { value: today, text: "Today" },
    { value: LAST_NIGHT, text: "Last night" },
    { value: dayAfter(today, -1), text: "Yesterday" },
    ...Array.from({ length: DAYS - 1 }, (_, i) => {
      const day = dayAfter(today, -2 - i);
      return { value: day, text: named.format(Date.parse(`${day}T00:00:00Z`)) };
    }),
  ];
}

/** "12 AM", "2 AM", "1 PM". */
const hourText = (hour: number): string =>
  `${String(hour % 12 === 0 ? 12 : hour % 12)} ${hour < 12 ? "AM" : "PM"}`;

/** The hours to choose from; the first is the whole of the day chosen. */
export const hourChoices = (): Choice[] => [
  { value: "", text: "Any time" },
  ...Array.from({ length: 24 }, (_, h) => ({
    value: String(h),
    text: hourText(h),
  })),
];

/** The stretch a day and an hour chosen mean on the reader's clock; undefined when they're neither. */
export function chosen(
  day: string,
  hour: string,
  now = Date.now(),
): Stretch | undefined {
  if (hour !== "" && !/^(1?\d|2[0-3])$/.test(hour)) return undefined;
  const today = dateValue(now);
  if (day === LAST_NIGHT && hour === "") {
    const from = atHour(dayAfter(today, -1), 18);
    const to = atHour(today, 6);
    return from === undefined || to === undefined ? undefined : { from, to };
  }
  // Last night's 11 PM was yesterday's, and its 2 AM was today's.
  const on =
    day === LAST_NIGHT
      ? Number(hour) < 12
        ? today
        : dayAfter(today, -1)
      : day;
  if (hour === "") return wholeDay(on);
  const from = atHour(on, Number(hour));
  return from === undefined ? undefined : { from, to: from + HOUR };
}

/** The choices that say a stretch, for the page to keep them chosen. */
export function choiceOf(s: Stretch): { day: string; hour: string } {
  const day = dateValue(s.from);
  for (let h = 0; h < 24; h++)
    if (s.to - s.from === HOUR && atHour(day, h) === s.from)
      return { day, hour: String(h) };
  const night = chosen(LAST_NIGHT, "");
  return night?.from === s.from && night.to === s.to
    ? { day: LAST_NIGHT, hour: "" }
    : { day, hour: "" };
}

/** To the minute where that's exact: "2026-12-23T10:00Z". */
const stamp = (ms: number): string =>
  new Date(ms).toISOString().replace(/(:00)?\.000Z$/, "Z");

/** A page that goes to a time: its path, and the rest of its address, which every step keeps. */
export interface Place {
  readonly path: string;
  readonly keep?: Readonly<Record<string, string>>;
}

/** Everybody's activity, in every repository the reader reads. */
export const EVERYWHERE: Place = { path: "/activity" };

/** `on`'s address, with `more` after what it keeps. */
export function placePath(on: Place, more = ""): string {
  const kept = new URLSearchParams(on.keep).toString();
  const q = [kept, more].filter((part) => part !== "").join("&");
  return on.path + (q === "" ? "" : `?${q}`);
}

export const stretchPath = (s: Stretch, on: Place = EVERYWHERE): string =>
  placePath(on, `from=${stamp(s.from)}&to=${stamp(s.to)}`);

const momentOf = (raw: string | null): number | undefined => {
  if (raw === null || !/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(raw)) return undefined;
  const ms = Date.parse(raw);
  return ms > 0 ? ms : undefined;
};

/** The stretch an address names, or undefined when it names none. */
export function stretchOf(q: URLSearchParams): Stretch | undefined {
  const [from, to] = [momentOf(q.get("from")), momentOf(q.get("to"))];
  return from === undefined || to === undefined || to <= from
    ? undefined
    : { from, to };
}

const isDay = (s: Stretch): boolean => {
  const day = wholeDay(dateValue(s.from));
  return day?.from === s.from && day.to === s.to;
};

/** The stretch as long, just before (-1) or just after (1); a day's is the calendar's next, whatever its length. */
export function beside(s: Stretch, way: -1 | 1): Stretch {
  const day = isDay(s) ? wholeDay(dayAfter(dateValue(s.from), way)) : undefined;
  const by = way * (s.to - s.from);
  return day ?? { from: s.from + by, to: s.to + by };
}

/** What its neighbors are called: "hour", "day", "12 hours", or "stretch" for an odd length. */
export function lengthWord(s: Stretch): string {
  const hours = (s.to - s.from) / HOUR;
  if (hours === 1) return "hour";
  if (isDay(s)) return "day";
  return Number.isInteger(hours) ? `${String(hours)} hours` : "stretch";
}

/** A time of day, its minutes only where there are some ("2 AM", "2:30 AM"). */
const time = (ms: number, zoned: boolean): string =>
  new Intl.DateTimeFormat("en-US", {
    hour: "numeric",
    minute: "2-digit",
    timeZone: currentZone() ?? "UTC",
    ...(zoned ? { timeZoneName: "short" } : {}),
  })
    .format(ms)
    .replace(":00", "");

/** The day a moment fell on, within a sentence: "today", "yesterday", "Dec 20". */
const dayInWords = (ms: number, now: number): string =>
  dayHeading(ms, now).replace(/^(Today|Yesterday)$/, (w) => w.toLowerCase());

/** A moment within a sentence, by the day's name as the heading says it: "yesterday at 3:52 PM". */
export const momentWords = (ms: number, now = Date.now()): string =>
  `${dayInWords(ms, now)} at ${time(ms, false)}`;

/** A stretch as its heading says it, with the zone it's told in: "Today, 2 AM to 3 AM PST"; a day's is its name. */
export function stretchWords(s: Stretch, now = Date.now()): string {
  const day = dayHeading(s.from, now);
  if (isDay(s)) return day;
  const sameDay = dayHeading(s.to - 1, now) === day;
  return `${day}, ${time(s.from, false)} to ${sameDay ? "" : `${dayInWords(s.to - 1, now)}, `}${time(s.to, true)}`;
}

/** Where in time a page's address starts it. */
export interface AtTime {
  /** What it starts at; undefined for the newest. */
  readonly stretch: Stretch | undefined;
  /** One that hasn't come yet: the page shows the newest, and offers the same hours the day before. */
  readonly ahead: Stretch | undefined;
  /** What the day and hour to choose stand at. */
  readonly picked: { readonly day: string; readonly hour: string };
}

/** Where in time an address starts `on`, or, for a day and an hour just chosen, the address to go to. */
export function atTime(
  q: URLSearchParams,
  on: Place,
  now = Date.now(),
): AtTime | { readonly go: string } {
  if (q.has("day")) {
    const hour = q.get("hour") ?? "";
    const s = chosen(q.get("day") ?? "", hour, now);
    // Today at any time is the newest there is.
    const newest =
      s === undefined || (hour === "" && s.from <= now && now < s.to);
    return { go: newest ? placePath(on) : stretchPath(s, on) };
  }
  // A page further on has left where it started.
  const named = q.has("before") ? undefined : stretchOf(q);
  const ahead = named !== undefined && named.from > now ? named : undefined;
  return {
    stretch: ahead === undefined ? named : undefined,
    ahead,
    picked:
      named === undefined ? { day: dateValue(now), hour: "" } : choiceOf(named),
  };
}

/**
 * A page read from a stretch's end, newest first, in two: what happened in it, and what came before. `more`: the page
 * ended before the stretch did.
 */
export function parted<T extends { readonly at: number }>(
  page: readonly T[],
  stretch: Stretch | undefined,
  older: boolean,
): {
  readonly then: T[];
  readonly earlier: T[];
  readonly prior: number | undefined;
  readonly more: boolean;
} {
  const start = stretch?.from ?? 0;
  const earlier = page.filter((e) => e.at < start);
  const prior =
    earlier.length === 0 ? undefined : Math.max(...earlier.map((e) => e.at));
  return {
    then: page.filter((e) => e.at >= start),
    earlier,
    prior,
    more: prior === undefined && older,
  };
}

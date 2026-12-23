// Unasked calls: none: every 15 seconds (a running clock every second), while the page is in front of somebody, its times are written again from what's
// already on the page.
//
// In the browser: every `<time data-f>` (components/Time.astro) written again in the browser's own
// zone, with its hover text. The server writes moments in the zone the request carried, which is
// the browser's own once a page has set the `tz` cookie (rememberZone, below); this covers the renders that
// couldn't know it (a stranger's cached page, which reads relative) and a guess from the address
// that was wrong. lib/format.ts reads the browser's zone here, so it writes what the server would.
import {
  clock,
  dayAndTime,
  dayHeading,
  dayOf,
  longDate,
  moment,
  momentDay,
  relative,
  lasting,
  relativeWords,
  running,
  timeOfDay,
} from "./format.ts";

const write: Record<string, (ms: number) => string> = {
  moment,
  clock,
  time: timeOfDay,
  long: longDate,
  lasting,
  running,
  words: relativeWords,
  date: momentDay,
  day: dayHeading,
  "day-time": dayAndTime,
  relative,
};

/** `el` written in the browser's zone, when it's a `<time data-f>` with a readable `datetime`. */
export function localize(el: HTMLTimeElement): void {
  const ms = Date.parse(el.dateTime);
  const f = write[el.dataset.f ?? ""];
  if (!Number.isFinite(ms) || f === undefined) return;
  const text = f(ms);
  if (el.textContent !== text) el.textContent = text;
  const verb = el.dataset.v;
  const title =
    el.dataset.f === "day"
      ? longDate(ms)
      : verb === undefined
        ? moment(ms)
        : `${verb} ${moment(ms)}`;
  if (el.title !== title) el.title = title;
}

/** The moment a row is at: its first time's. */
const momentIn = (row: Element): number =>
  Date.parse(
    row.querySelector<HTMLTimeElement>("time[data-f=time]")?.dateTime ?? "",
  );

/**
 * Puts the rows of a list by day under the days of the browser's zone. A page made for strangers is made in no zone,
 * so its days are UTC's; a guessed zone's may be wrong too. The list's own rows hold the headings (`data-day`), so one
 * is moved, copied or taken out where the days fall elsewhere, and the rows stay where they are.
 */
export function regroup(root: ParentNode): void {
  const lists = new Set(
    [...root.querySelectorAll("[data-day]")].map((h) => h.parentElement),
  );
  for (const list of lists) {
    if (list === null) continue;
    const headings = [...list.children].filter((c) => c.matches("[data-day]"));
    const [first] = headings;
    if (first === undefined) continue;
    let day: string | undefined;
    for (const row of [...list.children]) {
      if (headings.includes(row)) continue;
      const at = momentIn(row);
      if (!Number.isFinite(at)) continue;
      const above = row.previousElementSibling;
      const under = above !== null && above.matches("[data-day]");
      const starts = dayOf(at) !== day;
      day = dayOf(at);
      if (under && !starts) above.remove();
      if (under || !starts) continue;
      const heading = first.cloneNode(true);
      if (!(heading instanceof Element)) continue;
      const time = heading.querySelector("time");
      if (time !== null) time.dateTime = new Date(at).toISOString();
      row.before(heading);
    }
  }
}

/** Every `<time data-f>` at or under `root`. */
export function localizeAll(root: ParentNode | Element): void {
  if (root instanceof HTMLTimeElement && root.dataset.f !== undefined)
    localize(root);
  for (const el of root.querySelectorAll<HTMLTimeElement>("time[data-f]"))
    localize(el);
}

/** How often an open page's times are written again. */
const AGAIN_MS = 15_000;

/**
 * Every time on the page written as it reads now. One in a part that's read aloud as it changes isn't, by itself: that
 * three minutes became four is no news.
 */
export function writeAgain(page: Document): void {
  for (const el of page.querySelectorAll(
    ":is([aria-live], [role=status], [role=log], [role=alert]) time[data-f]:not([aria-live])",
  ))
    el.setAttribute("aria-live", "off");
  localizeAll(page);
}

/** Keeps `page`'s times true while it stays open, whether or not anything else on it moves. */
export function keepTrue(page: Document): void {
  const again = (): void => {
    if (!page.hidden) writeAgain(page);
  };
  setInterval(again, AGAIN_MS);
  // How long something has run so far counts in seconds, as a clock does.
  setInterval(() => {
    if (page.hidden) return;
    for (const el of page.querySelectorAll<HTMLTimeElement>(
      "time[data-f=running]",
    ))
      localize(el);
  }, 1_000);
  // Back in front of somebody, after its timers slept.
  page.addEventListener("visibilitychange", again);
}

/** The browser's zone in the `tz` cookie (lib/zone.ts reads it), for a year, when it isn't there already. */
export function rememberZone(): void {
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  const cookie = `tz=${encodeURIComponent(zone)}`;
  if (document.cookie.split("; ").includes(cookie)) return;
  const secure = location.protocol === "https:" ? "; secure" : "";
  document.cookie = `${cookie}; path=/; max-age=31536000; samesite=lax${secure}`;
}

/**
 * Says the browser's zone to the person's account when the one it keeps, which the page came with, is another. Not
 * from a page opened out of sight, as a browser does with yesterday's tabs: nobody has said they're here.
 */
export function keepZone(): void {
  const kept = document.querySelector<HTMLMetaElement>(
    'meta[name="githost-zone"]',
  )?.content;
  const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (kept === undefined || kept === zone) return;
  if (document.visibilityState !== "visible") return;
  // One that's lost is said again by the next page they open.
  void fetch("/-/zone", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ zone }),
  }).catch(() => undefined);
}

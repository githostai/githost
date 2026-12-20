/**
 * A row of tabs that doesn't fit (a phone): scroll it so the current tab shows, as near the middle
 * as it can, with a tab's start at the row's visible edge. So the left edge shows a whole tab or
 * none, never the end of a word ("sues" of Issues). Used by UnderlineNav (Layout) and SubNav.
 *
 * `edge` is how much of the start side the row hides under its fade and chevron (0 where it
 * hides none); `clear` is how far in from either side a tab is fully seen. Both in pixels.
 */
export function landOnTab(
  nav: HTMLElement,
  current: HTMLElement,
  { edge, clear }: { edge: number; clear: number },
): number {
  const room = nav.clientWidth;
  const most = nav.scrollWidth - room;
  if (most <= 1) return nav.scrollLeft;
  // Where a tab sits along the row's whole scrolled width, whatever its offset parent is.
  const box =
    nav.getBoundingClientRect().left + nav.clientLeft - nav.scrollLeft;
  const at = (e: Element): number => e.getBoundingClientRect().left - box;
  const tab = current.closest("li") ?? current;
  const from = at(tab);
  const to = from + tab.getBoundingClientRect().width;
  const middle = from - (room - (to - from)) / 2;
  // Where the row may stop: at its start, or with a tab beginning where the fade ends.
  const stops = [
    0,
    ...[...nav.querySelectorAll("li")].map((li) => at(li) - edge),
  ].filter(
    (x) =>
      x >= 0 &&
      x <= most &&
      (x === 0 ? from >= 0 : from >= x + clear) &&
      to <= x + room - (x + room >= nav.scrollWidth - 1 ? 0 : clear),
  );
  const best =
    stops.length > 0
      ? stops.reduce((a, b) =>
          Math.abs(b - middle) < Math.abs(a - middle) ? b : a,
        )
      : Math.min(most, Math.max(0, from - clear));
  nav.scrollLeft = best;
  return nav.scrollLeft;
}

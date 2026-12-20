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
  const list = nav.querySelector("ul");
  if (list !== null) list.style.paddingInlineEnd = "";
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
  // Where the row may stop: at its start, or with a tab beginning where the fade ends. A stop past
  // the row's end pads the list by the difference, so the end shows blank rather than a cut word;
  // at its end the row doesn't fade, so the current tab only has to fit.
  const stops = [
    0,
    ...[...nav.querySelectorAll("li")].map((li) => at(li) - edge),
  ].filter(
    (x) =>
      x >= 0 &&
      (x === 0 ? from >= 0 : from >= x + clear) &&
      to <= x + room - (x >= most - 1 ? 0 : clear),
  );
  // Nearest the middle among the stops inside the row; failing those, the least padding past its end.
  const inside = stops.filter((x) => x <= most);
  const best =
    inside.length > 0
      ? inside.reduce((a, b) =>
          Math.abs(b - middle) < Math.abs(a - middle) ? b : a,
        )
      : stops.length > 0
        ? Math.min(...stops)
        : Math.min(most, Math.max(0, from - clear));
  if (best > most && list !== null)
    list.style.paddingInlineEnd = `${String(best - most)}px`;
  nav.scrollLeft = best;
  return nav.scrollLeft;
}

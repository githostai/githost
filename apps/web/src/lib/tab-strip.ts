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
  // The list is only as wide as the row, its tabs overflowing it, so padding counts toward the
  // scrolled width only once the list is as wide as its tabs.
  if (list !== null) {
    list.style.paddingInlineEnd = "";
    list.style.width = "";
  }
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
  // at its end the row doesn't fade. The current tab is kept clear of the fades where it can be,
  // and only out from under what they hide where it can't.
  const starts = [
    0,
    ...[...nav.querySelectorAll("li")].map((li) => at(li) - edge),
  ];
  const fits = (x: number, inset: number): boolean =>
    x >= 0 &&
    (x === 0 ? from >= 0 : from >= x + inset) &&
    to <= x + room - (x >= most - 1 ? 0 : inset);
  const clearOf = starts.filter((x) => fits(x, clear));
  const stops =
    clearOf.length > 0 ? clearOf : starts.filter((x) => fits(x, edge));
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
  if (best > most && list !== null) {
    list.style.width = "max-content";
    list.style.paddingInlineEnd = `${String(best - most)}px`;
  }
  nav.scrollLeft = best;
  return nav.scrollLeft;
}

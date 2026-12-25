/**
 * A row of tabs that doesn't fit (a phone): scroll it so the current tab shows, as near the middle
 * as it can, with a tab's start at the row's visible edge. So the left edge shows a whole tab or
 * none, never the end of a word ("sues" of Issues).
 *
 * `edge` is how much of the start side the row hides under its fade (0 where it
 * hides none); `clear` is how far in from either side a tab is fully seen. Both in pixels.
 */
function landOnTab(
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

/**
 * Keeps a row's current tab (`aria-current="page"`) in view: as the page opens, and again whenever a tab's width changes
 * (the typeface arrives, a count comes in) or the row's does (a phone is turned), unless the reader has scrolled the row
 * themselves. Marks which sides have more, as `data-more`, for the row's fades. Used by UnderlineNav (Layout) and SubNav.
 *
 * `before` runs ahead of each placing: what takes room beside the row is settled there first.
 */
export function keepCurrent(
  nav: HTMLElement,
  {
    edge,
    clear,
    before = () => undefined,
  }: { edge: number; clear: number; before?: () => void },
): void {
  const current = nav.querySelector<HTMLElement>("[aria-current=page]");
  const mark = (): void => {
    const more = nav.scrollWidth - nav.clientWidth;
    const atStart = nav.scrollLeft <= 1;
    const atEnd = nav.scrollLeft >= more - 1;
    if (more <= 1) delete nav.dataset["more"];
    else nav.dataset["more"] = atStart ? "end" : atEnd ? "start" : "both";
  };
  // The reader's own scroll is told from the browser's, which moves a row back as its tabs or the window change size,
  // and in Safari not always to its new end: only the reader's comes while both sizes are as they were (githost#902).
  const sizes = (): string =>
    `${String(nav.clientWidth)} ${String(nav.scrollWidth)}`;
  let placed = 0;
  let at = "";
  let theirs = false;
  const place = (): void => {
    before();
    // With every tab in view there's nothing scrolled to keep.
    if (nav.scrollWidth - nav.clientWidth <= 1) theirs = false;
    if (!theirs)
      placed =
        current === null
          ? nav.scrollLeft
          : landOnTab(nav, current, { edge, clear });
    at = sizes();
    mark();
  };
  place();
  nav.addEventListener(
    "scroll",
    () => {
      if (sizes() === at && Math.abs(nav.scrollLeft - placed) > 1)
        theirs = true;
      mark();
    },
    { passive: true },
  );
  const widths = new ResizeObserver(place);
  for (const li of nav.querySelectorAll("li")) widths.observe(li);
  widths.observe(nav);
  addEventListener("resize", place);
}

// How this page was opened, for what fills or empties its boxes (lib/box-keep.ts, lib/write-box.ts).

const opened = (): NavigationTimingType | undefined => {
  const [nav] = performance.getEntriesByType("navigation");
  return nav instanceof PerformanceNavigationTiming ? nav.type : undefined;
};

/** Whether this page was opened by going back or forward to it, afresh. One kept in memory says so on `pageshow`. */
export const cameBack = (): boolean => opened() === "back_forward";

/**
 * Whether this page is the answer to a post that was done. Its address goes on saying so: opened
 * again by a reload or by Back, it says nothing of what was sent since.
 */
export const justDone = (): boolean =>
  new URLSearchParams(location.search).has("done") && opened() === "navigate";

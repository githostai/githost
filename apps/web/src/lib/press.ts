// A press whose effect comes later, where nothing on the page can say it's coming: a workflow told to run isn't
// listed until it's queued, a ping isn't until its address answers. The redirect after the press says when it was
// (`since`), and the page keeps itself up to date (components/Follow.astro) until the effect shows, or for as
// long as it's likely to take. Where the page knows by itself that something is moving, it needs none of this.

/** How long a page waits for a press's effect: well past what one takes, and never an open page's whole afternoon. */
export const PRESS_WAIT_MS = 2 * 60_000;

/** What the redirect after a press carries, taken before the press is made. */
export const pressed = (now: number = Date.now()): { since: string } => ({
  since: String(now),
});

/** When the press this page answers was made, while its effect may still be on its way. */
export function pressedAt(
  url: URL,
  now: number = Date.now(),
): number | undefined {
  const said = url.searchParams.get("since") ?? "";
  if (!/^\d{1,15}$/.test(said)) return undefined;
  const at = Number(said);
  return at <= now && now - at < PRESS_WAIT_MS ? at : undefined;
}

/** Whether something dated `at` came of a press at `since`: some dates are kept in whole seconds. */
export const cameOf = (at: number, since: number): boolean =>
  at >= Math.floor(since / 1000) * 1000;

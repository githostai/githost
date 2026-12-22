// In the browser: keeps a page that moves up to date by asking for it again (live-page.ts) until it says
// it's done. A background tab doesn't ask; it catches up as soon as it's looked at. While nothing changes it
// asks less and less often (paceMs), and often again once something does or its reader does something there.
import { LIVE_MS, paceMs, REFUSED_MS, standing, update } from "./live-page";
import { localizeAll } from "./local-times";

/** Keep `[data-live-page][data-live]` current, saying its `data-state` in `[data-live-say]` as it changes. */
export function keepAsking(saying: (state: string) => string): void {
  const page = document.querySelector<HTMLElement>(
    "[data-live-page][data-live]",
  );
  if (page === null) return;
  const state = (): string =>
    page.querySelector<HTMLElement>("[data-state]")?.dataset["state"] ?? "";
  const say = page.querySelector<HTMLElement>("[data-live-say]");
  let timer = 0;
  let asking = false;
  /** When something last changed, or the reader last did something here. */
  let moved = Date.now();
  let due = moved + LIVE_MS;
  const askIn = (wait: number): void => {
    window.clearTimeout(timer);
    due = Date.now() + wait;
    timer = window.setTimeout(() => void ask(), wait);
  };
  const ask = async (): Promise<void> => {
    if (document.hidden || asking) return;
    asking = true;
    let refused = false;
    try {
      const res = await fetch(location.href, {
        credentials: "same-origin",
        headers: { accept: "text/html" },
      });
      const was = state();
      const stood = standing(page);
      const held = document.activeElement;
      const moving = res.ok
        ? update(
            document,
            new DOMParser().parseFromString(await res.text(), "text/html"),
          )
        : null;
      if (moving === null) refused = true;
      else {
        if (standing(page) !== stood) moved = Date.now();
        localizeAll(page);
        // The control that had focus went: focus goes to the page's title.
        if (held instanceof HTMLElement && !held.isConnected) {
          const h1 = document.querySelector<HTMLElement>("h1");
          h1?.setAttribute("tabindex", "-1");
          h1?.focus({ preventScroll: true });
        }
        if (say !== null && state() !== was) say.textContent = saying(state());
        if (!moving) {
          page.removeAttribute("data-live");
          delete page.dataset["asking"];
          return;
        }
      }
    } catch {
      // Offline for a moment: the next ask catches up.
      refused = true;
    } finally {
      asking = false;
    }
    askIn(refused ? REFUSED_MS : paceMs(Date.now() - moved));
  };
  page.dataset["asking"] = "";
  askIn(LIVE_MS);
  // What they do here may be what it's waiting for, such as a code pasted into a terminal.
  const touched = (): void => {
    moved = Date.now();
    if (page.hasAttribute("data-live") && !asking && due - moved > LIVE_MS)
      askIn(LIVE_MS);
  };
  for (const on of ["pointerdown", "keydown"])
    document.addEventListener(on, touched, { capture: true, passive: true });
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !page.hasAttribute("data-live")) return;
    window.clearTimeout(timer);
    moved = Date.now();
    void ask();
  });
}

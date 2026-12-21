// In the browser: keeps a page that moves up to date by asking for it again (live-page.ts) until it says
// it's done. A background tab doesn't ask; it catches up as soon as it's looked at.
import { LIVE_MS, REFUSED_MS, update } from "./live-page";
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
  const ask = async (): Promise<void> => {
    if (document.hidden || asking) return;
    asking = true;
    let wait = LIVE_MS;
    try {
      const res = await fetch(location.href, {
        credentials: "same-origin",
        headers: { accept: "text/html" },
      });
      const was = state();
      const held = document.activeElement;
      const moving = res.ok
        ? update(
            document,
            new DOMParser().parseFromString(await res.text(), "text/html"),
          )
        : null;
      if (moving === null) wait = REFUSED_MS;
      else {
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
      wait = REFUSED_MS;
    } finally {
      asking = false;
    }
    timer = window.setTimeout(() => void ask(), wait);
  };
  page.dataset["asking"] = "";
  timer = window.setTimeout(() => void ask(), LIVE_MS);
  document.addEventListener("visibilitychange", () => {
    if (document.hidden || !page.hasAttribute("data-live")) return;
    window.clearTimeout(timer);
    void ask();
  });
}

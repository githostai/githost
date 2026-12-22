// Asking again by itself, less and less while nothing changes: what an open page asks for comes out of the 20,000
// asks an hour its reader's open pages have (docs/api/rate-limits.md), and a workspace stays open all afternoon.
import { useEffect } from "react";
import { LIVE_MS, paceMs } from "../../lib/live-page";

/** Whether anything changed; or that githost refused, what open pages may ask for in the hour being used up, and for how long. */
export type Looked = boolean | { readonly refusedMs: number };

/**
 * Calls `look` now and then again while `on`, waiting longer the longer it has answered that nothing changed. It's
 * quick again once something does, or its reader presses Enter or the page, a terminal's included: what they run is
 * what changes things, and typing all afternoon isn't. Refused, it waits as long as it was told, whatever they do. A tab nobody sees asks nothing, and
 * asks at once when it's looked at. Keep `look` the same function between renders, or each render begins again.
 */
export function usePaced(look: () => Promise<Looked>, on: boolean): void {
  useEffect(() => {
    if (!on) return;
    let over = false;
    let timer: number | undefined;
    let due = 0;
    let asking = false;
    let moved = Date.now();
    let refusedUntil = 0;
    const wait = (ms: number): void => {
      window.clearTimeout(timer);
      due = Date.now() + ms;
      timer = window.setTimeout(() => void ask(), ms);
    };
    const ask = async (): Promise<void> => {
      if (asking || document.visibilityState !== "visible") return;
      asking = true;
      const looked = await look().catch(() => false);
      asking = false;
      if (over) return;
      if (typeof looked === "object") {
        refusedUntil = Date.now() + looked.refusedMs;
        return wait(looked.refusedMs);
      }
      if (looked) moved = Date.now();
      wait(paceMs(Date.now() - moved));
    };
    const touched = (): void => {
      moved = Date.now();
      if (!asking && moved > refusedUntil && due - moved > LIVE_MS)
        wait(LIVE_MS);
    };
    const seen = (): void => {
      window.clearTimeout(timer);
      if (document.visibilityState !== "visible") return;
      moved = Date.now();
      if (moved < refusedUntil) wait(refusedUntil - moved);
      else void ask();
    };
    const key = (e: KeyboardEvent): void => {
      if (e.key === "Enter") touched();
    };
    void ask();
    // Before anything on the page can keep them to itself, as a terminal does its keys.
    window.addEventListener("keydown", key, true);
    window.addEventListener("pointerdown", touched, true);
    document.addEventListener("visibilitychange", seen);
    return () => {
      over = true;
      window.clearTimeout(timer);
      window.removeEventListener("keydown", key, true);
      window.removeEventListener("pointerdown", touched, true);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [look, on]);
}

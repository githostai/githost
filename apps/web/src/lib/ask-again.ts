// A page waiting for part of githost to answer (pages/-/unanswered.astro, pages/-/unsure.astro) asks for the
// one it stands for in the background, less and less often, and never from a tab nobody's looking at.
import { refusedMs } from "./live-page";

/** Asks for `path`, `wait(n)` ms after the n-th time, until it answers; then `opens`. */
export function askUntilOpen(
  path: string,
  wait: (asked: number) => number,
  opens: () => void,
): void {
  let asked = 0;
  let timer = 0;
  let asking = false;
  let open = false;
  const ask = async (): Promise<void> => {
    if (document.hidden || asking || open) return;
    asking = true;
    let ms = wait(asked++);
    try {
      const res = await fetch(path, { credentials: "same-origin" });
      void res.body?.cancel();
      // Anything but silence, or a limit, is the page asked for, or where it leads now.
      if (res.status !== 503 && res.status !== 429) {
        open = true;
        opens();
        return;
      }
      if (res.status === 429) ms = refusedMs(res.headers.get("retry-after"));
    } catch {
      // Offline: asked again in its turn.
    } finally {
      asking = false;
    }
    next(ms);
  };
  const next = (ms: number): void => {
    window.clearTimeout(timer);
    timer = window.setTimeout(() => void ask(), ms);
  };
  next(wait(asked++));
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden) next(1_000);
  });
}

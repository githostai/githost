// In the browser: a page's `data-live-part`s read again once, when something on it (a job's log) hears that what they
// say has changed. A page that finds out by asking for itself does that in live-ask.ts.
//
// Unasked calls: the page itself, once for each such change; refused or unreachable, again after REFUSED_MS until it
// answers.
import { REFUSED_MS, signedOutSince, update } from "./live-page.ts";
import { localizeAll } from "./local-times.ts";

/** Reads the page and writes its parts; what it returns stops that, as when something newer is about to be read. */
export function readPartsAgain(): () => void {
  let stopped = false;
  let timer = 0;
  const read = async (): Promise<void> => {
    try {
      const res = await fetch(location.href, {
        credentials: "same-origin",
        headers: { accept: "text/html" },
      });
      if (res.ok) {
        const page = new DOMParser().parseFromString(
          await res.text(),
          "text/html",
        );
        if (stopped || signedOutSince(document, page)) return;
        update(document, page);
        localizeAll(document);
        return;
      }
    } catch {
      // Offline for a moment: tried again below.
    }
    if (!stopped) timer = window.setTimeout(() => void read(), REFUSED_MS);
  };
  void read();
  return () => {
    stopped = true;
    window.clearTimeout(timer);
  };
}

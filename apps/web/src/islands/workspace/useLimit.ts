// The month's limit on one's own codespace while its page is open (githost#739). The plan's minutes can run out under
// somebody working there, and that's when they need to push, so the page asks as it goes: seldom, since minutes are
// counted by the hour, and at once when the machine says it's being stopped for the cost limit.
import { useEffect, useState } from "react";
import type { LimitSeen } from "../../lib/limit-words";
import { machineUrl } from "../../lib/machine-view";

/** How often an open page asks: 12 of its reader's pages an hour. */
const ASK_MS = 5 * 60_000;

/** The limit reached, as last heard: `first` is what the page was read with, `stopping` whether the machine says so. */
export function useLimit(
  codespace: string | undefined,
  first: LimitSeen | undefined,
  stopping: boolean,
): LimitSeen | undefined {
  const [limit, setLimit] = useState(first);
  const known = first !== undefined;
  useEffect(() => {
    if (codespace === undefined) return;
    const gone = new AbortController();
    let asked = Date.now();
    const ask = (): void => {
      asked = Date.now();
      void fetch(machineUrl({ codespace }, "limit"), {
        credentials: "same-origin",
        signal: gone.signal,
      })
        .then(async (res) => {
          if (!res.ok) return;
          const { limit: now } = (await res.json()) as {
            readonly limit: LimitSeen | null;
          };
          setLimit(now ?? undefined);
        })
        // Not heard this time: what's shown stays, and it's asked again.
        .catch(() => undefined);
    };
    const due = (): void => {
      if (
        document.visibilityState === "visible" &&
        Date.now() - asked >= ASK_MS
      )
        ask();
    };
    if (stopping && !known) ask();
    const t = window.setInterval(due, ASK_MS);
    document.addEventListener("visibilitychange", due);
    return () => {
      gone.abort();
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", due);
    };
  }, [codespace, stopping, known]);
  return limit;
}

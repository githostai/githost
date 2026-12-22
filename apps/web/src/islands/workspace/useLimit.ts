// The month's limit on one's own codespace while its page is open (githost#739). The plan's minutes can run out under
// somebody working there, and that's when they need to push, so the page asks as it goes: seldom, since minutes are
// counted by the hour, and at once when the machine says it's being stopped for the cost limit. One that's asleep
// offers no Start while a limit holds it, so its page also hears the limit lift: seldom, and as soon as its reader
// comes back to it, since raising the limit takes them somewhere else.
import { useEffect, useRef, useState } from "react";
import type { LimitSeen } from "../../lib/limit-words";
import { machineUrl } from "../../lib/machine-view";

/** How often an open page asks: 12 of its reader's pages an hour. */
const ASK_MS = 5 * 60_000;
/** The least between two asks as its reader goes back and forth, while the limit keeps the codespace asleep. */
const BACK_MS = 2_000;

export interface LimitHeard {
  /** The limit reached, as last heard: at first, what the page was read with. */
  readonly limit: LimitSeen | undefined;
  /** Asked since it was stopping or asleep, githost said no limit is reached: it can start. */
  readonly lifted: boolean;
}

/**
 * `at`: "stopping" as the machine says it's being stopped for the limit, and "asleep" once it isn't running. With no
 * codespace, nothing is asked and what was heard last stays.
 */
export function useLimit(
  codespace: string | undefined,
  first: LimitSeen | undefined,
  at: "up" | "stopping" | "asleep",
): LimitHeard {
  const [heard, setHeard] = useState<LimitHeard>({
    limit: first,
    lifted: false,
  });
  const known = useRef(first !== undefined);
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
          const { limit } = (await res.json()) as {
            readonly limit: LimitSeen | null;
          };
          known.current = limit !== null;
          setHeard({
            limit: limit ?? undefined,
            lifted: limit === null && at !== "up",
          });
        })
        // Not heard this time: what's shown stays, and it's asked again.
        .catch(() => undefined);
    };
    const due = (least: number): void => {
      if (document.visibilityState === "visible" && Date.now() - asked >= least)
        ask();
    };
    const back = (): void => due(at === "asleep" ? BACK_MS : ASK_MS);
    setHeard((h) => (h.lifted ? { ...h, lifted: false } : h));
    if (at !== "up" && !known.current) ask();
    const t = window.setInterval(() => due(ASK_MS), ASK_MS);
    document.addEventListener("visibilitychange", back);
    // A window beside this one leaves it visible throughout.
    window.addEventListener("focus", back);
    return () => {
      gone.abort();
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", back);
      window.removeEventListener("focus", back);
    };
  }, [codespace, at]);
  return heard;
}

// What a person's codespace says after it stopped with nobody asking (program#474): when, and what time its files
// are from, since what was written in between is gone and nothing else would say why. It stays, through sleeps
// and other browsers, until they put it away.
import type { MachineCrash } from "@githost/lib/machine-crash";
import { useEffect, useState, type ReactNode } from "react";
import { machineUrl, type Whose } from "../../lib/machine-view";
import { Ico } from "./Ico.tsx";

/** A time as its reader says it: the hour, and the day too unless it's today. */
function when(at: number, now: Date): string {
  const d = new Date(at);
  const time = d.toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });
  return d.toDateString() === now.toDateString()
    ? time
    : `${time} on ${d.toLocaleDateString([], { month: "long", day: "numeric" })}`;
}

export function CrashLine(props: {
  whose: Whose;
  short: string;
  crashes: readonly MachineCrash[];
  /** How many times it came back since the page opened: each may be from a crash nobody has told the page of. */
  starts: number;
}): ReactNode {
  const { whose, short, starts } = props;
  const [crashes, setCrashes] = useState(props.crashes);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (starts === 0) return;
    const gone = new AbortController();
    void fetch(machineUrl(whose, "crashes"), {
      credentials: "same-origin",
      signal: gone.signal,
    })
      .then(async (res) => {
        if (res.ok) setCrashes((await res.json()) as readonly MachineCrash[]);
      })
      // Not told just now: it's told when the page is next opened.
      .catch(() => undefined);
    return () => gone.abort();
  }, [whose, starts]);
  const last = crashes.at(-1);
  if (last === undefined) return null;
  const now = new Date();
  const putAway = async (): Promise<void> => {
    setFailed(false);
    setCrashes([]);
    const res = await fetch(
      machineUrl(whose, "crashes", { seen: String(last.at) }),
      { method: "POST", credentials: "same-origin" },
    ).catch(() => null);
    if (res?.ok === true) return;
    setCrashes(crashes);
    setFailed(true);
  };
  return (
    <div className="mc-note mc-image">
      <p>
        <b>
          {short} stopped unexpectedly
          {crashes.length > 1
            ? ` ${String(crashes.length)} times, last`
            : ""}{" "}
          at {when(last.at, now)}.
        </b>{" "}
        {last.savedAt === null
          ? "It hadn't been saved yet, so it started afresh, and what was in it is gone."
          : `Its files are as they were at ${when(last.savedAt, now)}. What was written to them after that is gone.`}
        {failed && " That wasn't put away. Try again."}
      </p>
      <button
        type="button"
        className="mc-x"
        aria-label="Put this away"
        onClick={() => void putAway()}
      >
        <Ico name="x" />
      </button>
    </div>
  );
}

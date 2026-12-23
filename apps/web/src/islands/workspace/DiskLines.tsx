// What a person's codespace says of its disk. After it stopped with nobody asking (program#474): when, and what time
// its files are from, since what was written in between is gone and nothing else would say why. That stays, through
// sleeps and other browsers, until they put it away. And while its disk can't be saved (githost/githost#882): when its
// files were last saved, and that pushing keeps what's newer. That goes with the next good save.
//
// Asked each minute while the page shows, as well as when the page sees it come back: one that crashes is running
// again within seconds, and the page may only have seen its terminal end.
import type { MachineCrash } from "@githost/lib/machine-crash";
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import { useEffect, useState, type ReactNode } from "react";
import { clockWords } from "../../lib/clock-words";
import { machineUrl, type Whose } from "../../lib/machine-view";
import { unsavedWords } from "../../lib/unsaved-words";
import { Ico } from "./Ico.tsx";

const LOOK_MS = 60_000;

interface Disk {
  readonly crashes: readonly MachineCrash[];
  /** Null: it can be saved. */
  readonly unsaved: MachineUnsaved | null;
}

export function DiskLines(props: {
  whose: Whose;
  short: string;
  /** As the page opened. */
  disk: Disk;
  up: boolean;
  /** How many times it came back since the page opened: each may be from a crash nobody has told the page of. */
  starts: number;
}): ReactNode {
  const { whose, short, up, starts } = props;
  const [{ crashes, unsaved }, setDisk] = useState(props.disk);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const gone = new AbortController();
    const look = async (): Promise<void> => {
      if (document.visibilityState !== "visible") return;
      // Not told just now: the next look is.
      const said = await fetch(machineUrl(whose, "disk"), {
        credentials: "same-origin",
        signal: gone.signal,
      })
        .then(async (res) => (res.ok ? ((await res.json()) as Disk) : null))
        .catch(() => null);
      if (said !== null) setDisk(said);
    };
    if (starts > 0) void look();
    const timer = setInterval(() => void look(), LOOK_MS);
    return () => {
      clearInterval(timer);
      gone.abort();
    };
  }, [whose, starts]);
  return (
    <>
      <CrashLine
        whose={whose}
        short={short}
        crashes={crashes}
        failed={failed}
        onCrashes={(left, didFail) => {
          setDisk((d) => ({ ...d, crashes: left }));
          setFailed(didFail);
        }}
      />
      {up && unsaved !== null && (
        <UnsavedLine short={short} unsaved={unsaved} />
      )}
    </>
  );
}

function UnsavedLine({
  short,
  unsaved,
}: {
  short: string;
  unsaved: MachineUnsaved;
}): ReactNode {
  const { title, then } = unsavedWords(unsaved, short, (at) =>
    clockWords(at, new Date()),
  );
  return (
    <div className="mc-note mc-image">
      <p>
        <b>{title}</b> {then}
      </p>
    </div>
  );
}

function CrashLine({
  whose,
  short,
  crashes,
  failed,
  onCrashes,
}: {
  whose: Whose;
  short: string;
  crashes: readonly MachineCrash[];
  /** Putting it away didn't work. */
  failed: boolean;
  onCrashes: (left: readonly MachineCrash[], failed: boolean) => void;
}): ReactNode {
  const last = crashes.at(-1);
  if (last === undefined) return null;
  const now = new Date();
  const putAway = async (): Promise<void> => {
    onCrashes([], false);
    const res = await fetch(
      machineUrl(whose, "crashes", { seen: String(last.at) }),
      { method: "POST", credentials: "same-origin" },
    ).catch(() => null);
    if (res?.ok === true) return;
    onCrashes(crashes, true);
  };
  return (
    <div className="mc-note mc-image">
      <p>
        <b>
          {short} stopped unexpectedly
          {crashes.length > 1
            ? ` ${String(crashes.length)} times, last`
            : ""}{" "}
          at {clockWords(last.at, now)}.
        </b>{" "}
        {last.savedAt === null
          ? "It hadn't been saved yet, so it started afresh, and what was in it is gone."
          : `Its files are as they were at ${clockWords(last.savedAt, now)}. What was written to them after that is gone.`}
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

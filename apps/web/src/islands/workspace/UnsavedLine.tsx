// What a person's codespace says while its disk can't be saved (githost/githost#882): when its files were last saved,
// and that pushing keeps what's newer. Looked at each minute while the page shows, and gone with the next good save.
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import { useEffect, useState, type ReactNode } from "react";
import { clockWords } from "../../lib/clock-words";
import { machineUrl, type Whose } from "../../lib/machine-view";
import { unsavedWords } from "../../lib/unsaved-words";

const LOOK_MS = 60_000;

export function UnsavedLine(props: {
  whose: Whose;
  short: string;
  unsaved: MachineUnsaved | null;
}): ReactNode {
  const { whose, short } = props;
  const [unsaved, setUnsaved] = useState(props.unsaved);
  useEffect(() => {
    const gone = new AbortController();
    const look = async (): Promise<void> => {
      if (document.visibilityState !== "visible") return;
      // Not told just now: the next look is.
      const res = await fetch(machineUrl(whose, "unsaved"), {
        credentials: "same-origin",
        signal: gone.signal,
      }).catch(() => null);
      if (res?.ok !== true) return;
      const said = (await res.json()) as {
        readonly unsaved: MachineUnsaved | null;
      };
      setUnsaved(said.unsaved);
    };
    const timer = setInterval(() => void look(), LOOK_MS);
    return () => {
      clearInterval(timer);
      gone.abort();
    };
  }, [whose]);
  if (unsaved === null) return null;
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

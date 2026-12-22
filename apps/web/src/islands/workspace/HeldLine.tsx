// What an agent was in the middle of when its codespace's person stopped it waits for them (program#474, 1558):
// opening the codespace isn't starting the agent. So they look first, and here they let it go on or end its session.
// It stays until one of the two is chosen, as an agent that waits with nobody told looks broken.
import { useState, type ReactNode } from "react";
import { machineUrl, type AgentThere } from "../../lib/machine-view";

/** Lines shown before the rest are only counted: each is a row taken from the files. */
const SHOWN = 3;

function One({
  codespace,
  short,
  agent,
  onDone,
}: {
  codespace: string;
  short: string;
  agent: AgentThere;
  /** It was taken: who's there is asked again. */
  onDone: () => void;
}): ReactNode {
  const [going, setGoing] = useState<"go-on" | "end" | undefined>();
  const [failed, setFailed] = useState<string | undefined>();
  const press = async (what: "go-on" | "end"): Promise<void> => {
    setGoing(what);
    setFailed(undefined);
    const res = await fetch(
      machineUrl({ codespace }, what, { session: agent.session }),
      { method: "POST", credentials: "same-origin" },
    ).catch(() => null);
    if (res?.ok === true) {
      // Its buttons stay off until the list says it isn't held any more, and the line goes with that.
      onDone();
      return;
    }
    const said = (await res?.json().catch(() => null)) as {
      message?: string;
    } | null;
    setGoing(undefined);
    setFailed(said?.message ?? "githost didn't answer");
  };
  return (
    <div className="mc-note mc-down">
      <p>
        <b>
          {agent.name} was in the middle of something when you stopped {short},
          and waits.
        </b>
        {failed !== undefined &&
          ` That didn't work: ${failed.replace(/\.$/, "")}.`}
      </p>
      <button
        type="button"
        className="btn btn-sm btn-primary"
        disabled={going !== undefined}
        onClick={() => void press("go-on")}
      >
        {going === "go-on" ? "Going on…" : "Let it go on"}
        <span className="sr-only"> ({agent.name})</span>
      </button>
      <button
        type="button"
        className="btn btn-sm"
        disabled={going !== undefined}
        onClick={() => void press("end")}
      >
        {going === "end" ? "Ending…" : "End its session"}
        <span className="sr-only"> ({agent.name})</span>
      </button>
    </div>
  );
}

export function HeldLine({
  codespace,
  short,
  held,
  onDone,
}: {
  codespace: string;
  /** What the codespace is called. */
  short: string;
  /** Those that wait; in an agent's place, that one alone. */
  held: readonly AgentThere[];
  onDone: () => void;
}): ReactNode {
  const more = held.length - SHOWN;
  return (
    <>
      {held.slice(0, SHOWN).map((a) => (
        <One
          key={a.session}
          codespace={codespace}
          short={short}
          agent={a}
          onDone={onDone}
        />
      ))}
      {more > 0 && (
        <p className="mc-note">
          {more === 1 ? "1 more waits" : `${String(more)} more wait`} too, and
          can go on from {more === 1 ? "its" : "their"} own place.
        </p>
      )}
    </>
  );
}

// What an agent was in the middle of when its codespace's person stopped it waits for them (program#474, 1558):
// opening the codespace isn't starting the agent. So they look first, and here they let it go on or end its session.
// It stays until one of the two is chosen, as an agent that waits with nobody told looks broken.
import { useState, type ReactNode } from "react";
import { machineUrl, type AgentThere } from "../../lib/machine-view";

/** Agents with a row before the rest are only counted: each row is taken from the files. */
const SHOWN = 3;

/** One agent's two choices, after the words that say it waits (`children`). */
function Choice({
  codespace,
  agent,
  onDone,
  children,
}: {
  codespace: string;
  agent: AgentThere;
  /** It was taken: who's there is asked again. */
  onDone: () => void;
  children: ReactNode;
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
    <div className="mc-choice">
      <p>
        <b>{children}</b>
      </p>
      <button
        type="button"
        className="btn btn-sm"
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
      {failed !== undefined && (
        <p className="mc-choice-failed" role="alert">
          That didn't work: {failed.replace(/\.$/, "")}.
        </p>
      )}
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
  const [first] = held;
  if (first === undefined) return null;
  const several = held.length > 1;
  const more = held.length - SHOWN;
  return (
    <div className="mc-note mc-held">
      {several && (
        <p>
          <b>
            {held.length} agents were in the middle of something when you
            stopped {short}, and wait.
          </b>
        </p>
      )}
      <div className={several ? "mc-choices" : undefined}>
        {held.slice(0, SHOWN).map((a) => (
          <Choice
            key={a.session}
            codespace={codespace}
            agent={a}
            onDone={onDone}
          >
            {several
              ? a.name
              : `${a.name} was in the middle of something when you stopped ${short}, and waits.`}
          </Choice>
        ))}
      </div>
      {more > 0 && (
        <p>
          The other {more === 1 ? "one is" : `${String(more)} are`} in{" "}
          {more === 1 ? "its own place" : "their own places"}, from the top of
          the page.
        </p>
      )}
    </div>
  );
}

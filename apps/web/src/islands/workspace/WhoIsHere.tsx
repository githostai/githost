// Who's at work in a person's own codespace (program#474, 1521): each agent by its face and name, along the top. An
// agent there works in a folder of its own, so pressing one opens its place, in the same codespace.
import { useEffect, useState, type ReactNode } from "react";
import {
  machineUrl,
  placeInCodespace,
  type AgentThere,
} from "../../lib/machine-view";

const LOOK_MS = 30_000;

export function WhoIsHere(props: {
  codespace: string;
  agents: readonly AgentThere[];
  /** Times it has come back since the page opened: who's there is asked at once. */
  starts: number;
}): ReactNode {
  const { codespace, starts } = props;
  const [agents, setAgents] = useState(props.agents);
  useEffect(() => {
    const gone = new AbortController();
    const look = (): void => {
      if (document.visibilityState !== "visible") return;
      void fetch(machineUrl({ codespace }, "agents"), {
        credentials: "same-origin",
        signal: gone.signal,
      })
        .then(async (res) => {
          if (res.ok) setAgents((await res.json()) as readonly AgentThere[]);
        })
        // Not heard this time: what's shown stays, and it's asked again.
        .catch(() => undefined);
    };
    if (starts > 0) look();
    const t = window.setInterval(look, LOOK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      gone.abort();
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", look);
    };
  }, [codespace, starts]);
  if (agents.length === 0) return null;
  return (
    <ul className="mc-who" aria-label="At work here">
      {agents.map((a) => (
        <li key={a.session}>
          <a
            href={placeInCodespace(codespace, a.login)}
            className={a.awake ? undefined : "asleep"}
          >
            <span
              className="mark critter square"
              style={{ "--size": "20px" } as React.CSSProperties}
              aria-hidden="true"
              dangerouslySetInnerHTML={{ __html: a.mark.day + a.mark.night }}
            />
            {a.name}
            {!a.awake && <span className="mc-who-s"> asleep</span>}
          </a>
        </li>
      ))}
    </ul>
  );
}

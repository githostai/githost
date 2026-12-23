// Who's at work in a person's own codespace (program#474, 1521): each agent by its face and name, along the top. An
// agent there works in a folder of its own, so pressing one opens its place, in the same codespace.
import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  machineUrl,
  placeInCodespace,
  type AgentThere,
} from "../../lib/machine-view";
import { howItIs } from "../../lib/workspace/doing";
import { Ico } from "./Ico.tsx";

const LOOK_MS = 30_000;

/**
 * Who's at work in the codespace, asked again while the page is looked at, and at once when it goes down or comes
 * back (`turns`). `undefined`: an agent's own machine, where nothing is asked.
 */
export function useWhoIsHere(
  codespace: string | undefined,
  first: readonly AgentThere[],
  turns: string,
  /** The agent whose place this is, by its session: how githost says it is, is asked for with the rest. */
  as: string | undefined,
): { readonly agents: readonly AgentThere[]; readonly look: () => void } {
  const [agents, setAgents] = useState(first);
  const [asked, setAsked] = useState(0);
  const place = agents.find((a) => a.session === as)?.login;
  const arrived = useRef(`${turns} 0`);
  useEffect(() => {
    if (codespace === undefined) return;
    const gone = new AbortController();
    const look = (): void => {
      if (document.visibilityState !== "visible") return;
      void fetch(
        machineUrl(
          { codespace },
          "agents",
          place === undefined ? {} : { place },
        ),
        {
          credentials: "same-origin",
          signal: gone.signal,
        },
      )
        .then(async (res) => {
          if (res.ok) setAgents((await res.json()) as readonly AgentThere[]);
        })
        // Not heard this time: what's shown stays, and it's asked again.
        .catch(() => undefined);
    };
    if (arrived.current !== `${turns} ${String(asked)}`) look();
    arrived.current = "";
    const t = window.setInterval(look, LOOK_MS);
    document.addEventListener("visibilitychange", look);
    return () => {
      gone.abort();
      window.clearInterval(t);
      document.removeEventListener("visibilitychange", look);
    };
  }, [codespace, turns, asked, place]);
  return { agents, look: useCallback(() => setAsked((n) => n + 1), []) };
}

export function WhoIsHere(props: {
  codespace: string;
  agents: readonly AgentThere[];
  /** Whether the codespace runs: nobody is awake in one that doesn't, whatever was last heard. */
  up: boolean;
  /** Those with a command still going between their turns, by login. */
  running: readonly string[];
  /** In an agent's place, its session: the others are listed. */
  except?: string | undefined;
}): ReactNode {
  const { codespace, agents } = props;
  const listed = agents.filter((a) => a.session !== props.except);
  if (listed.length === 0) return null;
  return (
    <ul
      className={props.except === undefined ? "mc-who" : "mc-who mc-others"}
      aria-label={
        props.except === undefined ? "Agents here" : "Other agents here"
      }
    >
      {listed.map((a) => {
        const { words, yours } = howItIs(
          a,
          props.up,
          props.running.includes(a.login),
        );
        return (
          <li key={a.session}>
            <a
              href={placeInCodespace(codespace, a.login)}
              className={words === "asleep" ? "asleep" : undefined}
            >
              <span
                className="mark critter square"
                style={{ "--size": "20px" } as React.CSSProperties}
                aria-hidden="true"
                dangerouslySetInnerHTML={{ __html: a.mark.day + a.mark.night }}
              />
              <span className="mc-who-n">{a.name}</span>{" "}
              {yours ? (
                // As Home and the Agents list mark it (StateLabel's `asking`).
                <span className="state state-sm label-attention">
                  <Ico name="comment" />
                  {words}
                </span>
              ) : (
                <span className="mc-who-s">{words}</span>
              )}
            </a>
          </li>
        );
      })}
    </ul>
  );
}

// A person's terminals on an agent's machine, and the agent's own session, for islands/Machine.tsx. They're the
// machine's (githostd's terminals.rs): they go on when the page closes and are here when it's opened again, so the
// tabs are the machine's own list. One shows at a time, on one socket, and another is joined as its tab is
// pressed: joining draws its whole screen. islands/TerminalView.tsx is the terminal itself.
import { useState, type ReactNode } from "react";
import { ICONS, type IconName } from "../components/icons";
import { machineUrl } from "../lib/machine-view";
import TerminalView, { type TerminalHere } from "./TerminalView.tsx";

interface Props {
  agent: string;
  short: string;
  /** On the page now, filling it or beside the files. */
  shown: boolean;
  full: boolean;
  onFill: () => void;
  onBeside: () => void;
}

function Ico({ name }: { name: IconName }): ReactNode {
  return (
    <svg
      className="octicon"
      viewBox="0 0 16 16"
      width="16"
      height="16"
      fill="currentColor"
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: ICONS[name] }}
    />
  );
}

/** The one showing: what was asked for, and a number of its own, since `new` is asked for more than once. */
interface Asked {
  readonly n: number;
  readonly join: string;
  readonly take: boolean;
}

export default function MachineShell({
  agent,
  short,
  shown,
  full,
  onFill,
  onBeside,
}: Props): ReactNode {
  const [asked, setAsked] = useState<Asked>({ n: 0, join: "", take: false });
  const [here, setHere] = useState<string | null>(null);
  const [list, setList] = useState<readonly TerminalHere[]>([]);
  const own = list.filter((t) => t.agent !== true);
  const session = list.find((t) => t.agent === true);
  const inSession =
    asked.join === "agent" || (here !== null && here === session?.id);
  const open = (join: string, take: boolean): void => {
    setHere(null);
    setAsked((a) => ({ n: a.n + 1, join, take }));
  };
  return (
    <section
      className={`mc-term${full ? " full" : ""}`}
      aria-label={`Terminals on ${short}'s machine`}
      aria-describedby="mc-term-as"
    >
      <div className="mc-term-h">
        <div className="mc-term-tabs" role="group" aria-label="Which terminal">
          <button
            type="button"
            aria-pressed={inSession}
            onClick={() => {
              if (!inSession) open(session?.id ?? "agent", false);
            }}
          >
            {short}'s session
          </button>
          {own.map((t, i) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={!inSession && t.id === here}
              title={t.title}
              onClick={() => {
                if (t.id !== here) open(t.id, false);
              }}
            >
              Terminal {i + 1}
            </button>
          ))}
        </div>
        <button
          type="button"
          className="mc-ico"
          aria-label="Another terminal"
          title="Another terminal"
          onClick={() => open("new", true)}
        >
          <Ico name="plus" />
        </button>
        <button
          type="button"
          className="mc-ico"
          aria-label={full ? "Back beside the files" : "Fill the page"}
          title={full ? "Back beside the files" : "Fill the page"}
          onClick={full ? onBeside : onFill}
        >
          <Ico name={full ? "screen-normal" : "screen-full"} />
        </button>
      </div>
      <p className="mc-term-as" id="mc-term-as">
        {inSession
          ? `This is ${short} at work. What you type is its next turn, and closing this leaves it running.`
          : `Commands here act as ${short}, with its keys and secrets. They go on when you close this page.`}
      </p>
      <TerminalView
        key={asked.n}
        url={machineUrl(agent, "shell")}
        join={asked.join}
        place={`${short}'s machine`}
        shown={shown}
        take={asked.take}
        typeWords={
          inSession ? `Type in ${short}'s session` : "Type in the terminal"
        }
        typingWords={
          inSession
            ? `Esc interrupts ${short}.`
            : "Every key goes to the terminal."
        }
        onHere={setHere}
        onList={setList}
        onEnded={() => {
          setList((l) => l.filter((t) => t.id !== here));
          setHere(null);
        }}
      />
    </section>
  );
}

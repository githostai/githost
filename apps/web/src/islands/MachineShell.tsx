// Shells of a person's own in an agent's machine (program#394, journey 1), for islands/Machine.tsx: a tab for
// each, and islands/TerminalView.tsx for the terminal itself.
import { useState, type ReactNode } from "react";
import { ICONS, type IconName } from "../components/icons";
import { machineUrl } from "../lib/machine-view";
import TerminalView from "./TerminalView.tsx";

interface Props {
  agent: string;
  short: string;
  /** Filling the page, or beside the files. */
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

export default function MachineShell({
  agent,
  short,
  full,
  onFill,
  onBeside,
}: Props): ReactNode {
  const [shells, setShells] = useState<readonly number[]>([1]);
  const [current, setCurrent] = useState(1);
  const [size, setSize] = useState("");
  return (
    <section
      className={`mc-term${full ? " full" : ""}`}
      aria-label={`Shell in ${short}'s codespace`}
      aria-describedby="mc-term-as"
    >
      <div className="mc-term-h">
        {shells.length > 1 ? (
          <div className="mc-term-tabs" role="tablist" aria-label="Shells">
            {shells.map((n) => (
              <button
                key={n}
                type="button"
                role="tab"
                aria-selected={n === current}
                onClick={() => setCurrent(n)}
              >
                Shell {n}
              </button>
            ))}
          </div>
        ) : (
          <span className="mc-term-t mono">{short}</span>
        )}
        <span className="mc-term-size mono">{size}</span>
        <span className="mc-term-sp" />
        <button
          type="button"
          className="mc-ico"
          aria-label="Another shell"
          title="Another shell"
          onClick={() => {
            const n = Math.max(...shells) + 1;
            setShells([...shells, n]);
            setCurrent(n);
          }}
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
        Commands here act as {short}, with its keys and secrets.
      </p>
      {shells.map((n) => (
        <TerminalView
          key={n}
          url={machineUrl(agent, "shell")}
          place={`${short}'s codespace`}
          shown={n === current}
          full={full}
          onSize={(cols, rows) => {
            if (n === current) setSize(`${String(cols)} × ${String(rows)}`);
          }}
        />
      ))}
      <p className="mc-term-f">
        Keys go to the shell. <kbd>F6</kbd> moves you out to the page; a screen
        reader hears new output as it comes.
      </p>
    </section>
  );
}

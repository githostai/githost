// One codespace's terminal on the page of them all (pages/codespaces/terminals.astro, program#474): the
// terminal githost-runner runs in, titled so, which is where Claude's sign-in opens, or else the person's first.
// It's TerminalView, so the sign-in link opens in one press where it wraps, and pasting the code back works.
//
// A tab nobody looks at lets its terminals go after a minute, and joins them again when it's looked at, so an
// open page doesn't keep a codespace awake. One that's starting is joined as it comes up: TerminalView keeps
// trying, more slowly each time.
import { useEffect, useState, type ReactNode } from "react";
import TerminalView, { type TerminalHere } from "./TerminalView";

interface Props {
  /** The socket's address: `/-/machine/shell?codespace=<name>`. */
  url: string;
  /** Its name as the page shows it. */
  place: string;
}

/** How long a hidden tab holds its terminals. */
const LET_GO_MS = 60_000;

/** The title githostd gives a terminal while githost-runner runs in it (machine_door.rs). */
const RUNNER_TITLE = "githost-runner";

export default function CodespaceTerminal({ url, place }: Props): ReactNode {
  /** Which to join: "" for the first, until the list names the one githost-runner runs in. */
  const [join, setJoin] = useState("");
  const [here, setHere] = useState<string | undefined>(undefined);
  const [held, setHeld] = useState(true);

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const seen = () => {
      clearTimeout(timer);
      if (document.visibilityState === "visible") setHeld(true);
      else timer = setTimeout(() => setHeld(false), LET_GO_MS);
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", seen);
    };
  }, []);

  const onList = (all: readonly TerminalHere[]) => {
    const front = all.find((t) => t.title === RUNNER_TITLE);
    if (front !== undefined && front.id !== here) setJoin(front.id);
  };

  // Nobody sees this while it lasts: looking at the tab again joins it.
  if (!held) return null;
  return (
    <TerminalView
      key={join}
      url={url}
      join={join}
      place={place}
      shown
      take={false}
      end={false}
      typeWords="Type here"
      typingWords={`Typing in ${place}`}
      onHere={setHere}
      onList={onList}
      onEnded={() => undefined}
    />
  );
}

// A person's terminals on an agent's machine, and the agent's own session, for islands/Machine.tsx. They're the
// machine's (githostd's terminals.rs): they go on when the page closes and are here when it's opened again, so the
// tabs are the machine's own list. One shows at a time, on one socket, and another is joined as its tab is
// pressed: joining draws its whole screen. islands/TerminalView.tsx is the terminal itself.
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ICONS, type IconName } from "../components/icons";
import {
  isOwn,
  isPersons,
  machineUrl,
  placeOf,
  RUNNER_TITLE,
  whoseKey,
  type Whose,
} from "../lib/machine-view";
import { dropTerminal, keepTerminal } from "../lib/workspace/unsaved";
import TerminalView, {
  type Reach,
  type TerminalHere,
} from "./TerminalView.tsx";

interface Props {
  whose: Whose;
  short: string;
  /** Whether the machine can be reached. Back from a stop, it has none of its terminals, so this is drawn anew (Workspace's `starts`). */
  reach: Reach;
  /** They asked for a terminal. Until then, or a press here, none is opened: opening one is on the agent's record. */
  wants: boolean;
  login: string;
  /** The terminal that was in front before a reload, to join again while it's still there. */
  wasOn?: string | undefined;
  /** On the page now, filling it or beside the files. */
  shown: boolean;
  full: boolean;
  /** The command the agent is writing or running, while somebody follows it. */
  run?: AgentRun | undefined;
  /** The agent has a question open for its person in its session. */
  asking?: boolean | undefined;
  /** Counts the times the page asked for the agent's session in front: each brings it there. */
  toSession?: number | undefined;
  /** A key asked for the terminal: it takes the keyboard as soon as it can, and `onTook` says it has. */
  takeKeys?: boolean | undefined;
  onTook?: (() => void) | undefined;
  /** Whether the agent's session is what's in front. */
  onSession?: ((inFront: boolean) => void) | undefined;
  onFill: () => void;
  onBeside: () => void;
  /** What's listening in the machine, as links to open it (workspace/Running.tsx). */
  running?: ReactNode;
  /** An address of the machine's own was pressed in a terminal. */
  onLocal?: ((port: number) => void) | undefined;
}

/** The agent's command, as a tab of its own: it reads as the agent's, with its face, and is never a shell. */
export interface AgentRun {
  /** Its step: a new one is chosen for the person, unless they're typing in a terminal of theirs. */
  readonly id: string;
  readonly face: ReactNode;
  readonly view: ReactNode;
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
  whose,
  short,
  reach,
  wants,
  login,
  wasOn,
  shown,
  full,
  run,
  asking = false,
  toSession = 0,
  takeKeys = false,
  onTook,
  onSession,
  onFill,
  onBeside,
  running,
  onLocal,
}: Props): ReactNode {
  // In a codespace, an agent is stepped into by its session, since others may work there too.
  const itsOwn = whose.as === undefined ? "agent" : `agent:${whose.as}`;
  // An agent's place in a codespace opens on its session: that's what somebody came to see. A folder it left has none.
  const itsSession = !isPersons(whose);
  const first: Asked = {
    n: 0,
    join: whose.as === undefined || !itsSession ? "" : itsOwn,
    take: false,
  };
  const [asked, setAsked] = useState<Asked>(
    wasOn === undefined ? first : { n: 1, join: wasOn, take: false },
  );
  const [here, setHere] = useState<string | null>(null);
  const [list, setList] = useState<readonly TerminalHere[]>([]);
  /** Ending the one showing: asked about first, since what runs in it stops too. */
  const [end, setEnd] = useState<"no" | "asking" | "yes">("no");
  const ender = useRef<HTMLButtonElement>(null);
  /** The agent's command is what shows, in place of a terminal. */
  const [onRun, setOnRun] = useState(false);
  /** Its newest command hasn't been looked at. */
  const [unseen, setUnseen] = useState(false);
  /** They chose a terminal: it stays in front until they press the command's tab. */
  const chose = useRef(wasOn !== undefined);
  /** The terminal in front takes what's typed: said of an answer only while it's so. */
  const [joined, setJoined] = useState(false);
  const box = useRef<HTMLElement>(null);
  const tabs = useRef<HTMLDivElement>(null);
  const kept = whoseKey(whose);
  useEffect(() => {
    if (here !== null)
      keepTerminal(sessionStorage, kept, login, { id: here, full });
  }, [here, full, kept, login]);
  const runId = run?.id;
  useEffect(() => {
    if (runId === undefined) {
      setOnRun(false);
      setUnseen(false);
      return;
    }
    // Somebody typing in a terminal, or who went to one, keeps it: the command waits as a tab with a dot.
    const typing =
      document.activeElement !== null &&
      box.current?.querySelector(".xterm")?.contains(document.activeElement) ===
        true;
    if (typing || chose.current) setUnseen(true);
    else setOnRun(true);
  }, [runId]);
  // A codespace's terminals are the person's own and each agent's, and this shows only those of whose place it is.
  const ofPlace = list.filter(
    (t) => whose.codespace === undefined || (t.as ?? undefined) === whose.as,
  );
  const own = ofPlace.filter((t) => t.agent !== true);
  const session = ofPlace.find((t) => t.agent === true);
  const inSession =
    asked.join === itsOwn || (here !== null && here === session?.id);
  const open = (join: string, take: boolean): void => {
    chose.current = true;
    setOnRun(false);
    setHere(null);
    setEnd("no");
    setAsked((a) => ({ n: a.n + 1, join, take }));
  };
  // The one in front has its whole name on show, where the row is wider than its place, as on a phone. Only the row
  // moves: scrollIntoView would move the page too.
  useEffect(() => {
    const row = tabs.current;
    const front = row?.querySelector<HTMLElement>('[aria-pressed="true"]');
    if (row === null || front === null || front === undefined) return;
    const at = row.getBoundingClientRect();
    const its = front.getBoundingClientRect();
    if (its.left < at.left) row.scrollLeft -= at.left - its.left;
    else if (its.right > at.right) row.scrollLeft += its.right - at.right;
  }, [here, onRun, inSession, own.length, runId, shown]);
  /** Nobody has asked for a terminal yet. */
  const idle = !wants && asked.n === 0;
  const inFront = shown && !onRun && inSession;
  useEffect(() => {
    onSession?.(inFront);
  }, [onSession, inFront]);
  const toIt = useRef(() => {});
  toIt.current = () => {
    chose.current = true;
    if (inSession) setOnRun(false);
    else open(session?.id ?? itsOwn, false);
  };
  useEffect(() => {
    if (toSession > 0) toIt.current();
  }, [toSession]);
  const opener = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!takeKeys || !shown) return;
    if (onRun) {
      // The agent's command is in front: the terminal comes forward, and takes the keyboard once it has.
      chose.current = true;
      setOnRun(false);
    } else if (idle) {
      // None is open, and opening one is on the agent's record: the button that says so is as far as a key goes.
      opener.current?.focus();
      onTook?.();
    }
  }, [takeKeys, shown, onRun, idle, onTook]);
  return (
    <section
      ref={box}
      className={`mc-term${full ? " full" : ""}`}
      aria-label={`Terminals on ${placeOf(whose, short)}`}
      aria-describedby="mc-term-as"
    >
      <div className="mc-term-h">
        <div
          ref={tabs}
          className="mc-term-tabs"
          role="group"
          aria-label="Which terminal"
        >
          {run !== undefined && (
            <button
              type="button"
              className="mc-term-run"
              aria-pressed={onRun}
              onClick={() => {
                chose.current = false;
                setOnRun(true);
                setUnseen(false);
              }}
            >
              {run.face}
              {short}'s command
              {unseen && !onRun && (
                <span className="ws-dot" title="Not looked at yet">
                  <span className="sr-only">, not looked at yet</span>
                </span>
              )}
            </button>
          )}
          {/* An agent's own session is a terminal in its place, and never among a person's own. */}
          {itsSession && (
            <button
              type="button"
              aria-pressed={!onRun && inSession}
              onClick={() => {
                chose.current = true;
                if (onRun && inSession) setOnRun(false);
                else if (!inSession) open(session?.id ?? itsOwn, false);
              }}
            >
              {short}'s session
              {asking && (
                <span
                  className="ws-dot choose"
                  title="It waits for your answer"
                >
                  <span className="sr-only">, waits for your answer</span>
                </span>
              )}
            </button>
          )}
          {own.map((t, i) => (
            <button
              key={t.id}
              type="button"
              aria-pressed={!onRun && !inSession && t.id === here}
              title={t.title}
              onClick={() => {
                chose.current = true;
                if (t.id !== here) open(t.id, false);
                else setOnRun(false);
              }}
            >
              {t.title === RUNNER_TITLE ? RUNNER_TITLE : `Terminal ${i + 1}`}
            </button>
          ))}
        </div>
        {running}
        {/* title alone names an icon button: with aria-label too, it's read twice. */}
        <button
          type="button"
          className="mc-ico"
          title="Another terminal"
          onClick={() => open("new", true)}
        >
          <Ico name="plus" />
        </button>
        {!inSession && here !== null && (
          <button
            ref={ender}
            type="button"
            className="mc-ico"
            title="End this terminal"
            onClick={() => setEnd("asking")}
          >
            <Ico name="trash" />
          </button>
        )}
        <button
          type="button"
          className="mc-ico"
          title={full ? "Back beside the files" : "Fill the page"}
          onClick={full ? onBeside : onFill}
        >
          <Ico name={full ? "screen-normal" : "screen-full"} />
        </button>
      </div>
      {onRun && run !== undefined && (
        <div className="mc-term-runs">{run.view}</div>
      )}
      <p
        className="mc-term-as"
        id="mc-term-as"
        hidden={onRun && run !== undefined}
      >
        {inSession && asking
          ? joined
            ? `${short} waits for your answer to its question here. What you press now answers it, so read it first.`
            : `${short} waits for your answer to its question.`
          : inSession
            ? joined
              ? `This is ${short}'s own session. What you type is its next message, and closing this doesn't stop it.`
              : `This is ${short}'s own session.`
            : isOwn(whose)
              ? "Commands here run in your codespace. They go on when you close this page."
              : !itsSession
                ? `Commands here run as you, in the folder ${short} left. They go on when you close this page.`
                : `Commands here act as ${short}, with its keys and secrets. They go on when you close this page.`}
      </p>
      {end === "asking" && (
        <div className="mc-said" role="group" aria-label="End this terminal">
          <p>End this terminal? What's running in it stops.</p>
          <button
            type="button"
            className="btn btn-sm btn-danger"
            autoFocus
            onClick={() => setEnd("yes")}
          >
            End it
          </button>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => {
              setEnd("no");
              ender.current?.focus();
            }}
          >
            Keep it
          </button>
        </div>
      )}
      {idle ? (
        <div
          className="mc-shellbox"
          hidden={!shown || (onRun && run !== undefined)}
        >
          <div className="mc-xterm">
            <button
              ref={opener}
              type="button"
              data-opens-terminal
              className="btn btn-sm"
              onClick={() => open("", true)}
            >
              Open a terminal
            </button>
            <p className="mc-idle">
              {short}'s page will say that you opened its shell.
            </p>
          </div>
        </div>
      ) : (
        <TerminalView
          key={asked.n}
          url={machineUrl(whose, "shell")}
          join={asked.join}
          place={placeOf(whose, short)}
          reach={reach}
          shown={shown && !(onRun && run !== undefined)}
          take={asked.take}
          wanted={takeKeys}
          onTook={onTook}
          end={end === "yes"}
          typeWords={
            inSession
              ? asking
                ? `Answer ${short}`
                : `Type in ${short}'s session`
              : "Type in the terminal"
          }
          typingWords={
            inSession
              ? asking
                ? "Esc says no."
                : `Esc interrupts ${short}.`
              : "Every key goes to the terminal."
          }
          onLocal={onLocal}
          onHere={setHere}
          onList={setList}
          onJoined={setJoined}
          onEnded={() => {
            dropTerminal(sessionStorage, kept);
            // The one from before the reload has gone, such as with its machine's sleep: as on arriving, then.
            if (here === null && asked.n === 1 && asked.join === wasOn) {
              chose.current = false;
              setAsked(first);
              return;
            }
            const rest = list.filter((t) => t.id !== here);
            setList(rest);
            setHere(null);
            // Ended from here, so the next of theirs shows. One that ended by itself stays, to be read.
            const next = own.find((t) => t.id !== here);
            if (end === "yes" && next !== undefined) open(next.id, false);
          }}
        />
      )}
    </section>
  );
}

// What's listening in the machine, beside its terminals (program#489, #474): each app a command started, named as
// people know it (`node vite`, lib/machine.ts portsCall). Where this githost serves apps, it opens in a tab of its own
// at its private address. Where it doesn't, pressing it says how to forward it with `gh`, with the command to copy.
// On a person's own computer it says where it's running and how to open it there: whoever looks may be at it, or on
// their phone. `gh codespace` doesn't reach one (404), so it isn't offered. It opens for its person alone.
// An app that stopped as its agent went to sleep stays here, marked stopped, until it runs again or the agent's next stop:
// pressing it says so, and Start it again writes to the agent in the person's name, which wakes it (1621).
// A command its agent left running that was stopped at its limit is marked the same way until the agent is woken. It has
// no Start it again: run as it was, it would be stopped the same way (1728).
// It asks `/-/machine/ports` by itself (`auto=1`, nobody in it), less and less while nothing changes, and only
// while the page is in front (usePaced.ts). An agent's app in a walled session isn't seen by the
// machine, so it isn't here, and nothing says so (program#474, 1407 to 1411).
import {
  type ReactNode,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";
import { duration } from "../../lib/format";
import { refusedMs } from "../../lib/live-page";
import {
  machineUrl,
  type MachineMemory,
  type MachinePort,
  type MachinePorts,
  type StoppedApp,
  type StoppedCommand,
  type Whose,
} from "../../lib/machine-view";
import { VERSION_HEADER } from "../../lib/newer";
import { heardVersion } from "../../lib/renew";
import { newSendId } from "../../lib/sent.ts";
import { reason } from "./machine-calls.ts";
import { usePaced, type Looked } from "./usePaced.ts";

/** The memory the door told of, or null where it told of none. */
function memoryOf(v: unknown): MachineMemory | null {
  const field = (o: unknown, k: string): unknown =>
    typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined;
  const total = field(v, "total");
  const left = field(v, "left");
  if (typeof total !== "number" || typeof left !== "number") return null;
  const most = field(v, "most");
  const agent = field(most, "agent");
  const program = field(most, "program");
  const used = field(most, "used");
  return {
    total,
    left,
    most:
      typeof program === "string" && typeof used === "number"
        ? { agent: typeof agent === "string" ? agent : null, program, used }
        : null,
  };
}

/** The door's answer, read once at this boundary: anything not shaped as `MachinePorts` is nothing listening. */
function portsOf(v: unknown): MachinePorts {
  const field = (o: unknown, k: string): unknown =>
    typeof o === "object" && o !== null ? Reflect.get(o, k) : undefined;
  const list = field(v, "ports");
  const codespace = field(v, "codespace");
  const ports = (Array.isArray(list) ? list : []).flatMap(
    (p: unknown): MachinePort[] => {
      const port = field(p, "port");
      const program = field(p, "program");
      const since = field(p, "since");
      const address = field(p, "address");
      const agent = field(p, "agent");
      return typeof port === "number"
        ? [
            {
              port,
              program: typeof program === "string" ? program : null,
              since: typeof since === "number" ? since : null,
              agent: typeof agent === "string" ? agent : null,
              address: typeof address === "string" ? address : null,
            },
          ]
        : [];
    },
  );
  const gone = field(v, "stopped");
  const stopped = (Array.isArray(gone) ? gone : []).flatMap(
    (a: unknown): StoppedApp[] => {
      const port = field(a, "port");
      const program = field(a, "program");
      const agent = field(a, "agent");
      return typeof port === "number" &&
        typeof program === "string" &&
        typeof agent === "string"
        ? [{ port, program, agent, crashed: field(a, "crashed") === true }]
        : [];
    },
  );
  const cut = field(v, "commands");
  const commands = (Array.isArray(cut) ? cut : []).flatMap(
    (c: unknown): StoppedCommand[] => {
      const command = field(c, "command");
      const started = field(c, "started");
      const ended = field(c, "stopped");
      const agent = field(c, "agent");
      return typeof started === "number" &&
        typeof ended === "number" &&
        typeof agent === "string"
        ? [
            {
              command: typeof command === "string" ? command : null,
              started,
              stopped: ended,
              agent,
            },
          ]
        : [];
    },
  );
  const going = field(v, "running");
  const running = (Array.isArray(going) ? going : []).flatMap(
    (r: unknown): MachinePorts["running"] => {
      const agent = field(r, "agent");
      return typeof agent === "string" ? [{ agent }] : [];
    },
  );
  const computer = field(v, "computer");
  return {
    ports,
    stopped,
    commands,
    running,
    codespace: typeof codespace === "string" ? codespace : "",
    computer: typeof computer === "string" ? computer : null,
    memory: memoryOf(field(v, "memory")),
  };
}

/** Asking an agent for a picture of an app it runs, by putting the question in the box that writes to it. */
export interface ShowApp {
  /** The agent, as the page says it. */
  readonly short: string;
  readonly ask: () => void;
}

/** The machine's own address pressed in a terminal, and which press it was: the same one again asks again. */
export interface PortPressed {
  readonly port: number;
  readonly n: number;
}

/** An app that runs here, to be shown beside the files (AppView.tsx). */
export interface AppHere {
  readonly port: number;
  /** Undefined for one the machine can't name, or hasn't told of yet. */
  readonly program: string | undefined;
  /** What `gh` calls the codespace. */
  readonly codespace: string;
}

/** How to see an app in a browser of one's own: the command that brings it to their computer, to copy. */
export function Forward({
  port,
  codespace,
  lead,
}: {
  port: number;
  codespace: string;
  lead?: ReactNode;
}): ReactNode {
  const [copied, setCopied] = useState(false);
  const command = `gh codespace ports forward ${String(port)}:${String(port)} -c ${codespace}`;
  return (
    <>
      <p>
        {lead}
        To see it in your browser, forward it to your own computer with{" "}
        <code>gh</code>, then open{" "}
        <span className="mono">localhost:{String(port)}</span>.
      </p>
      <div className="ws-fwd-cmd">
        <code>{command}</code>
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            void navigator.clipboard.writeText(command).then(
              () => setCopied(true),
              () => setCopied(false),
            );
          }}
        >
          {copied ? "Copied" : "Copy"}
        </button>
      </div>
    </>
  );
}

const keyOf = (a: StoppedApp): string => `${a.agent} ${String(a.port)}`;

const keyOfCommand = (c: StoppedCommand): string =>
  `${c.agent} ${String(c.started)} ${c.command ?? ""}`;

/** A command that was stopped at its limit: how long it ran, and that its agent waits for a word. */
function Cut({
  command: c,
  own,
}: {
  command: StoppedCommand;
  /** On a person's own computer, where one goes on for longer while there's room for another agent. */
  own: boolean;
}): ReactNode {
  const short = c.agent.split("/").at(-1) ?? c.agent;
  return (
    <div className="ws-fwd">
      <p>
        {c.command === null ? (
          `A command ${short} left running`
        ) : (
          <code className="ws-cut">{c.command}</code>
        )}{" "}
        was stopped when {short} went to sleep. It had run for{" "}
        {duration((c.stopped - c.started) * 1000)}.{" "}
        {own
          ? "After two hours, a command an agent leaves running is stopped if another agent could need the room."
          : "Two hours is the longest a command may run after its agent has finished."}
      </p>
      <p>
        <a href={`/agents/${c.agent}`}>Write to {short}</a> and it goes on.
      </p>
    </div>
  );
}

/** An app that stopped: why, and the press that asks its agent for it. Pressed once, it says so until the app is back. */
function Again({
  app,
  held,
  asked,
  onAsked,
}: {
  app: StoppedApp;
  /** Its agent waits since its person stopped it: written to, it goes on with everything, and not only the app. */
  held: boolean;
  /** What githost said once it was sent: that it was, and what keeps the agent from reading it now, if anything does. */
  asked: string | undefined;
  onAsked: (words: string) => void;
}): ReactNode {
  const [asking, setAsking] = useState(false);
  const [failed, setFailed] = useState<string>();
  // Asked again after no answer, it's asked once (lib/sent.ts).
  const [sentId] = useState(newSendId);
  const short = app.agent.split("/").at(-1) ?? app.agent;
  const what = `${app.program} ${String(app.port)}`;
  const ask = async (): Promise<void> => {
    setAsking(true);
    setFailed(undefined);
    const why = app.crashed
      ? "It stopped when your last session did."
      : "It stopped when you went to sleep.";
    const res = await fetch(machineUrl({ agent: app.agent }, "tell"), {
      method: "POST",
      credentials: "same-origin",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        text: `Please start your app on port ${String(app.port)} again (${app.program}). ${why}`,
        sentId,
      }),
    }).catch(() => null);
    setAsking(false);
    if (res?.ok === true)
      onAsked(((await res.json()) as { done: string }).done);
    else
      setFailed(
        res === null
          ? "Not sent: githost couldn't be reached."
          : await reason(res),
      );
  };
  return (
    <div className="ws-fwd">
      <p>
        {app.crashed
          ? `${what} stopped.`
          : `${what} stopped when ${short} went to sleep.`}
      </p>
      {asked !== undefined ? (
        <p>
          {asked} <a href={`/agents/${app.agent}`}>See how it goes</a>
        </p>
      ) : (
        <button
          type="button"
          className="btn btn-sm"
          disabled={asking}
          onClick={() => void ask()}
        >
          {asking
            ? "Asking…"
            : held
              ? `Start it again, and ${short} goes on`
              : "Start it again"}
        </button>
      )}
      {failed !== undefined && <p role="alert">{failed}</p>}
    </div>
  );
}

export function Running({
  whose,
  its,
  held,
  showApp,
  pressed,
  showing,
  hides,
  onShow,
  onStarted,
  onMemory,
  onRunning,
}: {
  whose: Whose;
  /** The agent whose place this is, by login. */
  its: string | undefined;
  /** The agents here, by login, that wait since their person stopped them. */
  held: readonly string[];
  showApp: ShowApp | undefined;
  pressed: PortPressed | undefined;
  /** The port of the app shown beside the files, if one is. */
  showing: number | undefined;
  /** The one a press on its button puts away: none where one thing shows at a time, since a press goes to it. */
  hides: number | undefined;
  /**
   * Shows one there, or puts it away, which `stays` never does: it was asked for by its address. Undefined where it
   * can't be shown: then its box says how else to see it.
   */
  onShow: ((app: AppHere, stays?: boolean) => void) | undefined;
  /** When the program behind the app shown started: another time, and it was started again. */
  onStarted: (since: number) => void;
  /** Its memory as of each look, null while there's room. Keep it the same function between renders. */
  onMemory: (memory: MachineMemory | null) => void;
  /** The agents between turns with a command still going, by login. */
  onRunning: (agents: readonly string[]) => void;
}): ReactNode {
  const [seen, setSeen] = useState<MachinePorts>({
    ports: [],
    stopped: [],
    commands: [],
    running: [],
    codespace: "",
    computer: null,
    memory: null,
  });
  /** The port whose way to forward is open, or the command that was stopped, by `keyOfCommand`. */
  const [open, setOpen] = useState<number | string>();
  /** Those whose agents were asked to start them again, by `keyOf`, and what githost said of it. */
  const [asked, setAsked] = useState<ReadonlyMap<string, string>>(new Map());
  const last = useRef("");
  const look = useCallback(async (): Promise<Looked> => {
    // Asked again shortly; a machine waking or a dropped connection says so elsewhere.
    const res = await fetch(machineUrl(whose, "ports", { auto: "1" })).catch(
      () => null,
    );
    if (res?.status === 429)
      return { refusedMs: refusedMs(res.headers.get("retry-after")) };
    if (res?.ok !== true) return false;
    heardVersion(res.headers.get(VERSION_HEADER));
    const { memory, ...rest } = portsOf(await res.json());
    onMemory(memory);
    // Memory moves all the time, so it isn't a change that has the page ask more often.
    const next: MachinePorts = { ...rest, memory: null };
    const said = JSON.stringify(next);
    if (said === last.current) return false;
    last.current = said;
    setSeen(next);
    onRunning(next.running.map((r) => r.agent));
    // Back, or no longer offered: it can be asked for afresh the next time it stops.
    const still = new Set(next.stopped.map(keyOf));
    setAsked((had) => new Map([...had].filter(([k]) => still.has(k))));
    return true;
  }, [whose, onMemory, onRunning]);
  usePaced(look, true);
  const started =
    seen.ports.find((p) => p.port === showing)?.since ?? undefined;
  useEffect(() => {
    if (started !== undefined) onStarted(started);
  }, [started, onStarted]);
  // On a person's own computer it opens there, in a browser of theirs.
  const shows = seen.computer === null ? onShow : undefined;
  const now = useRef({ seen, shows });
  now.current = { seen, shows };
  useEffect(() => {
    if (pressed === undefined) return;
    const { seen: known, shows: show } = now.current;
    const at = known.ports.find((p) => p.port === pressed.port);
    if (typeof at?.address === "string")
      window.open(at.address, "_blank", "noopener,noreferrer");
    else if (
      show !== undefined &&
      !known.stopped.some((a) => a.port === pressed.port)
    )
      show(
        {
          port: pressed.port,
          program: at?.program ?? undefined,
          codespace: known.codespace,
        },
        true,
      );
    else setOpen(pressed.port);
  }, [pressed]);

  // Only what the machine can name: an app somebody started here runs as them, so its program is known. A port with
  // none is the machine's own (its ssh, githostd), or on a walk's host, the host's; listed, it read as "an app 22".
  const apps = seen.ports.flatMap((p) =>
    p.program === null ? [] : [{ ...p, program: p.program }],
  );
  const gone = seen.stopped.find((a) => a.port === open);
  // Pressed in a terminal, its address opens the same as its button here. One the machine hasn't told of yet, or can't
  // name, still has a way to be seen.
  const forwarding =
    apps.find((p) => p.port === open && p.address === null) ??
    (pressed !== undefined && pressed.port === open && gone === undefined
      ? { port: pressed.port }
      : undefined);
  const cut = seen.commands.find((c) => keyOfCommand(c) === open);
  return (
    <div
      className="ws-running"
      role="status"
      onKeyDown={(e) => {
        if (e.key === "Escape" && open !== undefined) {
          e.stopPropagation();
          setOpen(undefined);
        }
      }}
    >
      {apps.map((p) => {
        const what = p.program;
        const words = (
          <>
            <span>{hides === p.port ? "Hide" : "Open"}</span>
            {/* In its agent's own place that goes without saying. */}
            {p.agent !== null && p.agent !== its && (
              <span>{p.agent.split("/").at(-1)}'s</span>
            )}
            <span className="ws-app-what">{what}</span>
            <span className="ws-app-port">{String(p.port)}</span>
          </>
        );
        return p.address === null ? (
          <button
            key={p.port}
            type="button"
            className="ws-app"
            aria-expanded={
              shows === undefined ? open === p.port : hides === p.port
            }
            title={
              shows === undefined
                ? `How to open port ${String(p.port)} in your browser`
                : `Show ${what} on port ${String(p.port)} beside your files`
            }
            onClick={() => {
              if (shows === undefined)
                setOpen((was) => (was === p.port ? undefined : p.port));
              else
                shows({
                  port: p.port,
                  program: what,
                  codespace: seen.codespace,
                });
            }}
          >
            {words}
          </button>
        ) : (
          <a
            key={p.port}
            className="ws-app"
            href={p.address}
            target="_blank"
            rel="noopener noreferrer"
            title={`Open ${what} on port ${String(p.port)}, in a new tab`}
          >
            <span className="sr-only">Open </span>
            {words}
            <span aria-hidden="true"> ↗</span>
          </a>
        );
      })}
      {seen.stopped.map((a) => (
        <button
          key={keyOf(a)}
          type="button"
          className="ws-app ws-app-gone"
          aria-expanded={open === a.port}
          onClick={() =>
            setOpen((was) => (was === a.port ? undefined : a.port))
          }
        >
          <span className="ws-app-what">{a.program}</span>
          <span className="ws-app-port">{String(a.port)}</span>
          <span>stopped</span>
        </button>
      ))}
      {seen.commands.map((c) => {
        const key = keyOfCommand(c);
        return (
          <button
            key={key}
            type="button"
            className="ws-app ws-app-gone"
            aria-expanded={open === key}
            onClick={() => setOpen((was) => (was === key ? undefined : key))}
          >
            {c.command === null ? (
              <span className="ws-app-what">a command</span>
            ) : (
              <span className="ws-app-what ws-app-cmd">{c.command}</span>
            )}
            <span>stopped</span>
          </button>
        );
      })}
      {cut !== undefined && <Cut command={cut} own={seen.computer !== null} />}
      {gone !== undefined && (
        <Again
          key={keyOf(gone)}
          app={gone}
          held={held.includes(gone.agent)}
          asked={asked.get(keyOf(gone))}
          onAsked={(words) =>
            setAsked((had) => new Map(had).set(keyOf(gone), words))
          }
        />
      )}
      {forwarding !== undefined && seen.computer !== null && (
        <div className="ws-fwd">
          <p>
            It's running on{" "}
            {seen.computer === "" ? "your own computer" : seen.computer}. In a
            browser there, open{" "}
            <a
              className="mono"
              href={`http://localhost:${String(forwarding.port)}`}
              target="_blank"
              rel="noreferrer"
            >
              localhost:{String(forwarding.port)}
            </a>
            .
          </p>
        </div>
      )}
      {forwarding !== undefined && seen.computer === null && (
        <div className="ws-fwd">
          {/* First, as on a phone it's the way that works: nobody runs gh there. */}
          {showApp !== undefined && (
            <button
              type="button"
              className="btn btn-sm ws-show"
              onClick={() => {
                setOpen(undefined);
                showApp.ask();
              }}
            >
              Ask {showApp.short} to show you…
            </button>
          )}
          <Forward
            port={forwarding.port}
            codespace={seen.codespace}
            lead={
              showApp !== undefined && (
                <b className="ws-on-computer">On a computer: </b>
              )
            }
          />
        </div>
      )}
    </div>
  );
}

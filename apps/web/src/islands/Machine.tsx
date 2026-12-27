// An agent's machine, in the page (program#394;
// docs/contributing/runners.md): its folder as a tree, what changed in it lately, a file read (Markdown rendered,
// an image shown, a log that tails), files put in and taken out, and shells of the person's own. The page
// (pages/agents/[...name]/codespace.astro) only places it; from arriving on, every call is the page's own
// to `/-/machine/<op>` (lib/machine.ts says what each answers), same origin. `gh codespace`
// reaches it too; on githost's own pages a codespace is one that a person made.
// The shell is islands/MachineShell.tsx, loaded only once someone opens one.
import type { ImageAsked } from "@githost/lib/devcontainer";
import type { MachineCrash } from "@githost/lib/machine-crash";
import type { MachineUnsaved } from "@githost/lib/machine-unsaved";
import { MACHINE_FINISH_MS } from "@githost/lib/machine-state";
import {
  Fragment,
  useCallback,
  useEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  agentPath,
  repoPath,
  treePath,
  ownCodespacePath,
  runnersPath,
  sessionsPath,
} from "../lib/format";
import {
  type Limited,
  type LimitSeen,
  type LimitWords,
  limitWords,
  reachedWhileOpen,
} from "../lib/limit-words";
import type * as Session from "@githost/auth/session";
import { heldOnWords, heldView } from "@githost/lib/held-words";
import {
  type AgentThere,
  answeredBy,
  type Computer,
  folderOf,
  isOwn,
  isPersons,
  limitedAtOf,
  limitLookMs,
  machineUrl,
  type MachineChange,
  type MachineListing,
  type MachineMemory,
  type MachineRefusal,
  placeInCodespace,
  placeOf,
  type StandIn,
  refusalOf,
  splitPath,
  type Whose,
  type SaidBefore,
} from "../lib/machine-view";
import { stillLittle } from "../lib/memory-words";
import { notLive, paceMs, refusedMs } from "../lib/live-page";
import { Ago } from "./Ago.tsx";
import { ENDING, useFollowing } from "./Following.tsx";
import { Ico } from "./workspace/Ico.tsx";
import { HistoryLine } from "./workspace/HistoryLine.tsx";
import StandingIn from "./workspace/Starting.tsx";
import { DiskLines } from "./workspace/DiskLines.tsx";
import { MemoryLine } from "./workspace/MemoryLine.tsx";
import { HeldLine } from "./workspace/HeldLine.tsx";
import { useLimit } from "./workspace/useLimit.ts";
import { howItIs } from "../lib/workspace/doing";
import { useWhoIsHere, WhoIsHere } from "./workspace/WhoIsHere.tsx";
import type { LeftThere } from "../lib/folder-words.ts";
import { ImageLine } from "./workspace/ImageLine.tsx";
import { useSeen } from "./workspace/useSeen.ts";
import Workspace, { type WorkspaceHandle } from "./workspace/Workspace.tsx";

interface Props {
  /** The agent, `owner/name`. */
  whose: Whose;
  /** Who's looking. What they type and haven't saved is kept under their name. */
  login: string;
  /** Its name alone, as the page says it. */
  short: string;
  /** Its page, or where a person came from to make their codespace. */
  back: string;
  /** What `back` is, as "Back to …" says it, where it isn't the agent or the list of codespaces. */
  backTo?: string | undefined;
  /** Its mark, drawn for day and night (lib/critters). */
  mark: { day: string; night: string };
  /** A commit goes out from here as this person: their own codespace, never an agent's machine. */
  pushes?: boolean | undefined;
  /** One's own codespace: its repository, `owner/name`. */
  repo?: string | undefined;
  /** A codespace of one's own that isn't running: its files from its repository, shown while it starts. */
  standIn?: StandIn | undefined;
  /** One's own codespace whose person's access to its repository ended: it says so, and nothing is asked of it. */
  ended?: boolean | undefined;
  /** One's own codespace that's stopped until they start it: since when, and what did that. */
  locked?:
    | { readonly at: number; readonly why: "signed-out" }
    | { readonly at: number; readonly why: "token"; readonly token: string }
    | undefined;
  /** What one's own codespace was asked to run on and isn't (islands/workspace/ImageLine.tsx). */
  imageMissing?: ImageAsked | undefined;
  /** One's own codespace: the limit its account had reached as the page was read. */
  limited?: LimitSeen | undefined;
  /** The times one's own codespace stopped with nobody asking, that they haven't put away. */
  crashes?: readonly MachineCrash[] | undefined;
  /** One's own codespace has never been up: it was just made. */
  unused?: boolean | undefined;
  /** Their own codespace's disk can't be saved now; null: it can. */
  unsaved?: MachineUnsaved | null | undefined;
  /** Who's at work in one's own codespace, on its page and in each one's place there. */
  agents?: readonly AgentThere[] | undefined;
  /** In an agent's place there: what its person and it last said to each other. */
  before?: SaidBefore | undefined;
  /** In an agent's place in a codespace of one's own (`whose.as`): what the codespace is called. */
  codespaceName?: string | undefined;
  /** In the folder an agent left there (`isLeft`): what's known of it. */
  left?: Left | undefined;
}

/** An agent's folder with no session of its in the codespace, as githost last looked. */
interface Left {
  readonly login: string;
  /** One that's neither can be started there again, and goes on from its folder. */
  readonly ended: "retired" | "revoked" | undefined;
  /** Its last start failed. */
  readonly failed: boolean;
  readonly there: LeftThere;
  /** Where in the codespace's settings the folder can be deleted. */
  readonly settings: string;
}

/** The files in no repository, the newest by name: each opens, and Files has them all. */
const LooseLine = (p: {
  loose: NonNullable<LeftThere["loose"]>;
  onOpen: (path: string) => void;
}): ReactNode => {
  const { files, named, whole } = p.loose;
  return (
    <p>
      {whole ? "" : "At least "}
      {files === 1
        ? "1 file is in no repository, so it's saved nowhere else"
        : `${String(files)} files are in no repository, so they're saved nowhere else`}
      {named.length > 0 && ": "}
      {named.map((path, i) => (
        <Fragment key={path}>
          {i > 0 && ", "}
          <button
            type="button"
            className="btn-link"
            onClick={() => p.onOpen(path)}
          >
            {path}
          </button>
        </Fragment>
      ))}
      {files > named.length && named.length > 0
        ? `, and ${String(files - named.length)} more in Files.`
        : "."}
    </p>
  );
};

/** A limit reached for the month, on one's own codespace whose page is open. */
const LimitNote = ({
  words,
  asleep,
}: {
  words: LimitWords;
  /** It went to sleep under them: what they were typing is still here. */
  asleep: boolean;
}): ReactNode => (
  <p className="mc-note mc-limit">
    {words.line} {asleep && "What you typed here is kept. "}
    {words.who}
    {words.link !== null && <a href={words.link.href}>{words.link.text}</a>}
  </p>
);

/** Whether a refusal means the machine is down: an own codespace that is answers as if it weren't there. */
const isDown = (whose: Whose, r: MachineRefusal): boolean =>
  r.kind === "asleep" ||
  (whose.agent === undefined &&
    (r.kind === "not-yours" || r.kind === "didnt-start"));

/** How an agent is said to be while its session runs. */
const AT_WORK: ReadonlySet<string> = new Set(["working", "resting"]);

/** The machine as read on arriving: its folder and what changed in the last hour. */
interface Opened {
  readonly folder: MachineListing;
  readonly lately: readonly MachineChange[];
  readonly now: number;
  /** When the month's machine time is, or will be, used up (limitedAtOf). */
  readonly limitedAt: number | null;
  /** The computer of its person's it's on; undefined on a machine of githost's. */
  readonly computer: Computer | undefined;
}

/** How far opening it has come. */
type Arrival =
  | { readonly kind: "arriving" }
  | { readonly kind: "open"; readonly opened: Opened }
  | { readonly kind: "refused"; readonly refusal: MachineRefusal }
  | { readonly kind: "waking"; readonly since: number }
  /** Up, with its repository on its way to it. */
  | { readonly kind: "cloning"; readonly since: number };

/**
 * Why nothing answers in an agent's place in a codespace that's up: the agent hasn't started there yet, and what it
 * waits for. Undefined where that isn't why.
 */
async function notStarted(
  whose: Whose,
  codespaceName: string | undefined,
): Promise<MachineRefusal | undefined> {
  if (whose.as === undefined) return undefined;
  const res = await fetch(
    machineUrl({ codespace: whose.codespace }, "agents"),
    {
      credentials: "same-origin",
    },
  ).catch(() => null);
  if (res?.ok !== true) return undefined;
  const agents = (await res.json()) as readonly AgentThere[];
  const it = agents.find((a) => a.session === whose.as);
  if (it?.state !== "starting") return undefined;
  return {
    kind: "starting",
    held:
      it.needs === null
        ? undefined
        : {
            on: "codespace",
            reason: it.needs === "room" ? "full" : it.needs,
            mine: true,
            machine: {
              name: whose.codespace,
              displayName: codespaceName ?? whose.codespace,
            },
          },
    atATime: it.atATime ?? undefined,
  };
}

/** Where an answer leaves it. */
const arrivedAt = (r: MachineRefusal | Opened | "cloning"): Arrival =>
  r === "cloning"
    ? { kind: "cloning", since: Date.now() }
    : "folder" in r
      ? { kind: "open", opened: r }
      : { kind: "refused", refusal: r };

/**
 * The way out of a codespace's page, which fills the window and often opened in a tab of its own, where the browser's Back
 * leads nowhere: an arrow, with where it goes beside it where there's room, or `always`.
 */
function WayBack(props: {
  readonly href: string;
  /** Where it leads, for whoever hears it: "your codespaces". */
  readonly to: string;
  /** Beside the arrow; undefined for the arrow alone. */
  readonly says: string | undefined;
  readonly always?: boolean;
}): React.ReactNode {
  return (
    <a
      className={props.always === true ? "mc-out always" : "mc-out"}
      href={props.href}
      aria-label={`Back to ${props.to}`}
      title={`Back to ${props.to}`}
    >
      <Ico name="arrow-left" />
      {props.says !== undefined && (
        <span className="mc-out-n">{props.says}</span>
      )}
    </a>
  );
}

/**
 * Arriving: the folder's own listing (which records the arrival on the agent's stream), then what changed
 * lately. A machine that isn't running says why, and an asleep agent's can be woken: its machine comes up,
 * the agent stays asleep, which takes about a minute.
 */
export default function Machine(props: Props): ReactNode {
  const { whose, back } = props;
  // Until it's open, what there is to say is of the machine: in an agent's place in a codespace, the codespace.
  const short = props.codespaceName ?? props.short;
  const [state, setState] = useState<Arrival>(
    props.ended === true
      ? { kind: "refused", refusal: { kind: "access-ended" } }
      : props.locked !== undefined
        ? { kind: "refused", refusal: { kind: "locked" } }
        : { kind: "arriving" },
  );
  const [tick, setTick] = useState(0);

  const hasStandIn = props.standIn !== undefined;
  const { codespaceName } = props;
  const arrive = useCallback(async (): Promise<
    MachineRefusal | Opened | "cloning"
  > => {
    const res = await fetch(machineUrl(whose, "ls"), {
      credentials: "same-origin",
    }).catch(() => null);
    if (res === null) return { kind: "unreachable", status: 0 };
    if (!res.ok) {
      const { type, message, body } = await refusalBody(res);
      const refusal = refusalOf(res.status, type, message, body);
      return refusal.kind === "unreachable"
        ? ((await notStarted(whose, codespaceName)) ?? refusal)
        : refusal;
    }
    const folder = (await res
      .json()
      .catch(() => null)) as MachineListing | null;
    if (folder === null) return { kind: "unreachable", status: res.status };
    // With nothing of its repository to show meanwhile, one's home is what there is.
    if (folder.cloning === true && hasStandIn) return "cloning";
    const changed = await fetch(
      machineUrl(whose, "lately", { within: "3600" }),
      { credentials: "same-origin" },
    );
    const lately = changed.ok
      ? ((await changed.json()) as { entries: MachineChange[] }).entries
      : [];
    return {
      folder,
      lately,
      now: Date.now(),
      limitedAt: limitedAtOf(changed.ok ? changed.headers : res.headers),
      computer: answeredBy(res.headers),
    };
  }, [whose, hasStandIn, codespaceName]);

  /** How many times this page has asked for it to start: the first is its own, the rest are presses. */
  const wakes = useRef(0);
  /** Its start is being asked for: until that's answered, a failure it says is the last start's. */
  const asking = useRef(false);
  const wake = useCallback(
    async (evenIfLocked: boolean) => {
      // Said at once: the request is on its way, and a press that shows nothing reads as broken.
      setTick(0);
      setState({ kind: "waking", since: Date.now() });
      wakes.current += 1;
      asking.current = true;
      const res = await fetch(
        machineUrl(whose, "wake", evenIfLocked ? { locked: "start" } : {}),
        { method: "POST", credentials: "same-origin" },
      ).catch(() => null);
      asking.current = false;
      if (res === null)
        setState({
          kind: "refused",
          refusal: { kind: "unreachable", status: 0 },
        });
      else if (!res.ok) {
        const { type, message, body } = await refusalBody(res);
        setState({
          kind: "refused",
          refusal: refusalOf(res.status, type, message, body),
        });
      }
    },
    [whose],
  );

  // A person's own codespace that isn't running: its page is opened to use it, so opening it starts it, as on
  // GitHub. auth answers one that's stopped or failed as no machine to open (404), and the page opens only for
  // its person (pages/codespaces/[name].astro), so that means down, never someone else's.
  const onShut = useCallback((kind: "access-ended" | "locked") => {
    setState({ kind: "refused", refusal: { kind } });
  }, []);

  const down = (r: MachineRefusal): boolean =>
    whose.agent === undefined && isDown(whose, r);

  // Arriving: a person's own codespace is started when it's down. An agent's machine that's asleep is woken only by
  // a press, never by its address.
  useEffect(() => {
    if (props.ended === true || props.locked !== undefined) return;
    void (async () => {
      const r = await arrive();
      if (r !== "cloning" && !("folder" in r) && down(r)) {
        await wake(false);
        return;
      }
      // Just made, it's on its way up already and nothing in it answers yet: its files from its repository stay, and
      // it's asked every three seconds as one this page started is.
      if (
        hasStandIn &&
        r !== "cloning" &&
        !("folder" in r) &&
        (r.kind === "starting" || r.kind === "unreachable")
      ) {
        setTick(0);
        setState({ kind: "waking", since: Date.now() });
        return;
      }
      setState(arrivedAt(r));
    })();
    // `down` reads only `whose`, which `arrive` and `wake` follow.
  }, [arrive, wake, hasStandIn]);

  // Waking: ask again every three seconds until the machine answers, saying the time passing.
  useEffect(() => {
    if (state.kind !== "waking") return;
    const t = window.setTimeout(() => {
      void (async () => {
        setTick((n) => n + 1);
        if (tick % 3 !== 2) return;
        const before = asking.current;
        const r = await arrive();
        if (r === "cloning" || "folder" in r) setState(arrivedAt(r));
        else if (r.kind === "didnt-start") {
          if (!before) setState({ kind: "refused", refusal: r });
        } else if (
          // Past three minutes it isn't coming: still asleep, it offers to wake it again.
          !(
            (r.kind === "asleep" ||
              r.kind === "starting" ||
              r.kind === "unreachable" ||
              down(r)) &&
            Date.now() - state.since < 180_000
          )
        )
          setState({ kind: "refused", refusal: r });
      })();
    }, 1000);
    return () => window.clearTimeout(t);
  }, [state, tick, arrive]);

  // Cloning: how long it has been, each second, and whether it's there every three, then every ten once it's a big one.
  useEffect(() => {
    if (state.kind !== "cloning") return;
    const { since } = state;
    let asking = false;
    let last = Date.now();
    const t = window.setInterval(() => {
      setTick((n) => n + 1);
      const now = Date.now();
      if (asking || document.visibilityState !== "visible") return;
      if (now - last < (now - since < 60_000 ? 3000 : 10_000)) return;
      last = now;
      asking = true;
      void arrive().then((r) => {
        asking = false;
        // Not answered once is no reason to take away what's being read.
        if (r === "cloning" || (!("folder" in r) && r.kind === "unreachable"))
          return;
        setState(arrivedAt(r));
      });
    }, 1000);
    return () => window.clearInterval(t);
  }, [state, arrive]);

  // Starting, held until it may stand by, on a computer that's offline, or up with nothing in it answering yet:
  // asked again now and then, while the page is seen, and opened once it runs. Nothing to press, and nothing that
  // would start a second machine.
  const waits =
    state.kind === "refused" &&
    (state.refusal.kind === "starting" ||
      state.refusal.kind === "offline" ||
      state.refusal.kind === "unreachable")
      ? state.refusal.kind
      : undefined;
  // Since when nothing has answered, so a fault that doesn't clear stops being promised away (below).
  const [unanswered, setUnanswered] = useState<number | undefined>(undefined);
  useEffect(() => {
    setUnanswered((u) =>
      waits === "unreachable" ? (u ?? Date.now()) : undefined,
    );
    if (waits === undefined) return;
    const t = window.setInterval(() => {
      if (document.visibilityState !== "visible") return;
      void (async () => {
        const r = await arrive();
        if (r === "cloning" || "folder" in r) setState(arrivedAt(r));
        else if (r.kind !== waits) setState({ kind: "refused", refusal: r });
        // Still the same: drawn again, so how long it has been can change what it says.
        else setTick((n) => n + 1);
      })();
    }, 10_000);
    return () => window.clearInterval(t);
  }, [waits, arrive]);

  // One's own that a month's limit keeps asleep: the page hears when it lifts, and offers to start it then.
  const atLimit =
    state.kind === "refused" &&
    state.refusal.kind === "limit" &&
    whose.codespace !== undefined;
  const { limit: limited, lifted } = useLimit(
    atLimit ? whose.codespace : undefined,
    props.limited,
    atLimit ? "asleep" : "up",
  );

  if (state.kind === "open")
    return (
      <Open {...props} {...state.opened} limited={limited} onShut={onShut} />
    );
  /** Why it isn't open. With the limit lifted, it's only not running. */
  const refusal: MachineRefusal | undefined =
    state.kind !== "refused"
      ? undefined
      : atLimit && lifted
        ? { kind: "not-yours" }
        : state.refusal;
  const limitSaid =
    refusal?.kind !== "limit" || limited === undefined
      ? undefined
      : limitWords(limited, {
          as: "asleep",
          name: short,
          ...(wakes.current > 1 ? { again: true } : {}),
        });
  // A person's own codespace goes back to the list of them; an agent's machine, to the agent.
  const own = whose.agent === undefined;
  // After a crash they're as of its last save, which the page says once it's open (workspace/DiskLines.tsx).
  const crashed = (props.crashes ?? []).length > 0;
  // One just made has none that anybody left.
  const asLeft = !crashed && props.unused !== true;
  const backTo = props.backTo ?? (own ? "your codespaces" : short);
  const mark = (
    <span
      className="mark critter square mc-bigmark"
      style={{ "--size": "64px" } as React.CSSProperties}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: props.mark.day + props.mark.night }}
    />
  );
  // One's own, not running, with a repository to read: the workspace's layout at once, its files from the
  // repository, filling in as it starts; and if it doesn't come up, the same, offering to start it again.
  const standIn = props.standIn;
  if (
    standIn !== undefined &&
    (state.kind === "arriving" ||
      state.kind === "waking" ||
      state.kind === "cloning" ||
      state.refusal.kind === "limit" ||
      down(state.refusal))
  )
    return (
      <div className="mc">
        <div className="mc-strip">
          <WayBack
            href={back}
            to={backTo}
            says={props.backTo === undefined && own ? "Codespaces" : undefined}
          />
          <span className="mc-back">
            <span
              className="mark critter square"
              style={{ "--size": "28px" } as React.CSSProperties}
              aria-hidden="true"
              dangerouslySetInnerHTML={{
                __html: props.mark.day + props.mark.night,
              }}
            />
            <span className="mc-name">{short}</span>
          </span>
          <span className="mc-slash" aria-hidden="true">
            /
          </span>
          <h1 className="mc-title">Your codespace</h1>
          <span className="mc-state">
            <span
              className={state.kind === "cloning" ? "mc-dot" : "mc-dot off"}
              aria-hidden="true"
            />
            {state.kind === "cloning"
              ? "running"
              : state.kind !== "refused"
                ? "starting"
                : refusal?.kind === "limit"
                  ? "asleep"
                  : "not running"}
          </span>
        </div>
        <div className="mc-with">
          <StandingIn
            whose={whose}
            short={short}
            login={props.login}
            standIn={standIn}
            secs={
              state.kind === "waking" || state.kind === "cloning"
                ? Math.round((Date.now() - state.since) / 1000)
                : 0
            }
            cloning={state.kind === "cloning"}
            down={state.kind === "refused"}
            limit={
              refusal?.kind === "limit"
                ? (limitSaid ?? { line: refusal.line, link: null, who: null })
                : undefined
            }
            why={refusal?.kind === "didnt-start" ? refusal.line : undefined}
            onStart={() => void wake(false)}
          />
        </div>
      </div>
    );
  if (state.kind === "arriving" || state.kind === "cloning")
    return (
      <div className="mc-wait" role="status">
        {mark}
        <p>Opening {placeOf(whose, short)}…</p>
      </div>
    );
  if (state.kind === "waking") {
    const secs = Math.round((Date.now() - state.since) / 1000);
    // A codespace of one's own most often comes up in seconds (program#474): for a moment it's only opening,
    // and then it says it's starting and how long it has been, with no figure it can't know.
    if (own && secs < 5)
      return (
        <div className="mc-wait" role="status">
          {mark}
          <p>Opening {short}…</p>
        </div>
      );
    if (own)
      return (
        <section className="mc-wait" aria-labelledby="mc-wake-h">
          {mark}
          <h1 id="mc-wake-h">Starting {short}</h1>
          {asLeft && <p>Its files are as you left them.</p>}
          <p className="mc-meta" role="status">
            {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")} so far.{" "}
            <a href={back}>Back to {backTo}</a>
          </p>
        </section>
      );
    return (
      <section className="mc-wait" aria-labelledby="mc-wake-h">
        {mark}
        <h1 id="mc-wake-h">Waking {placeOf(whose, short)}</h1>
        <p>
          This takes about a minute, and {short} itself stays asleep: you get
          its folder and a shell, and {short} doesn't start working.
        </p>
        <div
          className="mc-wbar"
          role="progressbar"
          aria-label="Waking its machine"
          aria-valuemin={0}
          aria-valuemax={60}
          aria-valuenow={Math.min(secs, 60)}
          aria-valuetext={`${String(secs)} seconds of about a minute`}
        >
          <span
            style={{ width: `${String(Math.min(100, (secs / 60) * 100))}%` }}
          />
        </div>
        <p className="mc-meta">
          {Math.floor(secs / 60)}:{String(secs % 60).padStart(2, "0")} so far.{" "}
          <a href={back}>Back to {backTo}</a>
        </p>
      </section>
    );
  }
  const r = refusal ?? state.refusal;
  const locked = props.locked;
  const computerName =
    r.kind === "offline" && r.computer !== undefined
      ? r.computer.name
      : "your computer";
  return (
    <section className="mc-wait" aria-labelledby="mc-refused-h">
      {mark}
      {r.kind === "starting" && (
        <Starting
          // In an agent's place in a codespace it's the agent that starts, and the codespace is where.
          short={props.short}
          back={back}
          backTo={backTo}
          held={r.held}
          atATime={r.atATime}
          // Its codespace is where the way back goes.
          isBack={whose.codespace !== undefined}
        />
      )}
      {r.kind === "offline" && (
        <>
          <h1 id="mc-refused-h">
            {r.computer === undefined
              ? `${short}'s computer is offline`
              : `${r.computer.name} is offline`}
          </h1>
          <p>
            {/* Only the computer's own person is told it's offline (anyone else is refused first), so what
                brings it back is said to the one who can. */}
            {`${short} runs on ${computerName}, which isn't connected to githost now. It's back when ${computerName} is awake and githost-runner is running there. Then ${short}'s files and terminals open here, and this page looks again by itself.`}
          </p>
          <div className="mc-acts">
            {r.computer !== undefined && (
              <a className="btn" href={runnersPath(null, r.computer.id)}>
                {r.computer.name} in Settings
              </a>
            )}
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "asleep" && (
        <>
          <h1 id="mc-refused-h">
            {own
              ? `${short} isn't running`
              : `${short} is resting, and its machine is off`}
          </h1>
          <p>
            {own
              ? crashed
                ? "It stopped unexpectedly. Once it's running, it says what time its files are from."
                : "Its files are as you left them."
              : `Waking its machine takes about a minute. You get its folder and a shell, and ${short} itself goes on resting: it doesn't start working.`}
          </p>
          <div className="mc-acts">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void wake(false)}
            >
              {own ? `Start ${short}` : "Wake its machine"}
            </button>
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "login" && (
        <>
          <h1 id="mc-refused-h">{r.line}</h1>
          <p>
            A shell there could read that login. You can still give {short}{" "}
            work, fund it or stop it from its page.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "secrets" && (
        <>
          <h1 id="mc-refused-h">
            {short}'s machine holds someone's own secrets, so only they can open
            it
          </h1>
          <p>
            A shell there could read those secrets. You can still give {short}{" "}
            work, fund it or stop it from its page.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "in-claude-code" && (
        <>
          <h1 id="mc-refused-h">
            {short} works in Claude Code on its person's computer
          </h1>
          <p>
            It's connected through githost's plugin, so its files and terminals
            are on that computer, not here. You can still message it, give it
            work or stop it from its page.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "in-codespace" && (
        <>
          <h1 id="mc-refused-h">
            {short} works in your codespace {r.in.displayName}
          </h1>
          <p>
            Its files and terminals are there, with yours and those of any other
            agent you let work in it.
          </p>
          <div className="mc-acts">
            <a
              className="btn btn-primary"
              href={
                whose.agent === undefined
                  ? ownCodespacePath(r.in.name)
                  : placeInCodespace(r.in.name, whose.agent)
              }
            >
              Open {short} in {r.in.displayName}
            </a>
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "no-machine" && (
        <>
          <h1 id="mc-refused-h">{short} isn't running, so it has no machine</h1>
          <p>
            Its machine comes with a session. Starting {short} starts one, and
            its files and terminals open here once it's up.
          </p>
          <div className="mc-acts">
            {whose.agent !== undefined && (
              <a
                className="btn btn-primary"
                href={sessionsPath(whose.agent, { start: "1" })}
              >
                Start {short}…
              </a>
            )}
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "limit" && limitSaid !== undefined && (
        <>
          <h1 id="mc-refused-h">This month's limit is reached</h1>
          <p>
            {limitSaid.line} {limitSaid.who}
          </p>
          <div className="mc-acts">
            {limitSaid.link !== null && (
              <a className="btn btn-primary" href={limitSaid.link.href}>
                {limitSaid.link.text}
              </a>
            )}
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "limit" && limitSaid === undefined && (
        <>
          <h1 id="mc-refused-h">
            {short}'s machine can't open until a limit is lifted
          </h1>
          <p>{r.line} Its work is saved.</p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "person-only" && (
        <>
          <h1 id="mc-refused-h">Only a person opens an agent's machine</h1>
          <p>
            Opening it is done by hand, from {short}'s page, by someone who may
            steer it.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "didnt-start" && (
        <>
          <h1 id="mc-refused-h">{short} didn't start</h1>
          <p>
            {r.line}
            {asLeft && " Its files are as you left them."}
          </p>
          <div className="mc-acts">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void wake(false)}
            >
              Start {short}
            </button>
            <a href={back}>Back to {backTo}</a>
          </div>
        </>
      )}
      {r.kind === "not-yours" && (
        <>
          {own ? (
            // Opening it started it (`down`), and it didn't come up within three minutes, or starting was refused.
            <>
              <h1 id="mc-refused-h">{short} isn't running</h1>
              {asLeft && <p>Its files are as you left them.</p>}
              <div className="mc-acts">
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => void wake(false)}
                >
                  Start {short}
                </button>
                <a href={back}>Back to {backTo}</a>
              </div>
            </>
          ) : (
            <>
              <h1 id="mc-refused-h">{short}'s machine isn't yours to open</h1>
              <p>
                Only the people who may steer {short} can open its machine. Ask
                whoever runs it.
              </p>
              <div className="mc-acts">
                <a className="btn" href={back}>
                  Back to {backTo}
                </a>
              </div>
            </>
          )}
        </>
      )}
      {r.kind === "signed-out" && (
        <>
          <h1 id="mc-refused-h">You're signed out</h1>
          <p>Sign in again to open {placeOf(whose, short)}.</p>
          <div className="mc-acts">
            <a className="btn btn-primary" href={signInHere()}>
              Sign in
            </a>
          </div>
        </>
      )}
      {r.kind === "access-ended" && (
        <>
          <h1 id="mc-refused-h">{short} can't start</h1>
          <p>
            Your access to its repository has ended, so it doesn't start or open
            again. Your codespaces says what becomes of its work.
          </p>
          <div className="mc-acts">
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "locked" && (
        <>
          <h1 id="mc-refused-h">{props.codespaceName ?? short} is stopped</h1>
          <p>
            {locked?.why === "signed-out" ? (
              "You were signed out everywhere"
            ) : (
              <>
                The token that made it
                {locked !== undefined && locked.token !== "" && (
                  <>
                    , <strong>{locked.token}</strong>,
                  </>
                )}{" "}
                was revoked
              </>
            )}
            {locked !== undefined && (
              <>
                {" "}
                <Ago at={locked.at} />
              </>
            )}
            , so it was stopped with everything running in it. Its files are as
            they were, and nothing runs there until you start it. Your agents
            there stay stopped until you let them work again.
          </p>
          <div className="mc-acts">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => void wake(true)}
            >
              Start {props.codespaceName ?? short}
            </button>
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
      {r.kind === "unreachable" && (
        <>
          <h1 id="mc-refused-h">{placeOf(whose, short)} didn't answer</h1>
          {unanswered !== undefined && Date.now() - unanswered > 120_000 ? (
            // A fault that doesn't clear: a promise of "every few seconds" read for long reads as nobody looking.
            <p>
              It still hasn't answered after{" "}
              {Math.floor((Date.now() - unanswered) / 60_000)} minutes. That
              isn't something you did. This page keeps asking, and opens it when
              it answers.
            </p>
          ) : (
            <p>
              {whose.agent === undefined
                ? "Nothing in it answered just now."
                : "Nothing in its machine answered just now."}{" "}
              This page asks again every few seconds, and opens it when it
              answers.
            </p>
          )}
          <div className="mc-acts">
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => {
                setState({ kind: "arriving" });
                void (async () => {
                  const again = await arrive();
                  setState(arrivedAt(again));
                })();
              }}
            >
              Try again
            </button>
            <a className="btn" href={back}>
              Back to {backTo}
            </a>
          </div>
        </>
      )}
    </section>
  );
}

/**
 * A machine that's starting, or whose start something holds: what, in the words every page uses for it
 * (heldOnWords), with the way to a codespace of theirs it waits in. It starts by itself then, and this page looks
 * again by itself, so nothing here asks to be pressed twice.
 */
function Starting({
  short,
  back,
  backTo,
  held,
  atATime,
  isBack,
}: {
  short: string;
  back: string;
  backTo: string;
  held: Session.MachineHeld | undefined;
  /** Where it waits for room: how many agents work there at a time, if that's known. */
  atATime: number | undefined;
  /** What it waits in is what `back` goes to. */
  isBack: boolean;
}): ReactNode {
  const backLink = (
    <a className="btn" href={back}>
      Back to {backTo}
    </a>
  );
  if (held === undefined)
    return (
      <>
        <h1 id="mc-refused-h">{short} is starting</h1>
        <p>
          Its files open here once {short} is running. This page looks again by
          itself.
        </p>
        <div className="mc-acts">{backLink}</div>
      </>
    );
  const words = heldOnWords({
    on: held.on,
    reason: held.reason,
    name: held.machine?.displayName ?? null,
    person: null,
    mine: held.mine,
    asleep: false,
    lasts: held.lasts,
  });
  // What the heading has said isn't said again: "Waiting for room on studio. It starts…", "…start studio: turn it on…".
  const said = [". ", ": ", " to come back. "].find((p) =>
    words.line.startsWith(words.head + p),
  );
  const left =
    said === undefined ? "" : words.line.slice(words.head.length + said.length);
  const rest = (
    left === "" ? words.line : left.charAt(0).toUpperCase() + left.slice(1)
  )
    // After how many work there, "It" would be the codespace.
    .replace(/^(?:It|The agent) /, `${short} `);
  return (
    <>
      {/* Somebody may have come by a link: the heading says who waits. */}
      <h1 id="mc-refused-h">
        {short} is {words.head.charAt(0).toLowerCase() + words.head.slice(1)}
      </h1>
      <p>
        {atATime !== undefined &&
          `${atATime === 1 ? "One agent works" : `${String(atATime)} agents work`} there at a time. `}
        {rest} This page looks again by itself.
      </p>
      <div className="mc-acts">
        {held.on === "codespace" &&
          !isBack &&
          held.machine !== null &&
          held.reason !== "access-ended" && (
            <a
              className="btn btn-primary"
              href={ownCodespacePath(held.machine.name) + heldView(held.reason)}
            >
              Open {held.machine.displayName}
            </a>
          )}
        {backLink}
      </div>
    </>
  );
}

/** A refusal's body: `{message, type}`, and the body itself for what else it names; or nothing readable. */
async function refusalBody(res: Response): Promise<{
  type: string | undefined;
  message: string | undefined;
  body: unknown;
}> {
  const none = { type: undefined, message: undefined, body: undefined };
  try {
    const body: unknown = await res.json();
    if (typeof body !== "object" || body === null) return none;
    const type: unknown = Reflect.get(body, "type");
    const message: unknown = Reflect.get(body, "message");
    return {
      type: typeof type === "string" ? type : undefined,
      message: typeof message === "string" ? message : undefined,
      body,
    };
  } catch {
    return none;
  }
}

/** Signing in, and back to this page as it's open. */
const signInHere = (): string =>
  `/signin?next=${encodeURIComponent(window.location.pathname + window.location.search)}`;

/** Whether the open machine is still up: asleep or stopped under the page, out of reach, or on its way back. */
type Up =
  | { readonly kind: "up" }
  /** On a computer of its person's that isn't connected, since `since`: nothing here can wake it. */
  | {
      readonly kind: "offline";
      readonly computer: Computer | undefined;
      readonly since: number;
    }
  | { readonly kind: "down"; readonly failed?: string | undefined }
  | { readonly kind: "starting"; readonly since: number };

/** A start that hasn't come up by then isn't coming, and is offered again. */
const START_MS = 180_000;

/**
 * Whether an open machine is still there, and whether the month's machine time is running out under it: asked of
 * the machine itself, by its `lately`, which is no visit: it records none, and keeps no idle machine up. A page
 * nobody is looking at asks nothing, and asks at once when it's looked at again. One that went down is started
 * in place, so what's open and typed stays where it is.
 */
function useStanding(
  whose: Whose,
  first: number | null,
  arrivedOn: Computer | undefined,
  onShut: (kind: "access-ended" | "locked") => void,
): {
  readonly up: Up;
  /** What to say while the page can't hear how things stand, and may show what's old. */
  readonly stale: string | undefined;
  /** Why it's stale: they're signed out, so asking again answers nothing until they sign in. */
  readonly signedOut: boolean;
  /** How many times it has come back, or gone to another machine, since the page opened: with none of its terminals. */
  readonly starts: number;
  /** The computer it's on now, undefined on a machine of githost's, and whether it has moved under the page. */
  readonly on: {
    readonly computer: Computer | undefined;
    readonly moved: boolean;
  };
  readonly limit: {
    readonly at: number;
    readonly stopsAt: number;
    readonly stopped: boolean;
  } | null;
  readonly start: () => void;
} {
  const [at, setAt] = useState(first);
  const [looked, setLooked] = useState(() => Date.now());
  /** Refused for the hour's pages, it asks nothing until then. */
  const [until, setUntil] = useState(0);
  const [up, setUp] = useState<Up>({ kind: "up" });
  const [starts, setStarts] = useState(0);
  const [on, setOn] = useState({ computer: arrivedOn, moved: false });
  /** Looks in a row that weren't answered. */
  const [missed, setMissed] = useState(0);
  const [signedOut, setSignedOut] = useState(false);
  /** Its start is being asked for: until that's answered, a failure it says is the last start's. */
  const asking = useRef(false);
  useEffect(() => {
    let over = false;
    // One that's up is never refused for a month's limit, so that means it's asleep too.
    const went = (r: MachineRefusal): boolean =>
      r.kind === "limit" || isDown(whose, r);
    const look = async (): Promise<void> => {
      const before = asking.current;
      const res = await fetch(machineUrl(whose, "lately", { within: "60" }), {
        credentials: "same-origin",
      }).catch(() => null);
      const r =
        res === null || res.ok
          ? undefined
          : await refusalBody(res).then((b) =>
              refusalOf(res.status, b.type, b.message, b.body),
            );
      if (over) return;
      // One that says the machine is down or its computer offline is an answer too.
      if (
        res?.ok === true ||
        (r !== undefined && (r.kind === "offline" || went(r)))
      )
        setMissed(0);
      else setMissed((n) => n + 1);
      if (res !== null) setSignedOut(r?.kind === "signed-out");
      if (res?.status === 429)
        setUntil(Date.now() + refusedMs(res.headers.get("retry-after")));
      if (res?.ok === true) {
        void res.body?.cancel();
        setAt(limitedAtOf(res.headers));
        const computer = answeredBy(res.headers);
        const moved = computer?.id !== on.computer?.id;
        if (moved) setOn({ computer, moved: true });
        // Back from offline on the same computer, its terminals may have gone on running: each joins its own again.
        if (moved || up.kind === "down" || up.kind === "starting")
          setStarts((n) => n + 1);
        if (up.kind !== "up") setUp({ kind: "up" });
      } else if (r !== undefined) {
        if (r.kind === "access-ended") onShut(r.kind);
        else if (r.kind === "offline")
          setUp((had) =>
            had.kind === "offline"
              ? had
              : { kind: "offline", computer: r.computer, since: Date.now() },
          );
        else if (r.kind === "didnt-start" && up.kind === "starting") {
          if (!before) setUp({ kind: "down", failed: r.line });
        } else if (went(r))
          setUp((had) =>
            had.kind === "down" ||
            (had.kind === "starting" && Date.now() - had.since < START_MS)
              ? had
              : { kind: "down" },
          );
      }
      setLooked(Date.now());
    };
    const t = window.setTimeout(
      () => {
        if (document.visibilityState === "visible") void look();
      },
      Math.max(
        until - Date.now(),
        up.kind === "starting"
          ? 2_000
          : up.kind === "offline"
            ? paceMs(Date.now() - up.since)
            : limitLookMs(at, Date.now()),
      ),
    );
    const seen = (): void => {
      if (document.visibilityState !== "visible") return;
      window.clearTimeout(t);
      // Still refused, it's drawn again only to set its timer, which did nothing if it ran out while hidden.
      if (Date.now() < until) setLooked(Date.now());
      else void look();
    };
    document.addEventListener("visibilitychange", seen);
    return () => {
      over = true;
      window.clearTimeout(t);
      document.removeEventListener("visibilitychange", seen);
    };
  }, [whose, at, looked, until, up, on, onShut]);
  const start = useCallback(() => {
    setUp({ kind: "starting", since: Date.now() });
    asking.current = true;
    void (async () => {
      const res = await fetch(machineUrl(whose, "wake"), {
        method: "POST",
        credentials: "same-origin",
      }).catch(() => null);
      asking.current = false;
      if (res?.ok === true) return;
      const said = res === null ? undefined : await refusalBody(res);
      if (said?.type === "locked") onShut("locked");
      else
        setUp({
          kind: "down",
          failed: said?.message ?? "githost didn't answer",
        });
    })();
  }, [whose, onShut]);
  return {
    up,
    // Refused, it says so at once. Unanswered once is a passing hiccup, and twice isn't.
    stale: signedOut
      ? "You're signed out, so this page isn't kept up to date anymore."
      : up.kind !== "up" || missed === 0
        ? undefined
        : until > looked
          ? notLive(until)
          : missed > 1
            ? notLive(undefined)
            : undefined,
    signedOut,
    starts,
    on,
    limit:
      at === null || at > looked
        ? null
        : {
            at,
            stopsAt: at + MACHINE_FINISH_MS,
            stopped: up.kind === "down" && looked >= at + MACHINE_FINISH_MS,
          },
    start,
  };
}

/** What an open page says while the computer it's on isn't connected: there's nothing to press here that brings it back. */
function WentOffline({
  computer,
}: {
  computer: Computer | undefined;
}): ReactNode {
  const name = computer?.name ?? "your computer";
  return (
    <div className="mc-note mc-down">
      <p>
        <b>{computer?.name ?? "Your computer"} is offline.</b> Files you have
        open stay as they are, with your edits, and so does a message you
        haven't sent. This page goes on by itself once {name} is awake and
        githost-runner is running there.
      </p>
      {computer !== undefined && (
        <a className="btn btn-sm" href={runnersPath(null, computer.id)}>
          {computer.name} in Settings
        </a>
      )}
    </div>
  );
}

/** What an open page says once its agent has gone on somewhere else: what's shown is from there now. */
function Moved({
  short,
  to,
}: {
  short: string;
  to: Computer | undefined;
}): ReactNode {
  const place = to?.name ?? "a machine of githost's";
  return (
    <p className="mc-note">
      <b>
        {short} is on {place} now.
      </b>{" "}
      The files and terminals here are the ones there. What you typed and hadn't
      saved is kept.
    </p>
  );
}

/** Who waits, and goes on waiting once it's started, when the line with their choices shows (HeldLine). */
function whoWaits(held: readonly AgentThere[]): string {
  const [one] = held;
  if (one === undefined) return "";
  return held.length === 1
    ? ` ${one.name} waits. Once it's running, you can let it go on.`
    : ` ${String(held.length)} agents wait. Once it's running, you can let them go on.`;
}

/**
 * What an open page says once its machine went down under it, with the way to have it back. It promises nothing
 * of the files: after a crash they're as of the last save, up to half an hour earlier (program#474, 1499).
 */
function WentDown({
  whose,
  short,
  up,
  held,
  onStart,
}: {
  whose: Whose;
  short: string;
  up: Extract<Up, { kind: "down" | "starting" }>;
  /** Agents there whose work waits, since its person stopped it. Starting it here leaves them waiting. */
  held: readonly AgentThere[];
  onStart: () => void;
}): ReactNode {
  const own = whose.agent === undefined;
  const starting = up.kind === "starting";
  return (
    <div className="mc-note mc-down">
      <p>
        {starting ? (
          <>
            <b>{own ? `Starting ${short}.` : "Waking its machine."}</b> What you
            have open stays as it is.
          </>
        ) : up.failed !== undefined ? (
          <>
            <b>{own ? `${short} didn't start.` : "Its machine didn't wake."}</b>{" "}
            {up.failed.replace(/\.$/, "")}.
          </>
        ) : (
          <>
            <b>
              {own
                ? held.length > 0
                  ? `You stopped ${short}.`
                  : `${short} stopped or went to sleep.`
                : "Its machine stopped or went to sleep."}
            </b>{" "}
            What you typed here is kept. Commands that were running have
            stopped.
            {whoWaits(held)}
          </>
        )}
      </p>
      <button
        type="button"
        className="btn btn-sm btn-primary"
        disabled={starting}
        onClick={onStart}
      >
        {starting ? "Starting…" : own ? "Start it" : "Wake it"}
      </button>
    </div>
  );
}

/** The machine, open: the strip, and the workspace or what the agent changed. */
function Open({
  whose,
  short,
  back,
  backTo,
  login,
  mark,
  folder,
  lately,
  now,
  pushes,
  repo,
  imageMissing,
  limited: limitedFirst,
  crashes = [],
  unsaved = null,
  agents = [],
  codespaceName,
  before,
  limitedAt: limitedAtFirst,
  computer: arrivedOn,
  left,
  onShut,
}: Props &
  Opened & { onShut: (kind: "access-ended" | "locked") => void }): ReactNode {
  const { up, stale, signedOut, starts, on, limit, start } = useStanding(
    whose,
    limitedAtFirst,
    arrivedOn,
    onShut,
  );
  const { limit: limited, lifted } = useLimit(
    whose.codespace,
    limitedFirst,
    up.kind === "down" ? "asleep" : limit !== null ? "stopping" : "up",
  );
  /** One's own that a month's limit keeps asleep: there's nothing to start until it lifts. */
  const kept =
    whose.codespace !== undefined &&
    up.kind === "down" &&
    !lifted &&
    (limited !== undefined || limit !== null);
  /** What a limit does to this codespace: it keeps it asleep, or stops it at a time that's known, or lets it go on. */
  const limitedAs: Limited = kept
    ? { as: "asleep", name: codespaceName ?? short }
    : { as: "running", sleepsAt: limit?.stopsAt ?? null };
  const here = useWhoIsHere(
    whose.codespace,
    agents,
    `${String(starts)} ${up.kind}`,
    whose.as,
  );
  const itself = here.agents.find((a) => a.session === whose.as);
  /** In an agent's place, its session was there as this page was opened and has ended since. */
  const over =
    itself === undefined
      ? agents.find((a) => a.session === whose.as)
      : undefined;
  /** Restarted under this page: it's at work here again, in a session this page doesn't follow. */
  const next =
    over === undefined
      ? undefined
      : here.agents.find(
          (a) => a.login === over.login && a.state !== "stopping",
        );
  /** Started again since this page opened the folder it had left: it works there, and its place is where to follow it. */
  const again =
    left === undefined
      ? undefined
      : here.agents.find((a) => a.login === left.login);
  const trouble =
    next !== undefined
      ? "started again"
      : over !== undefined
        ? "session ended"
        : itself?.stands?.trouble === true
          ? itself.stands.words
          : null;
  const held = here.agents.filter(
    (a) => a.held && (whose.as === undefined || a.session === whose.as),
  );
  const workspace = useRef<WorkspaceHandle>(null);
  const root = useRef<HTMLDivElement>(null);
  useSeen();
  const [atSession, setAtSession] = useState(false);
  const [memory, setMemory] = useState<MachineMemory | null>(null);
  const onMemory = useCallback((next: MachineMemory | null): void => {
    setMemory((had) => stillLittle(had, next));
  }, []);
  const following = useFollowing({
    whose,
    login,
    atSession,
    short,
    // Its session ended under this page: the box stays, with what's typed in it, since a message is the agent's.
    to: whose.agent ?? itself?.login ?? over?.login,
    restarted: next !== undefined,
    trouble: trouble !== null || up.kind === "offline",
    about: itself?.stands,
    question: itself?.question ?? undefined,
    before,
    onTold: here.look,
    mark: (
      <span
        className="mark critter square"
        style={{ "--size": "16px" } as React.CSSProperties}
        aria-hidden="true"
        dangerouslySetInnerHTML={{ __html: mark.day + mark.night }}
      />
    ),
    workspace,
    root,
  });
  /**
   * In an agent's place, how the agent is. What keeps it from working or hearing leads, since the machine doesn't know
   * it; then as its machine says, or as githost knew it until the machine has said.
   */
  const known =
    itself === undefined ? undefined : howItIs(itself, up.kind === "up");
  const how = trouble ?? following.how ?? known?.words ?? "";
  const waitsForYou =
    trouble === null &&
    (following.how === undefined
      ? known?.yours === true
      : following.waitsForYou);
  // Its machine says its session is gone: githost is asked until it says so too, and the page can say what that means.
  const ending = how === ENDING;
  const { look } = here;
  useEffect(() => {
    if (!ending) return;
    look();
    const t = window.setInterval(look, 3000);
    // A session that's only between two of them is there again by then, or the list's own pace finds out.
    const enough = window.setTimeout(() => window.clearInterval(t), 60_000);
    return () => {
      window.clearInterval(t);
      window.clearTimeout(enough);
    };
  }, [ending, look]);
  const face = (
    <span
      className="mark critter square"
      style={{ "--size": "28px" } as React.CSSProperties}
      aria-hidden="true"
      dangerouslySetInnerHTML={{ __html: mark.day + mark.night }}
    />
  );
  return (
    <div className="mc" ref={root} data-doing={following.doing}>
      <div className="mc-strip">
        {codespaceName === undefined ? (
          <>
            <WayBack
              href={back}
              to={
                backTo ??
                (whose.agent === undefined ? "your codespaces" : short)
              }
              says={
                backTo === undefined && whose.agent === undefined
                  ? "Codespaces"
                  : undefined
              }
            />
            <span className="mc-back">
              {face}
              <span className="mc-name">{short}</span>
            </span>
          </>
        ) : (
          <WayBack
            href={back}
            to={`your files in ${codespaceName}`}
            says={codespaceName}
            always
          />
        )}
        <span className="mc-slash" aria-hidden="true">
          /
        </span>
        {codespaceName === undefined ? (
          <h1 className="mc-title">
            {on.computer !== undefined
              ? `on ${on.computer.name}`
              : whose.agent !== undefined
                ? "Its machine"
                : repo === undefined
                  ? "Your codespace"
                  : "Your codespace on "}
            {repo !== undefined && (
              <a className="link" href={repoPath(repo)} title={repo}>
                {splitPath(repo).name}
              </a>
            )}
          </h1>
        ) : (
          // The same file names are in both, so whose folder this is shows at every width.
          <h1 className="mc-title mc-whose">
            {face}
            {folderOf(whose, short)}
          </h1>
        )}
        {/* In an agent's place, how the agent is: its codespace runs, or the page says below that it doesn't. */}
        <span className="mc-state">
          <span
            className={
              up.kind !== "up" || stale !== undefined
                ? "mc-dot off"
                : trouble !== null || waitsForYou
                  ? "mc-dot trouble"
                  : whose.as === undefined ||
                      AT_WORK.has(how) ||
                      (itself?.state === "awake" && how === known?.words)
                    ? "mc-dot"
                    : "mc-dot off"
            }
            aria-hidden="true"
          />
          {up.kind === "up"
            ? left !== undefined
              ? (left.ended ?? (left.failed ? "couldn't start" : "not at work"))
              : whose.as !== undefined
                ? how
                : stale === undefined
                  ? "running"
                  : "last seen running"
            : up.kind === "starting" || up.kind === "offline"
              ? up.kind
              : kept
                ? "asleep"
                : limit?.stopped === true
                  ? "stopped"
                  : "not running"}
        </span>
        {!isPersons(whose) && following.line}
        {whose.codespace !== undefined && (
          <WhoIsHere
            codespace={whose.codespace}
            agents={here.agents}
            except={next?.session ?? whose.as}
            up={up.kind === "up"}
          />
        )}
      </div>
      <div role="status">
        {whose.codespace !== undefined &&
          (kept || up.kind === "up") &&
          (limit !== null && limited?.kind !== "cost" ? (
            <LimitNote
              words={reachedWhileOpen(limit.at, limitedAs)}
              asleep={kept}
            />
          ) : (
            limited !== undefined && (
              <LimitNote words={limitWords(limited, limitedAs)} asleep={kept} />
            )
          ))}
        {limit !== null && whose.codespace === undefined && (
          <p className="mc-note mc-limit">
            <b>This month's machine time is used up.</b>{" "}
            {limit.stopped
              ? "The machine has stopped, with its work saved."
              : `The machine saves its work and stops at about ${new Date(limit.stopsAt).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })}, so push anything you'll need.`}{" "}
            It can open again when the month turns, or when the limit is raised.
          </p>
        )}
        {stale !== undefined && (
          <p className="mc-note">
            {stale}
            {signedOut && (
              <>
                {" "}
                <a href={signInHere()}>Sign in</a>
              </>
            )}
          </p>
        )}
        {up.kind === "offline" && <WentOffline computer={up.computer} />}
        {up.kind === "up" && on.moved && (
          <Moved short={short} to={on.computer} />
        )}
        {(up.kind === "down" || up.kind === "starting") &&
          !kept &&
          (whose.codespace !== undefined || limit?.stopped !== true) && (
            <WentDown
              whose={whose}
              short={codespaceName ?? short}
              up={up}
              held={held}
              onStart={start}
            />
          )}
      </div>
      {isOwn(whose) && up.kind === "up" && (
        <HistoryLine whose={whose} first={folder.history} />
      )}
      {isOwn(whose) && (
        <div role="status">
          <DiskLines
            whose={whose}
            short={short}
            disk={{ crashes, unsaved }}
            up={up.kind === "up"}
            starts={starts}
          />
        </div>
      )}
      {whose.codespace !== undefined && (
        <MemoryLine
          codespace={whose.codespace}
          short={codespaceName ?? short}
          memory={up.kind === "up" ? memory : null}
        />
      )}
      {whose.codespace !== undefined && up.kind === "up" && (
        <HeldLine
          codespace={whose.codespace}
          short={codespaceName ?? short}
          held={held}
          onDone={here.look}
        />
      )}
      {next !== undefined && (
        <p className="mc-note" role="status">
          <b>{short} has started again.</b> This page still shows the session
          before. A message you've begun to {short} goes with you. Save any file
          you've changed, then{" "}
          <a href={placeInCodespace(whose.codespace ?? "", next.login)}>
            go to the new one
          </a>
          .
        </p>
      )}
      {over !== undefined && next === undefined && (
        <p className="mc-note" role="status">
          <b>{short}'s session here has ended.</b> Its folder stays as it left
          it, with what it hadn't committed. Start it in{" "}
          {codespaceName ?? "this codespace"} again from{" "}
          <a href={agentPath(over.login)}>its page</a>, and it goes on from
          there.
        </p>
      )}
      {left !== undefined && again !== undefined && (
        <p className="mc-note" role="status">
          <b>{short} has started here again, and works in this folder.</b> What
          you save here now is refused, and stays in this page.{" "}
          <a href={placeInCodespace(whose.codespace ?? "", left.login)}>
            Open its place
          </a>
          .
        </p>
      )}
      {left !== undefined && again === undefined && (
        <div className="mc-note mc-leftby">
          {left.ended === "revoked" ? (
            <>
              <b>
                {short}'s access was revoked, and this is the folder it left.
              </b>{" "}
              What you do here is yours.
            </>
          ) : left.ended === "retired" ? (
            <>
              <b>{short} is retired, and this is the folder it left.</b> What
              you do here is yours. You can delete the folder in{" "}
              <a href={left.settings}>{codespaceName ?? short}'s settings</a>.
            </>
          ) : left.failed ? (
            <>
              <b>{short} couldn't start, so it isn't at work here.</b>{" "}
              <a href={agentPath(left.login)}>Its page</a> says why, and starts
              it again. What you do in its folder is yours.
            </>
          ) : (
            <>
              <b>{short} isn't at work here, and this is the folder it left.</b>{" "}
              What you do here is yours. Start it in{" "}
              {codespaceName ?? "this codespace"} again from{" "}
              <a href={agentPath(left.login)}>its page</a>, and it goes on from
              there.
            </>
          )}
          <details className="mc-left">
            <summary>{left.there.summary}</summary>
            {left.there.lines.map((line) => (
              <p key={line}>{line}</p>
            ))}
            {left.there.loose !== null && (
              <LooseLine
                loose={left.there.loose}
                onOpen={(path) => workspace.current?.openFile({ path })}
              />
            )}
            {left.there.saved.map(({ repository, path, branch }) => (
              <p key={path}>
                What it hadn't pushed to {repository ?? path} is saved there, on{" "}
                {repository === null ? (
                  branch
                ) : (
                  <a href={treePath(repository, branch)}>{branch}</a>
                )}
                .
              </p>
            ))}
          </details>
        </div>
      )}
      {whose.agent === undefined &&
        isOwn(whose) &&
        imageMissing !== undefined && (
          <ImageLine codespace={whose.codespace} missing={imageMissing} />
        )}
      <div className="mc-with">
        <Workspace
          ref={workspace}
          beside={following.beside}
          onTheirOwn={following.theirOwn}
          following={following.following}
          run={following.run}
          whose={whose}
          short={short}
          back={back}
          login={login}
          folder={folder}
          lately={lately}
          now={now}
          pushes={pushes === true}
          repo={repo}
          reach={
            stale !== undefined
              ? "unheard"
              : up.kind === "up" || up.kind === "offline"
                ? up.kind
                : "stopped"
          }
          held={held.map((a) => a.login)}
          its={whose.agent ?? itself?.login}
          showApp={
            (whose.agent ?? itself?.login) === undefined || trouble !== null
              ? undefined
              : {
                  short,
                  // What a person would type, theirs to send or change: an agent answers it with a picture.
                  ask: () =>
                    following.propose(
                      window.matchMedia("(max-width: 47.99rem)").matches
                        ? "Show me the app, as it looks on a phone."
                        : "Show me the app.",
                    ),
                }
          }
          askToPush={
            (whose.agent ?? itself?.login) === undefined
              ? undefined
              : { short, ask: following.propose }
          }
          asking={following.asking}
          onSession={setAtSession}
          onMemory={onMemory}
          starts={starts}
        />
        {following.words}
      </div>
    </div>
  );
}

// Following an agent at work in its machine (program#489): its face goes to the file it's writing in, the change
// lands there, and a command it runs shows with what it's for and how it ended. Nothing is played back that didn't
// happen, and the agent is given nothing to do for it: the machine tells the page (lib/workspace/follow.ts), and
// lib/workspace/pace.ts says when each thing shows. The connection is open only while the page is seen.
import {
  Fragment,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { accountPath, sessionPath, sessionsPath } from "../lib/format";
import {
  type AgentStands,
  type AskedHere,
  type SaidBefore,
  tellsOf,
  isPersons,
  machineUrl,
  shutFor,
  type Whose,
} from "../lib/machine-view";
import {
  Follower,
  type Command,
  type Now,
  inFolder,
  type Said,
} from "../lib/workspace/follow";
import { howHere, WAITS_FOR_YOU } from "../lib/workspace/doing";
import { Pace, type Sight } from "../lib/workspace/pace";
import { safeMarkdown } from "../lib/workspace/safe-markdown";
import { placeOf, travel } from "../lib/workspace/travel";
import { Ago } from "./Ago.tsx";
import { Ico } from "./workspace/Ico.tsx";
import { WriteToIt } from "./workspace/WriteToIt.tsx";
import type { AgentRun } from "./MachineShell.tsx";
import { Looked } from "./workspace/Looked.tsx";
import type { Beside, WorkspaceHandle } from "./workspace/Workspace.tsx";

/** What it's doing, as the line above its files says it. */
type Doing =
  | { readonly kind: "idle" }
  | { readonly kind: "thinking"; readonly since: number }
  | { readonly kind: "writing"; readonly what: string; readonly text: string }
  | { readonly kind: "running"; readonly command: Command }
  | {
      readonly kind: "ran";
      readonly command: Command;
      readonly failed: boolean;
    }
  | { readonly kind: "waiting"; readonly since: number }
  /** It has a question open for its person, and does nothing until it's answered. */
  | { readonly kind: "asking" }
  | { readonly kind: "away"; readonly why: string };

/** Where its face is: a file, or the command it's writing or running. */
type Face =
  | { readonly at: "file"; readonly path: string }
  | { readonly at: "run" }
  | undefined;

/** The command in front of the person: as it's written, while it runs, and how it ended. */
interface Run {
  readonly id: string;
  readonly text: string;
  readonly why: string | undefined;
  readonly writing: boolean;
  /** When it began, by the page's clock. */
  readonly began: number | undefined;
  readonly over:
    | { readonly result: string; readonly failed: boolean }
    | undefined;
}

const FILE_FACE = ".ws-face";
const RUN_FACE = ".fr-face";
/** Its machine has no session of it any more, which it may know some seconds before githost has it as ended. */
export const ENDING = "session ending";
/** Its words kept on the page, newest last. */
const WORDS = 40;
/** A page nobody is looking at lets go of the machine after this long, and joins as it is when seen again. */
const AWAY_MS = 60_000;

export interface Following {
  /** For workspace: whose face is on which file. */
  readonly beside: Beside | undefined;
  /** The line saying what it's doing. */
  readonly line: ReactNode;
  /** The command it's writing or running, with its face, while there is one. */
  readonly run: AgentRun | undefined;
  /** Whether the page goes where the agent goes. */
  readonly following: boolean;
  /** What it said, and what was written to it. */
  readonly words: ReactNode;
  /** How it is, as its machine says it: "working", "resting". Undefined until the machine has said. */
  readonly how: string | undefined;
  /** It has asked its person something, and goes on once they've answered. */
  readonly waitsForYou: boolean;
  /** It has a question open for its person, in its session. */
  readonly asking: boolean;
  /** What it's doing, for the page to draw by: `thinking` makes its face breathe. */
  readonly doing: Doing["kind"];
  /** The person went somewhere of their own: the page stops going after the agent. */
  readonly theirOwn: () => void;
  /** Puts words in the box that writes to it, for the person to send or change. */
  readonly propose: (text: string) => void;
}

export function useFollowing({
  whose,
  login,
  atSession,
  trouble,
  restarted,
  about,
  question,
  before,
  onTold,
  short,
  to,
  mark,
  workspace,
  root,
}: {
  whose: Whose;
  /** Who's looking. */
  login: string;
  /** Its session is in front of its person, and so is any question it has open. */
  atSession: boolean;
  /** Something keeps it from working or hearing, which the page says: "has finished its turn" beside it would mislead. */
  trouble: boolean;
  /** It's at work again, in a session this page doesn't follow. */
  restarted: boolean;
  /** How it is, as githost has it. */
  about: AgentStands | null | undefined;
  /** What it asked its person and they haven't answered, as githost has it. */
  question: AskedHere | undefined;
  /** What the two last said before the page was opened. */
  before: SaidBefore | undefined;
  /** Something was written to it from here. */
  onTold: () => void;
  short: string;
  /** The agent, `owner/name`: undefined in one's own files, and for one that has left. */
  to: string | undefined;
  mark: ReactNode;
  workspace: RefObject<WorkspaceHandle | null>;
  root: RefObject<HTMLElement | null>;
}): Following {
  const [face, setFace] = useState<Face>();
  const [doing, setDoing] = useState<Doing>({ kind: "idle" });
  const [following, setFollowing] = useState(true);
  const [run, setRun] = useState<Run>();
  const [said, setSaid] = useState<readonly Said[]>([]);
  const [folder, setFolder] = useState<string>();
  /** On a phone: the conversation, open over the view. */
  const [talk, setTalk] = useState(false);
  const [proposed, setProposed] = useState<{ readonly text: string }>();
  const [heardIt, setHeardIt] = useState(false);
  const commands = useRef(new Map<string, Command>());
  /** Its turn is over, so a command without an end was cut off and isn't running: it slept, or was stopped. */
  const turnOver = useRef(false);
  const askingNow = useRef(false);
  const from = useRef<DOMRect | undefined>(undefined);
  const followingNow = useRef(true);
  followingNow.current = following;

  /** Moves the face, keeping where it was so its way there can be shown. */
  const goTo = useCallback(
    (next: Face): void => {
      const el = root.current;
      if (el !== null)
        from.current =
          placeOf(el, RUN_FACE) ?? placeOf(el, FILE_FACE) ?? from.current;
      setFace(next);
    },
    [root],
  );

  const show = useCallback(
    (sight: Sight): void => {
      if (sight.kind === "look" || sight.kind === "change") {
        if (followingNow.current)
          workspace.current?.openFile({ path: sight.path, follow: true });
        goTo({ at: "file", path: sight.path });
        // What it ran before stays said on the line, and goes from in front of the files.
        setRun((had) => (had?.writing === true ? had : undefined));
        return;
      }
      const command = commands.current.get(sight.step);
      if (command === undefined) return;
      if (turnOver.current && command.over === undefined) return;
      goTo({ at: "run" });
      if (followingNow.current) workspace.current?.seeTerminals();
      setRun({
        id: command.id,
        text: command.text,
        why: command.why,
        writing: false,
        began: Date.now() - command.ranFor,
        over: sight.kind === "ran" ? command.over : undefined,
      });
      if (askingNow.current) return;
      if (sight.kind === "run") setDoing({ kind: "running", command });
      else setDoing({ kind: "ran", command, failed: sight.failed });
    },
    [workspace, goTo],
  );

  useEffect(() => {
    const follower = new Follower();
    const pace = new Pace();
    let socket: WebSocket | undefined;
    let timer: number | undefined;
    let leaving: number | undefined;
    let closed = false;
    let tries = 0;

    const step = (): void => {
      window.clearTimeout(timer);
      const next = pace.next(performance.now());
      if ("show" in next) {
        show(next.show);
        step();
      } else if (next.wait !== undefined)
        timer = window.setTimeout(step, next.wait);
    };

    /** The tool of what it's writing, as `now` last said: only a command's text goes in front. */
    let tool: string | undefined;
    const onNow = (now: Now): void => {
      tool = now.writing?.tool;
      turnOver.current = now.turn === undefined;
      if (turnOver.current)
        setRun((had) =>
          had?.writing === false && had.over === undefined ? undefined : had,
        );
      askingNow.current = now.asking;
      if (now.asking) {
        setDoing({ kind: "asking" });
        return;
      }
      setDoing((had) => {
        // Waiting on its model, after a call's result, is the pause in which it reads what came back: to
        // somebody watching, it's thinking. Only a turn that has ended is over.
        const pause = now.thinking ?? now.waiting;
        if (now.turn !== undefined && pause !== undefined)
          return { kind: "thinking", since: pause };
        // Its turn over, that stays said until the next begins.
        if (now.turn === undefined)
          return had.kind === "idle" || had.kind === "waiting"
            ? had
            : had.kind === "running"
              ? { kind: "idle" }
              : { kind: "waiting", since: Date.now() };
        const w = now.writing;
        if (w !== undefined) {
          if (had.kind === "writing") return had;
          const name = w.path?.split("/").pop();
          return {
            kind: "writing",
            what:
              w.tool === "Bash"
                ? "a command"
                : name !== undefined
                  ? `in ${name}`
                  : "a change",
            text: "",
          };
        }
        // What it's writing stays until the call it was for begins, or it stops writing.
        if (had.kind === "writing") return { kind: "idle" };
        if (
          had.kind === "thinking" ||
          had.kind === "waiting" ||
          had.kind === "asking"
        )
          return { kind: "idle" };
        return had;
      });
    };

    const hear = (message: unknown): void => {
      const heard = follower.hear(message);
      setHeardIt(true);
      if (heard.away !== undefined) {
        setDoing({ kind: "away", why: heard.away });
        return;
      }
      if (heard.folder !== undefined) setFolder(heard.folder);
      if (heard.said !== undefined) {
        const one = heard.said;
        setSaid((had) =>
          [...had.filter((w) => w.id !== one.id), one].slice(-WORDS),
        );
      }
      if (heard.command !== undefined) {
        const c = heard.command;
        commands.current.set(c.id, c);
        // It may have committed, which changes no file the page watches.
        if (c.over !== undefined) workspace.current?.changed();
        // Once it begins, the whole command takes the place of what was gathered as it was written, and it runs.
        setRun((had) =>
          had?.id === c.id
            ? {
                ...had,
                text: c.text,
                why: c.why,
                writing: false,
                began: had.began ?? Date.now() - c.ranFor,
                over: c.over,
              }
            : had,
        );
        if (c.over === undefined)
          setDoing((had) =>
            had.kind === "writing" ||
            (had.kind === "running" && had.command.id === c.id)
              ? { kind: "running", command: c }
              : had,
          );
      }
      if (heard.more !== undefined && tool === "Bash") {
        const { id, text, again } = heard.more;
        setDoing((had) => ({
          kind: "writing",
          what: "a command",
          text: (had.kind === "writing" && !again ? had.text : "") + text,
        }));
        if (followingNow.current) workspace.current?.seeTerminals();
        setRun((had) => ({
          id,
          text: (had?.id === id && !again ? had.text : "") + text,
          why: undefined,
          writing: true,
          began: undefined,
          over: undefined,
        }));
        setFace((had) => {
          if (had?.at === "run") return had;
          const el = root.current;
          if (el !== null)
            from.current = placeOf(el, FILE_FACE) ?? from.current;
          return { at: "run" };
        });
      }
      if (heard.now !== undefined) onNow(heard.now);
      if (heard.changed.length > 0) workspace.current?.changed(heard.changed);
      const at = performance.now();
      for (const s of heard.sights) pace.add(s, at);
      if (heard.sights.length > 0) step();
    };

    // A person's own files have nobody to follow: an agent there works in a folder of its own (`as`), whose paths
    // aren't these. Nor has a folder an agent left.
    if (isPersons(whose)) return;

    const connect = (): void => {
      const url = new URL(
        machineUrl(
          whose,
          "follow",
          whose.as === undefined ? {} : { session: whose.as },
        ),
        window.location.href,
      );
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const s = new WebSocket(url);
      socket = s;
      s.addEventListener("open", () => {
        tries = 0;
      });
      s.addEventListener("message", (e: MessageEvent<unknown>) => {
        if (typeof e.data === "string") hear(JSON.parse(e.data));
      });
      s.addEventListener("close", (e) => {
        if (closed || socket !== s || document.visibilityState === "hidden")
          return;
        if (shutFor(e) !== undefined) return;
        timer = window.setTimeout(
          connect,
          Math.min(30_000, 1000 * 2 ** tries++),
        );
      });
    };

    // Seen again, it joins the agent as it is now, without playing back what it missed.
    const seen = (): void => {
      window.clearTimeout(leaving);
      if (document.visibilityState === "hidden")
        leaving = window.setTimeout(() => {
          socket?.close();
          socket = undefined;
        }, AWAY_MS);
      else if (socket === undefined) connect();
    };

    connect();
    document.addEventListener("visibilitychange", seen);
    return () => {
      closed = true;
      window.clearTimeout(timer);
      window.clearTimeout(leaving);
      document.removeEventListener("visibilitychange", seen);
      socket?.close();
    };
  }, [whose, show, workspace, root]);

  // The face is drawn in its new place already; this shows the way it went.
  useLayoutEffect(() => {
    const el = root.current;
    if (el === null || face === undefined) return;
    void travel(el, face.at === "run" ? RUN_FACE : FILE_FACE, from.current);
  }, [face, root]);

  /** What it asked, or waits for, holds it asleep as much as awake. */
  const heldAsleep =
    doing.kind === "away" &&
    stateOf(doing.why) === "resting" &&
    about?.lasts === true;
  const its =
    doing.kind === "asking"
      ? WAITS_FOR_YOU
      : howHere(
          doing.kind === "waiting" || heldAsleep
            ? false
            : doing.kind === "idle" || doing.kind === "ran"
              ? undefined
              : true,
          about,
        );
  const how = !heardIt
    ? undefined
    : doing.kind === "away" && !heldAsleep
      ? stateOf(doing.why)
      : its.words;
  const latest = said.findLast((w) => w.by === "agent");
  /** On a phone, where its words aren't beside the files: what it asked, or its latest sentence. */
  const inShort =
    question !== undefined && question.text !== ""
      ? askingSentence(question.text)
      : question !== undefined
        ? `See what ${short} asked`
        : latest === undefined
          ? undefined
          : firstSentence(latest.text);
  const line = (
    <div className="fl" role="status" data-doing={doing.kind}>
      {/* In its place in a codespace, whether it's asleep is said beside its name. */}
      {(doing.kind === "away" && whose.as !== undefined) ||
      (doing.kind === "waiting" && trouble) ? (
        <p className="fl-w" />
      ) : (
        <Words doing={doing} short={short} />
      )}
      {doing.kind === "asking" && !atSession && (
        <button
          type="button"
          className="btn btn-sm btn-primary"
          onClick={() => workspace.current?.showSession()}
        >
          See the question
        </button>
      )}
      {inShort !== undefined && (
        // All of its words when pressed.
        <button
          type="button"
          className="fl-said"
          aria-expanded={talk}
          onClick={() => setTalk((t) => !t)}
        >
          <span>{inShort}</span>
          <Ico name="chevron-right" />
        </button>
      )}
      {inShort === undefined && to !== undefined && (
        <button
          type="button"
          className="btn btn-sm fl-write"
          aria-expanded={talk}
          onClick={() => setTalk((t) => !t)}
        >
          Write to {short}
        </button>
      )}
      {/* Only once it's been seen at work: before that there's nobody to follow (a person's own codespace). */}
      {!following && face !== undefined && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setFollowing(true);
            if (face.at === "file")
              workspace.current?.openFile({ path: face.path, follow: true });
            else workspace.current?.seeTerminals();
          }}
        >
          Follow {short}
        </button>
      )}
    </div>
  );
  return {
    beside:
      face?.at === "file"
        ? { path: face.path, face: mark, words: `${short} is here` }
        : undefined,
    line,
    run:
      run === undefined
        ? undefined
        : {
            id: run.id,
            face: mark,
            view: (
              <RunPanel
                run={{ ...run, text: inFolder(run.text, folder) }}
                short={short}
                asking={doing.kind === "asking"}
                face={face?.at === "run" ? mark : undefined}
              />
            ),
          },
    following,
    // With nothing said and nobody to write to it takes no room: an empty column reads as something missing.
    words:
      said.length === 0 && to === undefined ? undefined : (
        <WordsSaid
          said={said}
          login={login}
          to={to}
          as={whose.as}
          short={short}
          state={
            doing.kind === "asking" ? "waits for your answer" : (how ?? "")
          }
          inCommand={doing.kind === "running"}
          review={about?.review === true && doing.kind !== "asking"}
          later={
            doing.kind === "asking"
              ? `${short} reads this once you've answered its question.`
              : trouble && !restarted
                ? `This is kept, and ${short} reads it once it can work again.`
                : undefined
          }
          question={question}
          before={before}
          onTold={onTold}
          proposed={proposed}
          open={talk}
          onClose={() => setTalk(false)}
        />
      ),
    doing: doing.kind,
    how,
    waitsForYou: heardIt && (doing.kind !== "away" || heldAsleep) && its.yours,
    asking: doing.kind === "asking",
    theirOwn: () => setFollowing(false),
    propose: (text) => {
      setTalk(true);
      setProposed({ text });
    },
  };
}

/** The machine's reason as a state beside its name. Asleep or awake between turns, it's resting to its person. */
const stateOf = (why: string): string =>
  why === "no agent has a session here"
    ? ENDING
    : why === "the agent is asleep"
      ? "resting"
      : why.replace(/^the agent is /, "");

/** The caption: what it's doing, in words. Its command itself is in front, in the terminals. */
function Words({ doing, short }: { doing: Doing; short: string }): ReactNode {
  switch (doing.kind) {
    // The bar already says it's running: nothing more to say until it does something.
    case "idle":
      return <p className="fl-w" />;
    case "thinking":
      return (
        <p className="fl-w">
          {short} is thinking
          <span className="fl-dots" aria-hidden="true" />
        </p>
      );
    case "waiting":
      return <p className="fl-w">{short} has finished its turn.</p>;
    case "asking":
      return (
        <p className="fl-w">
          <b className="fl-asks">{short} waits for your answer.</b>
        </p>
      );
    case "away":
      return <p className="fl-w">{doing.why}</p>;
    case "writing":
      return (
        <p className="fl-w">
          {short} is writing {doing.what}
        </p>
      );
    case "running":
    case "ran":
      return (
        <p className="fl-w">
          <span className="fl-why">
            {doing.command.why ?? "It ran"}
            {doing.kind === "ran" &&
              (doing.failed ? (
                <b className="fl-bad"> failed</b>
              ) : (
                <b className="fl-good"> done</b>
              ))}
          </span>
        </p>
      );
  }
}

/** How long, as a clock reads it: 0:07. */
const clock = (ms: number): string => {
  const secs = Math.max(0, Math.floor(ms / 1000));
  return `${String(Math.floor(secs / 60))}:${String(secs % 60).padStart(2, "0")}`;
};

/** The command, in front: its reason, the text as the agent wrote it, how long it's run, and what came back. */
function RunPanel({
  run,
  short,
  asking,
  face,
}: {
  run: Run;
  short: string;
  /** It waits for its person's answer, so it isn't running yet. */
  asking: boolean;
  face: ReactNode;
}): ReactNode {
  const [now, setNow] = useState(() => Date.now());
  const running = run.began !== undefined && run.over === undefined;
  useEffect(() => {
    if (!running) return;
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [running]);
  const out = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const el = out.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, [run]);
  return (
    <section className="fr" aria-label={`${short}'s command`}>
      <header className="fr-h">
        <span className="fr-face">
          {face}
          <span className="sr-only">
            {face === undefined ? "" : `${short} is here: `}
          </span>
        </span>
        <b>
          {run.writing
            ? `${short} is writing a command`
            : (run.why ?? `${short} ran`)}
        </b>
        <span className="fr-state">
          {run.over !== undefined ? (
            run.over.failed ? (
              <b className="fl-bad">failed</b>
            ) : (
              <b className="fl-good">done</b>
            )
          ) : asking ? (
            "waits for your answer"
          ) : run.began !== undefined ? (
            `running, ${clock(now - run.began)}`
          ) : null}
        </span>
      </header>
      <pre className="fr-out" ref={out}>
        <span className="fr-cmd">
          <span className="fr-p" aria-hidden="true">
            ${" "}
          </span>
          {run.text}
          {run.writing && <span className="fr-caret" aria-hidden="true" />}
        </span>
        {run.over !== undefined && run.over.result !== "" && (
          <span className={run.over.failed ? "fr-res fr-failed" : "fr-res"}>
            {"\n"}
            {run.over.result}
          </span>
        )}
      </pre>
    </section>
  );
}

/** What it said and what was written to it, newest last, beside its files. */
function WordsSaid({
  said,
  login,
  to,
  as,
  short,
  state,
  inCommand,
  review,
  later,
  question,
  before,
  onTold,
  proposed,
  open,
  onClose,
}: {
  said: readonly Said[];
  login: string;
  /** The agent, `owner/name`, where the reader can write to it from here. */
  to: string | undefined;
  /** Its session, where the page is of one: in its place in a codespace. */
  as: string | undefined;
  short: string;
  /** How it is, in a word: on a phone this covers the line that says it. */
  state: string;
  /** It's in the middle of a command, and reads nothing until that's over, which may take minutes. */
  inCommand: boolean;
  /** It waits for the reader's review. */
  review: boolean;
  /** What keeps it from reading a message now, and when it will. */
  later: string | undefined;
  question: AskedHere | undefined;
  before: SaidBefore | undefined;
  onTold: () => void;
  /** Words for the box, put there from elsewhere on the page. */
  proposed: { readonly text: string } | undefined;
  /** Over the view, on a phone. */
  open: boolean;
  onClose: () => void;
}): ReactNode {
  const list = useRef<HTMLOListElement>(null);
  const [opened] = useState(() => Date.now());
  /** Sent from here and not yet heard: one asleep hears it once it's up, and it's shown as said then. */
  const [sent, setSent] = useState<
    readonly {
      readonly text: string;
      readonly words: string;
      /** The last thing said when it went, by its id: it stays under that, and what's said later goes under it. */
      readonly after: string | undefined;
    }[]
  >([]);
  const waiting = sent.filter(
    (m) => !said.some((w) => w.by !== "agent" && tellsOf(w.text, m.text)),
  );
  const untilOver =
    inCommand &&
    " It's in the middle of a command, and reads this when that ends.";
  const sentAfter = (id: string | undefined): ReactNode =>
    waiting.flatMap((m, i) =>
      // Its words are kept to the newest: under one that's gone, it was written before all that's left.
      (said.some((w) => w.id === m.after) ? m.after : undefined) === id
        ? [
            <li key={`sent-${String(i)}`} className="fw-to">
              <p className="fw-t">{m.text.trim()}</p>
              <p className="fw-who" role="status">
                {m.words}
                {untilOver}
              </p>
            </li>,
          ]
        : [],
    );
  /** The machine tells the last of it again as the page opens, and what it asked has a place of its own. */
  const earlier = (before?.said ?? []).filter(
    (b) =>
      ![...said.map((w) => w.text), question?.text ?? ""].some(
        (text) =>
          text !== "" &&
          (text.trim().startsWith(b.text.trim()) || tellsOf(text, b.text)),
      ),
  );
  /** Among what the machine tells, by when each was said: what it last said may be from before the reader's last words. */
  const earlierAt = (at: number): ReactNode =>
    earlier
      .filter((b) => {
        const i = said.findIndex((w) => b.at === null || w.at >= b.at);
        return (i === -1 ? said.length : i) === at;
      })
      .map((b) => (
        <li key={b.id} className={b.by === "agent" ? "fw-its" : "fw-to"}>
          <p className="fw-who">
            {b.by === "agent" ? short : `You wrote to ${short}`}
            {b.at !== null && (
              <>
                , <Ago at={b.at} />
              </>
            )}
          </p>
          {b.by === "agent" ? (
            <Its text={b.text} />
          ) : (
            <p className="fw-t">{b.text.trim()}</p>
          )}
          {b.unread && (
            <p className="fw-who">
              {short} hasn't read this yet.
              {untilOver}
            </p>
          )}
          {b.rest !== null && (
            <p className="fw-who">
              <a className="link" href={b.rest}>
                Read the rest in its session
              </a>
            </p>
          )}
        </li>
      ));
  /** The reader is at its newest words, so what makes the list longer keeps them in view. */
  const atEnd = useRef(true);
  const toEnd = useCallback((): void => {
    const el = list.current;
    if (el !== null) el.scrollTop = el.scrollHeight;
  }, []);
  useLayoutEffect(toEnd, [said, sent, toEnd]);
  const grew = useCallback((): void => {
    if (atEnd.current) toEnd();
  }, [toEnd]);
  return (
    <aside
      className={open ? "fw open" : "fw"}
      aria-label={`What ${short} said`}
    >
      <header className="fw-h">
        <p>
          <b>{short}</b> <span className="fw-who">{state}</span>
        </p>
        <button type="button" className="btn" onClick={onClose}>
          Close
        </button>
      </header>
      {before !== undefined && before.started !== null && (
        <details className="fw-job">
          <summary>
            Started with: <span>{firstSentence(before.started)}</span>
          </summary>
          <Its text={before.started} />
        </details>
      )}
      <ol
        ref={list}
        onScroll={(e) => {
          const el = e.currentTarget;
          atEnd.current = el.scrollHeight - el.scrollTop - el.clientHeight < 24;
        }}
      >
        {before !== undefined && before.said.length > 0 && (
          <li className="fw-who">
            <a className="link" href={before.all}>
              All your messages with {short}
            </a>
          </li>
        )}
        {said.map((w, i) => (
          <Fragment key={w.id}>
            {earlierAt(i)}
            {i === 0 && sentAfter(undefined)}
            <li className={w.by === "agent" ? "fw-its" : "fw-to"}>
              <p className="fw-who">
                {/* The machine tells of a message as the agent reads it. */}
                {w.by === "agent" ? short : `Written to ${short}, and read`}
                {/* What's from before says when: what comes while the page is open is of now. */}
                {w.at < opened && (
                  <>
                    {w.by === "agent" ? ", " : " "}
                    <Ago at={w.at} />
                  </>
                )}
              </p>
              {to !== undefined && w.session !== undefined && (
                <Looked
                  agent={to}
                  session={w.session}
                  pictures={w.pictures}
                  onShown={grew}
                />
              )}
              {to !== undefined && w.untold && (
                <p className="fw-who">
                  It looked at a picture.{" "}
                  <a
                    href={
                      as === undefined ? sessionsPath(to) : sessionPath(to, as)
                    }
                  >
                    See it in its session
                  </a>
                </p>
              )}
              {w.by === "agent" ? (
                <Its text={w.text} />
              ) : (
                <p className="fw-t">{w.text.trim()}</p>
              )}
            </li>
            {sentAfter(w.id)}
          </Fragment>
        ))}
        {earlierAt(said.length)}
        {said.length === 0 && sentAfter(undefined)}
        {said.length === 0 &&
          earlier.length === 0 &&
          waiting.length === 0 &&
          question === undefined && (
            <li className="fw-who">
              What {short} says while you're here shows here.
            </li>
          )}
      </ol>
      {to !== undefined && review && question === undefined && (
        <section className="fw-ask" aria-label={`What ${short} waits for`}>
          <p>
            <b>{short} waits for your review.</b>{" "}
            <a className="link" href={accountPath(to, "agent")}>
              Its page
            </a>{" "}
            has the pull request.
          </p>
        </section>
      )}
      {question !== undefined && (
        // Beside the box, and not among its words, which scroll on: it's what the reader is here for.
        <section className="fw-ask" aria-label={`What ${short} asked you`}>
          <p className="fw-who">{short} asked you</p>
          {question.text !== "" && <Its text={question.text} />}
          {question.on !== null && (
            <a className="link" href={question.on.href}>
              {question.on.name === "its page"
                ? "Read the rest on its page"
                : `See it on ${question.on.name}`}
            </a>
          )}
        </section>
      )}
      {to !== undefined && (
        <WriteToIt
          to={to}
          login={login}
          short={short}
          later={later}
          asked={question !== undefined}
          proposed={proposed}
          onSent={(text, words) => {
            setSent((had) => [...had, { text, words, after: said.at(-1)?.id }]);
            onTold();
          }}
        />
      )}
    </aside>
  );
}

/** An agent's words, drawn as the Markdown they are. */
function Its({ text }: { text: string }): ReactNode {
  const html = useMemo(() => safeMarkdown(text), [text]);
  return (
    <div
      className="markdown notes fw-md"
      dangerouslySetInnerHTML={{ __html: html }}
    />
  );
}

/** What it asked, for one line: its last question, or where it has no question mark, its first sentence. */
function askingSentence(text: string): string {
  const flat = text.replace(/\s+/g, " ").trim();
  const asked = flat.match(/[^.!?]*(?:[.!][^\s.!?][^.!?]*)*\?/g)?.at(-1);
  return firstSentence((asked ?? text).trim());
}

/** The first sentence of what it said, for one line, without Markdown's marks. */
function firstSentence(text: string): string {
  const one = (text.trim().split("\n")[0] ?? "")
    .replace(/^#+\s+/, "")
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/\*\*|`/g, "");
  const end = one.search(/[.!?](\s|$)/);
  return end > 0 ? one.slice(0, end + 1) : one;
}

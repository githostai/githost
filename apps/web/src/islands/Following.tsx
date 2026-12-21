// Following an agent at work in its machine (program#489): its face goes to the file it's writing in, the change
// lands there, and a command it runs shows with what it's for and how it ended. Nothing is played back that didn't
// happen, and the agent is given nothing to do for it: the machine tells the page (lib/workspace/follow.ts), and
// lib/workspace/pace.ts says when each thing shows. The connection is open only while the page is seen.
import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from "react";
import { machineUrl } from "../lib/machine-view";
import { Follower, type Command, type Now } from "../lib/workspace/follow";
import { Pace, type Sight } from "../lib/workspace/pace";
import { placeOf, travel } from "../lib/workspace/travel";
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
  | { readonly kind: "away"; readonly why: string };

/** Where its face is: a file, or the line that says what it's running. */
type Face =
  | { readonly at: "file"; readonly path: string }
  | { readonly at: "line" }
  | undefined;

const FILE_FACE = ".ws-face";
const LINE_FACE = ".fl-face";
/** A page nobody is looking at lets go of the machine after this long, and joins as it is when seen again. */
const AWAY_MS = 60_000;

export interface Following {
  /** For workspace: whose face is on which file. */
  readonly beside: Beside | undefined;
  /** The line saying what it's doing, with its face while it runs something. */
  readonly line: ReactNode;
  /** The person went somewhere of their own: the page stops going after the agent. */
  readonly theirOwn: () => void;
}

export function useFollowing({
  agent,
  short,
  mark,
  workspace,
  root,
}: {
  agent: string;
  short: string;
  mark: ReactNode;
  workspace: RefObject<WorkspaceHandle | null>;
  root: RefObject<HTMLElement | null>;
}): Following {
  const [face, setFace] = useState<Face>();
  const [doing, setDoing] = useState<Doing>({ kind: "idle" });
  const [following, setFollowing] = useState(true);
  const commands = useRef(new Map<string, Command>());
  const from = useRef<DOMRect | undefined>(undefined);
  const followingNow = useRef(true);
  followingNow.current = following;

  /** Moves the face, keeping where it was so its way there can be shown. */
  const goTo = useCallback(
    (next: Face): void => {
      const el = root.current;
      if (el !== null)
        from.current =
          placeOf(el, LINE_FACE) ?? placeOf(el, FILE_FACE) ?? from.current;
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
        return;
      }
      const command = commands.current.get(sight.step);
      if (command === undefined) return;
      goTo({ at: "line" });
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

    const onNow = (now: Now): void => {
      setDoing((had) => {
        if (now.waiting !== undefined)
          return { kind: "waiting", since: now.waiting };
        if (now.thinking !== undefined)
          return { kind: "thinking", since: now.thinking };
        // Its turn over, that stays said until the next begins.
        if (now.turn === undefined)
          return had.kind === "idle" || had.kind === "waiting"
            ? had
            : { kind: "waiting", since: Date.now() };
        // What it's writing stays until the call it was for begins, or it stops writing.
        if (had.kind === "writing" && !now.writing) return { kind: "idle" };
        if (had.kind === "thinking" || had.kind === "waiting")
          return { kind: "idle" };
        return had;
      });
    };

    const hear = (message: unknown): void => {
      const heard = follower.hear(message);
      if (heard.away !== undefined) {
        setDoing({ kind: "away", why: heard.away });
        return;
      }
      if (heard.command !== undefined)
        commands.current.set(heard.command.id, heard.command);
      if (heard.more !== undefined) {
        const { text } = heard.more;
        setDoing((had) => ({
          kind: "writing",
          what: "a command",
          text: (had.kind === "writing" ? had.text : "") + text,
        }));
      }
      if (heard.now !== undefined) onNow(heard.now);
      if (heard.changed.length > 0) workspace.current?.changed();
      const at = performance.now();
      for (const s of heard.sights) pace.add(s, at);
      if (heard.sights.length > 0) step();
    };

    const connect = (): void => {
      const url = new URL(machineUrl(agent, "follow"), window.location.href);
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const s = new WebSocket(url);
      socket = s;
      s.addEventListener("open", () => {
        tries = 0;
      });
      s.addEventListener("message", (e: MessageEvent<unknown>) => {
        if (typeof e.data === "string") hear(JSON.parse(e.data));
      });
      s.addEventListener("close", () => {
        if (closed || socket !== s || document.visibilityState === "hidden")
          return;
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
  }, [agent, show, workspace]);

  // The face is drawn in its new place already; this shows the way it went.
  useLayoutEffect(() => {
    const el = root.current;
    if (el === null || face === undefined) return;
    void travel(el, face.at === "line" ? LINE_FACE : FILE_FACE, from.current);
  }, [face, root]);

  const faceEl = (
    <span className="fl-face" title={`${short} is here`}>
      {mark}
      <span className="sr-only">{short}: </span>
    </span>
  );
  const line = (
    <div className="fl" role="status" data-doing={doing.kind}>
      {face?.at === "line" ? faceEl : <span className="fl-gap" />}
      <Words doing={doing} short={short} />
      {!following && (
        <button
          type="button"
          className="btn btn-sm"
          onClick={() => {
            setFollowing(true);
            if (face?.at === "file")
              workspace.current?.openFile({ path: face.path, follow: true });
          }}
        >
          Back to {short}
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
    theirOwn: () => setFollowing(false),
  };
}

function Words({ doing, short }: { doing: Doing; short: string }): ReactNode {
  switch (doing.kind) {
    case "idle":
      return <p className="fl-w">{short}</p>;
    case "thinking":
      return (
        <p className="fl-w">
          {short} is thinking
          <span className="fl-dots" aria-hidden="true" />
        </p>
      );
    case "waiting":
      return <p className="fl-w">{short} has finished its turn.</p>;
    case "away":
      return <p className="fl-w">{doing.why}</p>;
    case "writing":
      return (
        <p className="fl-w">
          {short} is writing {doing.what}
          {doing.text !== "" && <code className="fl-c">{doing.text}</code>}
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
          <code className="fl-c">{doing.command.text}</code>
        </p>
      );
  }
}

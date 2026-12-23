// One live terminal (xterm.js) on one WebSocket (`/-/machine/shell`, lib/machine.ts). The terminal is the machine's
// and goes on without the page: this joins it, is drawn its whole screen first, and joins it again when the
// connection drops. Binary frames are its bytes both ways; text frames are JSON, listed in githostd's
// machine_door.rs. How much has been drawn goes back as `ack`, or the machine stops sending.
//
// Watching and typing are two states. Opening one takes no focus, and Tab goes past it; pressing its button or the
// terminal itself hands it the keyboard, every key, Tab and Esc included, until F6 or Ctrl+Shift+Enter
// gives it back (a Mac's F6 wants Fn). Its colors are githost's own tokens, read from the page, in light and in
// dark. A screen reader hears output as it comes (xterm's screen reader mode).
//
// Signing in to Claude is what it's held to (program#474). Claude Code prints a link too long for one row, breaks it
// itself, and marks each row with the whole address (OSC 8), so any row opens it, in one press. "c to copy" there is
// OSC 52. What's pasted goes to the terminal and nowhere else: never logged or shown by the page, nor kept past the
// few seconds a terminal takes to connect or to answer (lib/typed-in.ts).
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { shutFor } from "../lib/machine-view";
import { RENEWING } from "../lib/newer";
import { copyOf, linkOf, localPortOf } from "../lib/terminal-copy";
import { type Typed, typedIn } from "../lib/typed-in";

/** One of the person's terminals on the machine, or the agent's session they've stepped into. */
export interface TerminalHere {
  readonly id: string;
  readonly title: string;
  readonly agent?: boolean | undefined;
  /** The agent's session it works as, as the machine says it: null, the machine's own. */
  readonly as?: string | null | undefined;
}

/** What the machine says of a terminal. */
interface Told {
  readonly terminal?: string;
  /** The machine's own time, to give back with what's typed (lib/typed-in.ts). */
  readonly now?: number;
  readonly took?: number;
  readonly refused?: boolean;
  readonly terminals?: readonly TerminalHere[];
  readonly size?: readonly [number, number];
  readonly ended?: boolean;
  readonly why?: string;
}

/**
 * Whether the machine a terminal is on can be reached: up, stopped with whatever ran in it, or on a computer that's
 * offline, where what ran may have gone on (a closed lid) or ended (githost-runner stopped).
 */
export type Reach = "up" | "unheard" | "stopped" | "offline";

const LOST: Record<Reach, (place: string) => string> = {
  // Whether what ran there goes on isn't known from here: its session may have been ended, or the machine's own
  // program started again. Joining it again tells, in a second or so.
  up: () =>
    "The connection dropped. This page joins the terminal again by itself.",
  unheard: () =>
    "The connection dropped. This page joins the terminal again by itself.",
  stopped: (place) =>
    `This terminal stopped with ${place}. A new one opens here once ${place} is running.`,
  offline: () =>
    "This terminal can't be reached while the computer is offline. This page joins the terminal again by itself once the computer is back.",
};

/** The lines above its screen that a terminal joined again brings back: githostd's HISTORY (screen.rs). */
const KEPT_LINES = 5_000;

interface Props {
  /** The socket's address on this site, without which terminal or its size. */
  url: string;
  /** Which to join: one's id, `new`, `agent` for its own session, or "" for the person's first. */
  join: string;
  /** Where it is, as the page says it: "lead's machine". */
  place: string;
  reach?: Reach | undefined;
  /** Its tab is the one showing. */
  shown: boolean;
  /** Opened by a press that asked for one, so it takes the keyboard. */
  take: boolean;
  /** Asked for from elsewhere on the page, such as by a key: it takes the keyboard once it shows, and says so. */
  wanted?: boolean | undefined;
  onTook?: (() => void) | undefined;
  /** Asked to end it, with whatever runs in it. */
  end: boolean;
  /** The button that hands it the keyboard: "Type in the terminal". */
  typeWords: string;
  /** What typing there does, while it's happening. */
  typingWords: string;
  /** Told which it joined, and all of them at each change. */
  onHere: (id: string) => void;
  onList: (all: readonly TerminalHere[]) => void;
  /** Whether what's typed gets there now: not while it opens, after a drop, or once it has ended. */
  onJoined?: ((joined: boolean) => void) | undefined;
  onEnded: (why: string | undefined) => void;
  /** A press on an address of the machine's own, which this browser can't open: the page shows what's on that port. */
  onLocal?: ((port: number) => void) | undefined;
}

/** Bytes drawn between one `ack` and the next: the machine sends 512 KB past the last. */
const ACK_EVERY = 64 << 10;
/**
 * Joining again after a drop: 1 s, then twice as long each time, to this. Each try comes out of
 * what the reader's open pages may ask for in an hour (docs/api/rate-limits.md), so a tab nobody is looking at doesn't try, and joins as soon as it's looked at again.
 */
const AGAIN_MS = 60_000;

/** A color the page computed, as the `#rrggbb` a program asks a terminal for. */
function hex(color: string): string {
  const c = document.createElement("canvas").getContext("2d");
  if (c === null) return "#000000";
  c.fillStyle = color;
  c.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0] = c.getImageData(0, 0, 1, 1).data;
  return `#${[r, g, b].map((n) => n.toString(16).padStart(2, "0")).join("")}`;
}

/**
 * The terminal's colors, from the page's tokens: the inset surface, ink, and the syntax colors for ANSI.
 * A token is `light-dark(…)`, which only a property resolves, so each is read through a probe's `color`.
 */
function theme(el: HTMLElement): ITheme {
  const probe = document.createElement("span");
  probe.hidden = true;
  el.append(probe);
  const v = (name: string) => {
    probe.style.color = `var(${name})`;
    return getComputedStyle(probe).color;
  };
  const colors = {
    background: v("--bg-inset"),
    foreground: v("--fg-default"),
    cursor: v("--fg-default"),
    cursorAccent: v("--bg-inset"),
    selectionBackground: v("--bg-selected"),
    black: v("--fg-default"),
    red: v("--syntax-deleted"),
    green: v("--syntax-string"),
    yellow: v("--syntax-type"),
    blue: v("--syntax-constant"),
    magenta: v("--syntax-function"),
    cyan: v("--syntax-tag"),
    white: v("--fg-muted"),
    brightBlack: v("--syntax-comment"),
    brightRed: v("--syntax-keyword"),
    brightGreen: v("--syntax-string"),
    brightYellow: v("--syntax-type"),
    brightBlue: v("--syntax-constant"),
    brightMagenta: v("--syntax-function"),
    brightCyan: v("--syntax-tag"),
    brightWhite: v("--fg-default"),
  } satisfies ITheme;
  probe.remove();
  return colors;
}

/**
 * What each key of the touch row sends: the bytes a keyboard's key would. Enter and the arrows lead, so a question is
 * answered from here with the phone's own keyboard down and the whole question in sight.
 */
const KEYS: readonly {
  readonly label: string;
  readonly name: string;
  readonly send: string;
}[] = [
  { label: "Enter", name: "Enter", send: "\r" },
  { label: "↑", name: "Up", send: "\x1b[A" },
  { label: "↓", name: "Down", send: "\x1b[B" },
  { label: "Esc", name: "Escape", send: "\x1b" },
  { label: "Tab", name: "Tab", send: "\t" },
  { label: "Ctrl‑C", name: "Control C", send: "\x03" },
  { label: "Ctrl‑D", name: "Control D", send: "\x04" },
  { label: "←", name: "Left", send: "\x1b[D" },
  { label: "→", name: "Right", send: "\x1b[C" },
  { label: "|", name: "Pipe", send: "|" },
  { label: "~", name: "Tilde", send: "~" },
  { label: "/", name: "Slash", send: "/" },
];

/** What the terminal says under itself, until the next press: a copy made, one waiting for a press, a paste refused. */
type Said =
  | { readonly kind: "copied" }
  | { readonly kind: "copy"; readonly text: string }
  | { readonly kind: "paste" };

/** Why there's nothing to type in, from what the machine said. */
function endedWords(why: string | undefined): string {
  if (why === undefined) return "This terminal has ended.";
  if (why.includes("asleep"))
    return "The agent isn't running, so there's no session to step into. Write to the agent and it goes on.";
  return "The agent has no session running here to step into.";
}

/** Whether this keyboard's copy and paste are Cmd's, leaving Ctrl to the terminal. */
const isMac = () => /Mac|iPhone|iPad/.test(navigator.userAgent);

/** Opens a link from the terminal in a tab of its own, which can't reach back to this one. */
function open(
  text: string,
  onLocal: ((port: number) => void) | undefined,
): void {
  const port = localPortOf(text);
  if (port !== null && onLocal !== undefined) return onLocal(port);
  const url = linkOf(text);
  if (url !== null) window.open(url, "_blank", "noopener,noreferrer");
}

export default function TerminalView({
  url: at,
  join,
  place,
  reach = "up",
  shown,
  take,
  end,
  typeWords,
  typingWords,
  onHere,
  onList,
  onJoined,
  wanted = false,
  onTook,
  onEnded,
  onLocal,
}: Props): ReactNode {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const sock = useRef<WebSocket | null>(null);
  const button = useRef<HTMLButtonElement>(null);
  const box = useRef<HTMLDivElement>(null);
  /** The foot, which says how to give the keyboard back: read out as typing begins. */
  const foot = useId();
  const on = useRef({ onHere, onList, onEnded, onLocal });
  on.current = { onHere, onList, onEnded, onLocal };
  /** It has been joined, so there's one there to join again. */
  const [been, setBeen] = useState(false);
  const [state, setState] = useState<"opening" | "open" | "lost" | "ended">(
    "opening",
  );
  const [why, setWhy] = useState<string | undefined>(undefined);
  /** Why githost closed it, in githost's words, where it did. */
  const [shut, setShut] = useState<string | undefined>(undefined);
  const [typing, setTyping] = useState(false);
  const [said, setSaid] = useState<Said | null>(null);
  /** What became of anything typed that the machine hasn't said it has (lib/typed-in.ts). */
  const [typed, setTyped] = useState<Typed>("none");
  const typeAgain = useRef(() => {});
  const answered = useRef<() => boolean>(() => false);
  const type = useRef<(text: string) => void>(() => {});
  /** Its computer was found offline, and nothing has come from it since, though the connection still looks open. */
  const [silent, setSilent] = useState(false);
  /** The address of the link under the pointer, as a browser shows a page's. */
  const [link, setLink] = useState<string | null>(null);

  useEffect(() => {
    const el = host.current;
    if (el === null) return;
    const mono = getComputedStyle(el).getPropertyValue("--font-mono").trim();
    const over = (_: MouseEvent, text: string) => setLink(linkOf(text));
    const away = () => setLink(null);
    const t = new Terminal({
      fontFamily: mono !== "" ? mono : "monospace",
      fontSize: 13,
      lineHeight: 1.25,
      cursorBlink: false,
      cursorStyle: "block",
      scrollback: 10_000,
      screenReaderMode: true,
      theme: theme(el),
      // A program picks its grays for a background it guesses: whatever it picks stays readable on ours.
      minimumContrastRatio: 4.5,
      allowProposedApi: false,
      // Links a program marks itself. Left to itself, xterm asks first, in a browser's warning box.
      linkHandler: {
        activate: (_, text) => open(text, on.current.onLocal),
        hover: over,
        leave: away,
      },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    // Addresses a program only prints, wrapped or not.
    t.loadAddon(
      new WebLinksAddon((_, text) => open(text, on.current.onLocal), {
        hover: over,
        leave: away,
      }),
    );
    t.open(el);
    f.fit();
    term.current = t;
    fit.current = f;
    // Tab goes past it: its button hands over the keyboard, and so does pressing it.
    const keys = el.querySelector<HTMLElement>(".xterm-helper-textarea");
    if (keys !== null) {
      keys.tabIndex = -1;
      // Focus lands in xterm's own textarea, so that's what the foot describes: a screen reader reads it on entry.
      keys.setAttribute("aria-describedby", foot);
    }
    const took = () => setTyping(true);
    const gave = () => setTyping(false);
    keys?.addEventListener("focus", took);
    keys?.addEventListener("blur", gave);

    t.parser.registerOscHandler(52, (payload) => {
      const text = copyOf(payload);
      if (text !== null)
        // A browser may want the press to be on the page's own button (Safari does): then there is one.
        void navigator.clipboard.writeText(text).then(
          () => setSaid({ kind: "copied" }),
          () => setSaid({ kind: "copy", text }),
        );
      return true;
    });

    const mac = isMac();
    t.attachCustomKeyEventHandler((e) => {
      if (e.type !== "keydown") return true;
      setSaid(null);
      // The page's own key: it puts the terminal away, and a shell would get a stray character.
      if (e.ctrlKey && e.key === "`") return false;
      if (e.key === "F6" || (e.ctrlKey && e.shiftKey && e.key === "Enter")) {
        e.preventDefault();
        t.blur();
        // Its button comes back as it stops. A touch screen shows none, so there it's the terminal's own box.
        window.requestAnimationFrame(() => {
          button.current?.focus();
          if (document.activeElement !== button.current) box.current?.focus();
        });
        return false;
      }
      // Ctrl+V pastes, and Ctrl+C copies what's selected, as in the terminals people have on Windows and Linux.
      // Returning false leaves the key to the browser, whose own paste and copy xterm takes.
      if (!mac && e.ctrlKey && !e.altKey && !e.metaKey && !e.shiftKey) {
        const key = e.key.toLowerCase();
        if (key === "v") return false;
        if (key === "c" && t.hasSelection()) {
          window.setTimeout(() => t.clearSelection());
          return false;
        }
      }
      return true;
    });

    let which = join;
    let ended = false;
    let tries = 0;
    let again = 0;
    const send = (o: object): void => {
      const ws = sock.current;
      if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify(o));
    };
    const colors = (): void => {
      const { foreground = "", background = "" } = theme(el);
      send({
        colors: { foreground: hex(foreground), background: hex(background) },
      });
    };
    const keep = typedIn({
      send: (bytes) => {
        const ws = sock.current;
        if (ws?.readyState === WebSocket.OPEN) ws.send(bytes);
      },
      knowing: (now) => send({ now }),
      told: setTyped,
    });
    type.current = (text) => {
      // Ended, there's nothing it could go to.
      if (!ended) keep.typed(text);
    };
    answered.current = keep.settled;
    typeAgain.current = () => {
      keep.again();
      t.focus();
    };
    const connect = (): void => {
      again = 0;
      const url = new URL(at, location.href);
      if (which !== "") url.searchParams.set("terminal", which);
      url.searchParams.set("cols", String(t.cols));
      url.searchParams.set("rows", String(t.rows));
      url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
      const ws = new WebSocket(url);
      ws.binaryType = "arraybuffer";
      sock.current = ws;
      let drawn = 0;
      let acked = 0;
      let first = true;
      ws.onopen = () => {
        setState("open");
        setBeen(true);
        colors();
        // One joined has the size it was last given, which may have been another window's.
        send({ resize: [t.cols, t.rows] });
      };
      ws.onmessage = (m) => {
        keep.heard();
        setSilent(false);
        if (m.data instanceof ArrayBuffer) {
          const bytes = new Uint8Array(m.data);
          // The first is the whole screen: what was drawn before the drop goes.
          if (first) t.reset();
          first = false;
          tries = 0;
          t.write(bytes, () => {
            drawn += bytes.length;
            if (drawn - acked < ACK_EVERY || ws.readyState !== WebSocket.OPEN)
              return;
            acked = drawn;
            ws.send(JSON.stringify({ ack: drawn }));
          });
          return;
        }
        const told = JSON.parse(String(m.data)) as Told;
        if (told.terminal !== undefined) {
          which = told.terminal;
          keep.opened(told.now);
          on.current.onHere(told.terminal);
        }
        if (told.took !== undefined && told.now !== undefined)
          keep.took({
            took: told.took,
            now: told.now,
            refused: told.refused === true,
          });
        if (told.terminals !== undefined) on.current.onList(told.terminals);
        // Another window of theirs may have given it its size: it's drawn at that one, here too.
        if (told.size !== undefined) t.resize(told.size[0], told.size[1]);
        if (told.ended === true) {
          ended = true;
          keep.stop();
          setWhy(told.why);
          setState("ended");
          on.current.onEnded(told.why);
        }
      };
      ws.onclose = (e) => {
        if (ended || sock.current !== ws) return;
        const closed = shutFor(e);
        if (closed !== undefined) {
          ended = true;
          keep.stop();
          setShut(closed);
          setState("ended");
          return;
        }
        keep.dropped();
        setState("lost");
        again = window.setTimeout(
          () => {
            // Hidden, it holds off: `again` stays set, and rejoin takes it from there.
            if (!document.hidden) connect();
          },
          Math.min(AGAIN_MS, 1000 * 2 ** tries++),
        );
      };
    };
    // Looked at again, or back online, while it waits to join: it joins now.
    const rejoin = (): void => {
      if (document.hidden || again === 0) return;
      window.clearTimeout(again);
      tries = 0;
      connect();
    };
    document.addEventListener("visibilitychange", rejoin);
    window.addEventListener("focus", rejoin);
    window.addEventListener("online", rejoin);
    connect();
    if (take) t.focus();
    const data = t.onData((d) => type.current(d));
    // Its size is what fits here, asked for only when that changes: asking at every change would have two
    // windows on one terminal answer each other for ever. Turned to again (`back`), it takes its size back from
    // another window of theirs that's narrower or wider, such as a phone.
    let fitted = "";
    const refit = (back = false): void => {
      const d = f.proposeDimensions();
      if (
        d === undefined ||
        !Number.isFinite(d.cols) ||
        !Number.isFinite(d.rows)
      )
        return;
      const now = `${String(d.cols)}x${String(d.rows)}`;
      if (now === (back ? `${String(t.cols)}x${String(t.rows)}` : fitted))
        return;
      fitted = now;
      t.resize(d.cols, d.rows);
      send({ resize: [d.cols, d.rows] });
    };
    // Fitting changes the terminal's size, so it waits for the next frame rather than resizing inside
    // the observer's own callback (which WebKit reports as a loop).
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => refit());
    });
    observer.observe(el);
    const turnedTo = (): void => {
      if (document.visibilityState === "visible") refit(true);
    };
    keys?.addEventListener("focus", turnedTo);
    window.addEventListener("focus", turnedTo);
    document.addEventListener("visibilitychange", turnedTo);
    // The page's scheme can change under it: the terminal follows.
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const recolor = () => {
      t.options.theme = theme(el);
      colors();
    };
    scheme.addEventListener("change", recolor);
    return () => {
      scheme.removeEventListener("change", recolor);
      observer.disconnect();
      keys?.removeEventListener("focus", turnedTo);
      window.removeEventListener("focus", turnedTo);
      document.removeEventListener("visibilitychange", turnedTo);
      cancelAnimationFrame(frame);
      data.dispose();
      keep.stop();
      window.clearTimeout(again);
      document.removeEventListener("visibilitychange", rejoin);
      window.removeEventListener("focus", rejoin);
      window.removeEventListener("online", rejoin);
      keys?.removeEventListener("focus", took);
      keys?.removeEventListener("blur", gave);
      const ws = sock.current;
      sock.current = null;
      ws?.close();
      t.dispose();
    };
    // Which one it joined, and how it was opened, are fixed for its life: another is another of these.
  }, [at]);

  useEffect(() => {
    if (shown) fit.current?.fit();
  }, [shown]);

  useEffect(() => {
    if (!wanted || !shown) return;
    term.current?.focus();
    onTook?.();
  }, [wanted, shown, onTook]);

  useEffect(() => {
    setSilent(reach === "offline");
  }, [reach]);

  const tell = useRef(onJoined);
  tell.current = onJoined;
  useEffect(() => {
    tell.current?.(state === "open");
  }, [state]);

  // The page may read itself again under a terminal (lib/renew.ts) only where joining it again shows all that's
  // here now: not what the page says of typing that didn't go in, nor one that's over, nor where they'd scrolled to.
  // On a codespace that fell asleep, what the terminal last said is worth more than a newer page.
  const settled = useRef(false);
  settled.current = state === "open" && said === null;
  useEffect(() => {
    const hold = (e: Event): void => {
      const b = term.current?.buffer.active;
      if (
        !settled.current ||
        !answered.current() ||
        b === undefined ||
        b.viewportY < b.baseY ||
        b.baseY > KEPT_LINES ||
        term.current?.hasSelection() === true
      )
        e.preventDefault();
    };
    document.addEventListener(RENEWING, hold);
    return () => document.removeEventListener(RENEWING, hold);
  }, []);

  // Said once it's joined, and again if the connection dropped before it was heard.
  useEffect(() => {
    if (end && state === "open") sock.current?.send('{"end":true}');
  }, [end, state]);

  /** What a touch keyboard lacks: the clipboard, asked for by the press. */
  const paste = () => {
    setSaid(null);
    void navigator.clipboard.readText().then(
      (text) => {
        term.current?.paste(text);
      },
      () => setSaid({ kind: "paste" }),
    );
  };

  /** Whether a key pressed now is taken. */
  const takes =
    state === "open" && !silent && typed !== "unsent" && typed !== "unsure";

  return (
    <div
      className="mc-shellbox"
      hidden={!shown}
      data-renew-keeps="What's running in a terminal here carries on."
    >
      {/* Named, since on a touch screen giving the keyboard back lands here. */}
      <div
        ref={box}
        className="mc-xterm"
        role="group"
        aria-label={`Terminal on ${place}`}
        tabIndex={-1}
      >
        <div ref={host} className="mc-xterm-in" />
        {(state !== "open" || silent) && (
          <p className="mc-term-state" role="status">
            {state === "open"
              ? typed === "unsent" || typed === "unsure"
                ? // The note under it says what's left to do.
                  "This terminal can't be reached while the computer is offline."
                : "This terminal can't be reached while the computer is offline. The terminal goes on by itself once the computer is back."
              : state === "opening"
                ? `Opening a terminal on ${place}…`
                : state === "lost"
                  ? !been && reach === "up"
                    ? "The terminal didn't open. This page tries again by itself."
                    : LOST[reach](place)
                  : (shut ?? endedWords(why))}
            {typed === "waits" &&
              state !== "open" &&
              reach !== "stopped" &&
              " What you've typed goes in then."}
          </p>
        )}
        {link !== null && (
          <p className="mc-link mono" aria-hidden="true">
            {link}
          </p>
        )}
      </div>
      {typed === "waits" && state === "open" && (
        <div className="mc-said" role="status">
          <p>
            The terminal isn't answering. What you typed goes in if it answers
            in the next few seconds, and not after that.
          </p>
        </div>
      )}
      {(typed === "unsent" || typed === "unsure") && (
        <div className="mc-said" role="status">
          <p>
            {typed === "unsent"
              ? "What you typed last didn't go in: the terminal took too long to answer. Check the line before you go on."
              : "The connection dropped as you typed, so some of it may be missing. Check the line before you go on."}
          </p>
          {state === "open" && !silent && (
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => typeAgain.current()}
            >
              Go on typing
            </button>
          )}
        </div>
      )}
      {said !== null && (
        <div className="mc-said" role="status">
          {said.kind === "copied" && <p>Copied</p>}
          {said.kind === "copy" && (
            <>
              <p>Copy what the terminal offered?</p>
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => {
                  void navigator.clipboard.writeText(said.text).then(
                    () => setSaid({ kind: "copied" }),
                    () => setSaid(null),
                  );
                  term.current?.focus();
                }}
              >
                Copy
              </button>
            </>
          )}
          {said.kind === "paste" && (
            <label>
              Your browser kept the clipboard to itself. Paste here instead:
              <input
                type="text"
                autoComplete="off"
                autoCapitalize="off"
                spellCheck={false}
                autoFocus
                onPaste={(e) => {
                  e.preventDefault();
                  term.current?.paste(e.clipboardData.getData("text/plain"));
                  setSaid(null);
                  term.current?.focus();
                }}
              />
            </label>
          )}
        </div>
      )}
      <p className="mc-term-f" id={foot}>
        {typing ? (
          <>
            {typingWords} <kbd>Ctrl</kbd> <kbd>Shift</kbd> <kbd>Enter</kbd> or{" "}
            <kbd>F6</kbd> gives the keyboard back.
          </>
        ) : (
          <button
            ref={button}
            type="button"
            className="btn btn-sm"
            // Lost, what's typed would go nowhere, and the terminal says so above.
            disabled={state === "ended" || state === "lost"}
            onClick={() => typeAgain.current()}
          >
            {typeWords}
          </button>
        )}
      </p>
      <div
        className="mc-keys"
        role="group"
        aria-label="Keys for the terminal"
        // A press leaves the focus where it is: the phone's keyboard stays up, or stays down.
        onMouseDown={(e) => e.preventDefault()}
      >
        {KEYS.map((k) => (
          <button
            key={k.label}
            type="button"
            aria-label={k.name}
            // With nothing joined a press would go nowhere, and it isn't kept for later.
            disabled={!takes}
            onClick={() => type.current(k.send)}
          >
            {k.label}
          </button>
        ))}
        <button type="button" disabled={!takes} onClick={paste}>
          Paste
        </button>
      </div>
    </div>
  );
}

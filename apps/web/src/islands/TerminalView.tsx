// One live terminal (xterm.js) on one WebSocket (`/-/machine/shell`, lib/machine.ts): its bytes both ways as binary
// frames, a text frame `{"resize":[cols,rows]}` when its place on the page changes. Every page that shows a terminal
// uses this one. Its colors are githost's own tokens, read from the page, in light and in dark. Every key goes to the
// terminal, Tab and Esc included, so F6 is the keyboard's way out to the page; a screen reader hears output as it
// comes (xterm's screen reader mode).
//
// Signing in to Claude is what it's held to (program#474). Claude Code prints a link too long for one row, breaks it
// itself, and marks each row with the whole address (OSC 8), so any row opens it, in one press. "c to copy" there is
// OSC 52. What's pasted goes to the terminal and nowhere else: never logged, kept or shown by the page.
import { FitAddon } from "@xterm/addon-fit";
import { WebLinksAddon } from "@xterm/addon-web-links";
import { Terminal, type ITheme } from "@xterm/xterm";
import "@xterm/xterm/css/xterm.css";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { copyOf, linkOf } from "../lib/terminal-copy";

interface Props {
  /** The socket's address on this site, without its size. */
  url: string;
  /** Where it is, as the page says it: "lead's codespace". */
  place: string;
  /** The one showing, of several in one place. */
  shown: boolean;
  /** Filling the page, or beside something: it fits again when this changes. */
  full: boolean;
  /** Told its size, in columns and rows, at the start and at each change. */
  onSize?: ((cols: number, rows: number) => void) | undefined;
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

/** What each key of the touch row sends: the bytes a keyboard's key would. */
const KEYS: readonly {
  readonly label: string;
  readonly name: string;
  readonly send: string;
}[] = [
  { label: "Esc", name: "Escape", send: "\x1b" },
  { label: "Tab", name: "Tab", send: "\t" },
  { label: "Ctrl‑C", name: "Control C", send: "\x03" },
  { label: "Ctrl‑D", name: "Control D", send: "\x04" },
  { label: "↑", name: "Up", send: "\x1b[A" },
  { label: "↓", name: "Down", send: "\x1b[B" },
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

/** Whether this keyboard's copy and paste are Cmd's, leaving Ctrl to the terminal. */
const isMac = () => /Mac|iPhone|iPad/.test(navigator.userAgent);

/** Opens a link from the terminal in a tab of its own, which can't reach back to this one. */
function open(text: string): void {
  const url = linkOf(text);
  if (url !== null) window.open(url, "_blank", "noopener,noreferrer");
}

export default function TerminalView({
  url: at,
  place,
  shown,
  full,
  onSize,
}: Props): ReactNode {
  const host = useRef<HTMLDivElement>(null);
  const term = useRef<Terminal | null>(null);
  const fit = useRef<FitAddon | null>(null);
  const sock = useRef<WebSocket | null>(null);
  const sized = useRef(onSize);
  sized.current = onSize;
  const [state, setState] = useState<"opening" | "open" | "closed">("opening");
  const [said, setSaid] = useState<Said | null>(null);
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
        activate: (_, text) => open(text),
        hover: over,
        leave: away,
      },
    });
    const f = new FitAddon();
    t.loadAddon(f);
    // Addresses a program only prints, wrapped or not.
    t.loadAddon(
      new WebLinksAddon((_, text) => open(text), { hover: over, leave: away }),
    );
    t.open(el);
    f.fit();
    term.current = t;
    fit.current = f;
    sized.current?.(t.cols, t.rows);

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
      // F6 leaves the terminal for the page.
      if (e.key === "F6") {
        t.blur();
        document
          .querySelector<HTMLElement>(".mc-seg [aria-selected='true']")
          ?.focus();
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

    const url = new URL(at, location.href);
    url.searchParams.set("cols", String(t.cols));
    url.searchParams.set("rows", String(t.rows));
    url.protocol = url.protocol === "https:" ? "wss:" : "ws:";
    const ws = new WebSocket(url);
    ws.binaryType = "arraybuffer";
    sock.current = ws;
    const encode = new TextEncoder();
    ws.onopen = () => {
      setState("open");
      t.focus();
    };
    ws.onmessage = (m) => {
      if (m.data instanceof ArrayBuffer) t.write(new Uint8Array(m.data));
      else if (typeof m.data === "string") t.write(m.data);
    };
    ws.onclose = () => {
      setState("closed");
      t.write("\r\n\x1b[2m[This shell has ended.]\x1b[0m\r\n");
    };
    const typed = t.onData((d) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(encode.encode(d));
    });
    const resized = t.onResize(({ cols, rows }) => {
      sized.current?.(cols, rows);
      if (ws.readyState === WebSocket.OPEN)
        ws.send(JSON.stringify({ resize: [cols, rows] }));
    });
    // Fitting changes the terminal's size, so it waits for the next frame rather than resizing inside
    // the observer's own callback (which WebKit reports as a loop).
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => f.fit());
    });
    observer.observe(el);
    // The page's scheme can change under it: the terminal follows.
    const scheme = matchMedia("(prefers-color-scheme: dark)");
    const recolor = () => {
      t.options.theme = theme(el);
    };
    scheme.addEventListener("change", recolor);
    return () => {
      scheme.removeEventListener("change", recolor);
      observer.disconnect();
      cancelAnimationFrame(frame);
      typed.dispose();
      resized.dispose();
      ws.close();
      t.dispose();
    };
  }, [at]);

  useEffect(() => {
    if (shown) {
      fit.current?.fit();
      term.current?.focus();
    }
  }, [shown, full]);

  /** What a touch keyboard lacks: the clipboard, asked for by the press. */
  const paste = () => {
    setSaid(null);
    void navigator.clipboard.readText().then(
      (text) => {
        term.current?.paste(text);
        term.current?.focus();
      },
      () => setSaid({ kind: "paste" }),
    );
  };

  return (
    <div className="mc-shellbox" hidden={!shown}>
      {state === "opening" && (
        <p className="mc-term-state" role="status">
          Opening a shell in {place}…
        </p>
      )}
      {state === "closed" && (
        <p className="mc-term-state" role="status">
          This shell has ended. Open another with +.
        </p>
      )}
      <div className="mc-xterm">
        <div ref={host} className="mc-xterm-in" />
        {link !== null && (
          <p className="mc-link mono" aria-hidden="true">
            {link}
          </p>
        )}
      </div>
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
      <div
        className="mc-keys"
        role="group"
        aria-label="Keys a touch keyboard lacks"
      >
        <button type="button" className="mc-key-paste" onClick={paste}>
          Paste
        </button>
        {KEYS.map((k) => (
          <button
            key={k.label}
            type="button"
            aria-label={k.name}
            onClick={() => {
              const ws = sock.current;
              if (ws !== null && ws.readyState === WebSocket.OPEN)
                ws.send(new TextEncoder().encode(k.send));
              term.current?.focus();
            }}
          >
            {k.label}
          </button>
        ))}
      </div>
    </div>
  );
}

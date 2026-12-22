// One open file's page (program#489): an editor for text, and a look at what isn't: an image, a log that follows itself.
// Markdown is read first, as it's meant to be, with Edit beside it.
import DOMPurify from "dompurify";
import { marked } from "marked";
import {
  lazy,
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { bytes, relative } from "../../lib/format";
import {
  live,
  LIVE_FOR_MS,
  lookOf,
  machineUrl,
  readChecked,
  SHOW_BYTES,
  splitPath,
  TAIL_BYTES,
  type Whose,
} from "../../lib/machine-view";
import type { DraftAt } from "../../lib/workspace/drafts";
import { readFile, type Read } from "../../lib/workspace/files";
import { Lines, type ChangedFile } from "../MachineChanges.tsx";
import type { FileState, OpenFile } from "./CodeEditor.tsx";
import { Ico } from "./Ico.tsx";
import { reason, takeHref } from "./machine-calls.ts";

// The editor is fetched when a file is first opened, and not with the page.
const CodeEditor = lazy(() => import("./CodeEditor.tsx"));

/** Where in a file to open it. `n` counts up, so the same place can be asked for again. */
export interface At {
  readonly line: number;
  readonly end?: number | undefined;
  readonly n: number;
}

function Crumb({ path }: { path: string }): ReactNode {
  const { dir, name } = splitPath(path);
  return (
    <p className="ws-crumb" title={path}>
      {dir !== "" && <span>{dir}/</span>}
      <b>{name}</b>
    </p>
  );
}

function TakeOut({ whose, path }: { whose: Whose; path: string }): ReactNode {
  return (
    <a
      className="mc-take"
      href={takeHref(whose, path, false)}
      download
      title={`Download ${splitPath(path).name}`}
    >
      <Ico name="download" />
    </a>
  );
}

interface Props {
  whose: Whose;
  path: string;
  login: string;
  /** The machine is down. */
  stopped: boolean;
  shown: boolean;
  at: At | undefined;
  elsewhere: DraftAt | undefined;
  /** Opened by the page on arriving, as it was left: nobody asked for it just now. */
  arriving: boolean;
  /** What's changed in it since the default branch, if anything is. */
  change: { readonly clone: string; readonly file: ChangedFile } | undefined;
  /** Counts up each time it's to open on what changed in it. */
  toChanges: number;
  /** Counts up each time the keyboard is to go in it. */
  focus: number;
  onState: (path: string, state: FileState) => void;
  ref: Ref<FileHandle>;
}

/** Whether this file is edited here, going by its name; its bytes have the last word. */
const typedIn = (path: string): boolean => {
  const look = lookOf(path);
  return (
    look === "text" ||
    look === "markdown" ||
    path.toLowerCase().endsWith(".svg")
  );
};

/** A file open in a tab, and asking it to look again when its folder shows it. */
export interface FileHandle extends OpenFile {
  there: () => void;
}

export function FileView(p: Props): ReactNode {
  return typedIn(p.path) ? (
    <TextFile {...p} />
  ) : (
    <Viewed ref={p.ref} whose={p.whose} path={p.path} shown={p.shown} />
  );
}

/** Its text as it's meant to be read, its text to type in, or the lines that changed since the default branch. */
type View = "read" | "edit" | "changes";
const VIEW_NAMES: Readonly<Record<View, string>> = {
  read: "Read",
  edit: "Edit",
  changes: "What changed",
};

function TextFile({
  whose,
  path,
  login,
  stopped,
  shown,
  at,
  focus,
  change,
  toChanges,
  elsewhere,
  arriving,
  onState,
  ref,
}: Props): ReactNode {
  const isMd = lookOf(path) === "markdown";
  const { name } = splitPath(path);
  const [read, setRead] = useState<Read | undefined>();
  const [chosen, setView] = useState<View>(
    toChanges > 0 ? "changes" : isMd && at === undefined ? "read" : "edit",
  );
  // What it was opened on can go, once the change is undone or on the default branch.
  const view = chosen === "changes" && change === undefined ? "edit" : chosen;
  const reading = view === "read";
  const [state, setState] = useState<FileState | undefined>();
  const [text, setText] = useState("");
  const editor = useRef<OpenFile>(null);
  /** The newest the machine has said of it while there was no editor to tell. */
  const heard = useRef<string | null | undefined>(undefined);
  /** Whether it has been read as there, so that one gone is told from one not made yet. */
  const [wasThere, setWasThere] = useState(false);
  const goneNow = useRef(false);
  useEffect(() => {
    goneNow.current = read?.kind === "gone";
    if (read !== undefined && read.kind !== "gone") setWasThere(true);
  }, [read]);
  /** Read again, by itself, for a file that wasn't there: following opens one as the agent starts to make it. */
  const readAgain = useCallback((): void => {
    if (!goneNow.current) return;
    goneNow.current = false;
    void readFile(whose, path, "again").then(setRead);
  }, [whose, path]);
  useEffect(() => {
    const run = { gone: false };
    void (async () => {
      let r = await readFile(whose, path, arriving ? "arriving" : "asked");
      // It changed while it was being read: what was read is already old.
      if (
        r.kind === "text" &&
        heard.current !== undefined &&
        heard.current !== r.etag
      )
        r = await readFile(whose, path, "again");
      heard.current = undefined;
      if (!run.gone) setRead(r);
    })();
    return () => {
      run.gone = true;
    };
    // Read once, however it came to be open.
  }, [whose, path]);
  // Sent to a line: that's in the text, not in what's read.
  useEffect(() => {
    if (at === undefined) return;
    setView("edit");
    editor.current?.goTo(at.line, at.end);
  }, [at]);
  useEffect(() => {
    if (toChanges > 0) setView("changes");
  }, [toChanges]);
  // Words left in another window are offered where they'd go.
  useEffect(() => {
    if (elsewhere !== undefined) setView("edit");
  }, [elsewhere]);
  useEffect(() => {
    if (focus > 0) editor.current?.focus();
  }, [focus]);
  useImperativeHandle(
    ref,
    () => ({
      save: async () => editor.current?.save(),
      changed: (etag) => {
        if (editor.current === null) {
          heard.current = etag;
          if (etag !== null) readAgain();
        } else editor.current.changed(etag);
      },
      there: readAgain,
      goTo: (line, end) => editor.current?.goTo(line, end),
      focus: () => editor.current?.focus(),
    }),
    [readAgain],
  );
  const views: readonly View[] = [
    ...(isMd && read?.kind === "text" ? (["read"] as const) : []),
    "edit",
    ...(change === undefined ? [] : (["changes"] as const)),
  ];
  const html = useMemo(
    () =>
      reading && read?.kind === "text"
        ? sanitized(marked.parse(text, { async: false, gfm: true }))
        : "",
    [reading, read, text],
  );
  return (
    <div className="ws-file" hidden={!shown}>
      <div className="ws-fhead">
        <Crumb path={path} />
        {views.length > 1 && (
          <div className="mc-fseg" role="group" aria-label="Show">
            {views.map((v) => (
              <button
                key={v}
                type="button"
                aria-pressed={view === v}
                onClick={() => {
                  // What changed is read from the file, so what's typed goes into it first.
                  if (v === "changes") void editor.current?.save();
                  setView(v);
                }}
              >
                {VIEW_NAMES[v]}
              </button>
            ))}
          </div>
        )}
        {state?.unsaved === true && (
          <button
            type="button"
            className="btn btn-sm btn-primary"
            // Pressing it would leave the editor, which saves; once is enough.
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => void editor.current?.save()}
          >
            Save
          </button>
        )}
        <TakeOut whose={whose} path={path} />
      </div>
      {view === "changes" && change !== undefined && (
        <div className="ws-diff">
          <Lines
            whose={whose}
            clone={change.clone}
            file={change.file}
            onLine={(line) => {
              setView("edit");
              editor.current?.goTo(line);
              editor.current?.focus();
            }}
          />
        </div>
      )}
      {read === undefined && <p className="ws-note">Reading {name}…</p>}
      {read?.kind === "failed" && (
        <p className="ws-note" role="alert">
          Couldn't read {name}. {read.why}{" "}
          <button
            type="button"
            className="btn-link"
            onClick={() => {
              setRead(undefined);
              void readFile(whose, path, "asked").then(setRead);
            }}
          >
            Try again
          </button>
        </p>
      )}
      {read?.kind === "gone" && view !== "changes" && (
        <p className="ws-note">
          {wasThere
            ? `${name} isn't there any more.`
            : `${name} isn't there yet. It opens here once it's made.`}
        </p>
      )}
      {read?.kind === "not-text" && (
        <p className="ws-note">
          {name} isn't text, so it can't be edited here ({bytes(read.size)}).
          Download it to open it on your computer.
        </p>
      )}
      {read?.kind === "too-big" && (
        <p className="ws-note">
          {name} is {bytes(read.size)}, more than the {bytes(SHOW_BYTES)} this
          editor opens. An editor in the terminal can, or download it.
        </p>
      )}
      {read?.kind === "text" && (
        <>
          {reading && (
            <article
              className="markdown ws-md"
              dangerouslySetInnerHTML={{ __html: html }}
            />
          )}
          <Suspense
            fallback={
              view === "edit" ? (
                <p className="ws-note">Opening the editor…</p>
              ) : null
            }
          >
            <CodeEditor
              ref={editor}
              whose={whose}
              path={path}
              login={login}
              stopped={stopped}
              shown={view === "edit"}
              at={at}
              focus={focus > 0}
              first={read}
              elsewhere={elsewhere}
              onState={(where, s) => {
                setState(s);
                onState(where, s);
              }}
              {...(isMd ? { onText: setText } : {})}
            />
          </Suspense>
        </>
      )}
    </div>
  );
}

/**
 * Markdown made safe to show: DOMPurify after marked, and only images carried in the file itself
 * (`data:`). One pointing anywhere else would load from the viewer's browser, telling that host who
 * is reading; it shows as its alt text instead.
 */
function sanitized(html: string): string {
  const keep = (node: Element): void => {
    if (node.tagName !== "IMG") return;
    const src = node.getAttribute("src") ?? "";
    if (src.startsWith("data:image/")) return;
    node.replaceWith(document.createTextNode(node.getAttribute("alt") ?? ""));
  };
  DOMPurify.addHook("afterSanitizeAttributes", keep);
  try {
    return DOMPurify.sanitize(html);
  } finally {
    DOMPurify.removeHook("afterSanitizeAttributes", keep);
  }
}

/** Between two reads of a log that never stops, and after one that failed. */
const LOG_GAP_MS = 5_000;
const LOG_AGAIN_MS = 30_000;

/** A file that's looked at and not typed in: an image, a log that follows itself, or one that isn't text. */
export function Viewed({
  whose,
  path,
  shown,
  ref,
}: {
  whose: Whose;
  path: string;
  shown: boolean;
  ref: Ref<FileHandle>;
}): ReactNode {
  const look = lookOf(path);
  const { name } = splitPath(path);
  const [state, setState] = useState<
    | { readonly kind: "loading" }
    | { readonly kind: "failed"; readonly why: string }
    | {
        readonly kind: "text";
        readonly text: string;
        readonly size: number;
        readonly mtime: number;
        readonly from: number;
      }
    | {
        readonly kind: "image";
        readonly url: string;
        readonly size: number;
        readonly mtime: number;
      }
  >({ kind: "loading" });
  const [following, setFollowing] = useState(true);
  const [fresh, setFresh] = useState(0);
  const logRef = useRef<HTMLPreElement>(null);

  // The first read: the whole file up to 1 MiB, or a log's last 64 KiB.
  useEffect(() => {
    // Whether this read was given up (another file opened), checked after each wait.
    const run: { gone: boolean; url: string } = { gone: false, url: "" };
    const given = (): boolean => run.gone;
    void (async () => {
      const tail = look === "log";
      const read = await readChecked(
        machineUrl(
          whose,
          "file",
          tail
            ? { path, offset: String(-TAIL_BYTES), length: String(TAIL_BYTES) }
            : { path, offset: "0", length: String(SHOW_BYTES) },
        ),
      );
      if (given()) return;
      if (!read.ok)
        return setState({
          kind: "failed",
          why:
            read.res === undefined
              ? "It arrived damaged twice. Try opening it again."
              : await reason(read.res),
        });
      const { res, bytes } = read;
      const size = Number(res.headers.get("x-size") ?? 0);
      const mtime = Number(res.headers.get("x-mtime") ?? 0);
      if (look === "image") {
        run.url = URL.createObjectURL(
          new Blob([bytes], {
            type: path.toLowerCase().endsWith(".svg") ? "image/svg+xml" : "",
          }),
        );
        if (!given()) setState({ kind: "image", url: run.url, size, mtime });
        return;
      }
      const text = new TextDecoder().decode(bytes);
      if (!given())
        setState({
          kind: "text",
          text,
          size,
          mtime,
          from: tail ? Math.max(0, size - TAIL_BYTES) : 0,
        });
    })();
    return () => {
      run.gone = true;
      if (run.url !== "") URL.revokeObjectURL(run.url);
    };
  }, [whose, path, look]);

  /** Counts the times the machine has said the log changed, and the last of them that was read for. */
  const [news, setNews] = useState(0);
  const readFor = useRef(0);
  const readAt = useRef(0);
  const reading = useRef(false);
  const [failed, setFailed] = useState(false);
  useImperativeHandle(
    ref,
    () => ({
      save: () => Promise.resolve(),
      changed: (etag) => {
        if (etag !== null) setNews((n) => n + 1);
      },
      there: () => undefined,
      goTo: () => undefined,
      focus: () => undefined,
    }),
    [],
  );
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    const look = (): void => setSeen(document.visibilityState === "visible");
    document.addEventListener("visibilitychange", look);
    return () => document.removeEventListener("visibilitychange", look);
  }, []);

  // A log follows itself: what was written since, read when the machine says there's more. A quiet one asks nothing,
  // its next line shows at once, and one that never stops is read every few seconds.
  useEffect(() => {
    if (look !== "log" || state.kind !== "text") return;
    if (!following || !shown || !seen) return;
    if (reading.current || readFor.current === news) return;
    const after = readAt.current + (failed ? LOG_AGAIN_MS : LOG_GAP_MS);
    const t = window.setTimeout(
      () => {
        reading.current = true;
        readAt.current = Date.now();
        void (async () => {
          const read = await readChecked(
            machineUrl(whose, "file", {
              path,
              offset: String(state.size),
              length: String(SHOW_BYTES),
            }),
          );
          reading.current = false;
          setFailed(!read.ok);
          // Not there, or damaged twice: asked again from the same place.
          if (!read.ok) return setState({ ...state });
          const { res, bytes } = read;
          const size = Number(res.headers.get("x-size") ?? state.size);
          const more = new TextDecoder().decode(bytes);
          readFor.current = news;
          if (more !== "")
            setFresh(more.split("\n").filter((l) => l !== "").length);
          setState({
            ...state,
            text: state.text + more,
            size,
            mtime: Number(res.headers.get("x-mtime") ?? state.mtime),
          });
        })();
      },
      Math.max(0, after - Date.now()),
    );
    return () => window.clearTimeout(t);
  }, [whose, path, look, state, following, shown, seen, news, failed]);

  // "Being written" goes when it stops being: nothing else draws a quiet log again.
  const [, setQuiet] = useState(0);
  const mtime = state.kind === "text" ? state.mtime : 0;
  useEffect(() => {
    if (look !== "log" || !live(mtime, Date.now())) return;
    const t = window.setTimeout(
      () => setQuiet((n) => n + 1),
      Math.max(0, mtime + LIVE_FOR_MS - Date.now()) + 100,
    );
    return () => window.clearTimeout(t);
  }, [look, mtime]);

  // Following keeps the newest line in view; scrolling up pauses it.
  useEffect(() => {
    const el = logRef.current;
    if (look === "log" && following && el !== null)
      el.scrollTop = el.scrollHeight;
  }, [look, following, state]);

  const lines =
    state.kind === "text" && look === "log" ? state.text.split("\n") : [];
  if (lines.at(-1) === "") lines.pop();

  return (
    <section className="ws-viewed" aria-label={name} hidden={!shown}>
      <div className="ws-fhead">
        <Crumb path={path} />
        {state.kind !== "loading" && state.kind !== "failed" && (
          <span className="mc-fmeta">
            {look === "log" && live(state.mtime, Date.now()) ? (
              <>
                <span className="mc-pulse" aria-hidden="true" />
                being written ·{" "}
              </>
            ) : null}
            {bytes(state.size)}
            {look !== "log" && state.mtime > 0
              ? ` · changed ${relative(state.mtime)}`
              : ""}
          </span>
        )}
        {look === "log" && (
          <div className="mc-fseg" role="group" aria-label="Following">
            <button
              type="button"
              aria-pressed={following}
              onClick={() => setFollowing(true)}
            >
              Following
            </button>
            <button
              type="button"
              aria-pressed={!following}
              onClick={() => setFollowing(false)}
            >
              Pause
            </button>
          </div>
        )}
        <TakeOut whose={whose} path={path} />
      </div>
      <div className="ws-viewed-in">
        {state.kind === "loading" && (
          <p className="mc-loading">Reading {name}…</p>
        )}
        {state.kind === "failed" && (
          <p className="mc-failed">
            Couldn't read {name}. {state.why}
          </p>
        )}
        {state.kind === "image" && (
          <img className="mc-img" src={state.url} alt={name} />
        )}
        {state.kind === "text" && look === "log" && (
          <>
            {state.from > 0 && (
              <p className="mc-skip">
                Showing the last {bytes(state.size - state.from)}.{" "}
                <a href={takeHref(whose, path, false)} download>
                  Take out the whole log
                </a>
              </p>
            )}
            <pre
              ref={logRef}
              className="mc-log"
              tabIndex={0}
              aria-label={`${name}, newest at the foot`}
              onScroll={(e) => {
                const el = e.currentTarget;
                const atFoot =
                  el.scrollHeight - el.scrollTop - el.clientHeight < 24;
                if (!atFoot && following) setFollowing(false);
              }}
            >
              {lines.map((l, i) => (
                <span
                  key={i}
                  className={
                    i >= lines.length - fresh ? "mc-ll fresh" : "mc-ll"
                  }
                >
                  {l}
                  {"\n"}
                </span>
              ))}
            </pre>
            <p className="mc-tail">
              {following
                ? "Following new lines as they're written"
                : "Paused. Press Following to catch up."}
            </p>
          </>
        )}
        {state.kind === "text" && look === "binary" && (
          <p className="mc-binary">
            {name} isn't text. Take it out to open it on your computer.
          </p>
        )}
      </div>
    </section>
  );
}

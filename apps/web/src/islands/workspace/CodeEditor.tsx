// One file open to be worked on (program#489). The editor is CodeMirror (lib/workspace/editor.ts); this holds what makes
// it safe to share: what you type is kept in this tab at once and goes into the file when you save or leave the editor,
// a save is made only onto the file you had, and somebody else's change comes in around yours as it happens.
import { EditorView } from "@codemirror/view";
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
  type ReactNode,
  type Ref,
} from "react";
import { relative } from "../../lib/format";
import { splitPath, type Whose, whoseKey } from "../../lib/machine-view";
import {
  editorState,
  wrapsIn,
  firstClash,
  goTo,
  languageOf,
  openClashes,
  putBack,
  putIn,
  sawThem,
  unseen,
} from "../../lib/workspace/editor";
import {
  DraftSender,
  letGo,
  readDraft,
  thisWindow,
  type DraftAt,
} from "../../lib/workspace/drafts";
import { readFile, saveFile, type Read } from "../../lib/workspace/files";
import {
  arrived,
  opened,
  puttingBack,
  saved,
  type Ends,
  type SharedFile,
  type TakenOut,
} from "../../lib/workspace/shared-file";
import { RENEWING } from "../../lib/newer";
import { drop, keep, kept } from "../../lib/workspace/unsaved";

/** What the workspace asks of an open file. */
export interface OpenFile {
  /** Put what's typed into the file, as leaving the editor does. */
  save: () => Promise<void>;
  /** The machine says it changed; null is gone. */
  changed: (etag: string | null) => void;
  goTo: (line: number, end?: number) => void;
  focus: () => void;
}

/** What its tab says: whether it's all in the file, and whether it waits for a choice. */
export interface FileState {
  readonly unsaved: boolean;
  readonly choose: boolean;
  /** The version the page has, for hearing about others. */
  readonly etag: string | undefined;
}

interface Props {
  whose: Whose;
  path: string;
  /** Who's looking: what they type is kept under their name. */
  login: string;
  /** The machine is down, which the page says over everything: a save that waits for it isn't said again here. */
  stopped: boolean;
  shown: boolean;
  /** Where to open it, from 1. */
  at?: { readonly line: number; readonly end?: number | undefined } | undefined;
  /** Whether the keyboard goes in it as it opens. */
  focus: boolean;
  /** Read already, so that it isn't read twice. */
  first: Extract<Read, { kind: "text" }>;
  /** Words this person left unsaved in it from another window. */
  elsewhere: DraftAt | undefined;
  onState: (path: string, state: FileState) => void;
  /** The text as it is now, for a page that shows it another way. */
  onText?: ((text: string) => void) | undefined;
  ref: Ref<OpenFile>;
}

/** Why it isn't in the file, where it's more than not having been saved yet. */
type Trouble =
  | { readonly kind: "failed"; readonly why: string }
  | { readonly kind: "gone" }
  | { readonly kind: "signed-out" }
  /** The browser wouldn't keep it either. */
  | { readonly kind: "not-kept" };

export default function CodeEditor({
  whose,
  path,
  login,
  stopped,
  shown,
  at,
  focus,
  first,
  elsewhere,
  onState,
  onText,
  ref,
}: Props): ReactNode {
  const box = useRef<HTMLDivElement>(null);
  const root = useRef<HTMLElement>(null);
  const view = useRef<EditorView | undefined>(undefined);
  const file = useRef<SharedFile>(opened(first.text, first.etag));
  const ends = useRef<Ends>(first.ends);
  const saving = useRef<Promise<void> | undefined>(undefined);
  const keeping = useRef<number | undefined>(undefined);
  const [unsaved, setUnsaved] = useState(false);
  /** Saved just now, and not typed in since: said, as the dot going from the tab is easy to miss. */
  const [justSaved, setJustSaved] = useState(false);
  const [choose, setChoose] = useState(0);
  const [came, setCame] = useState(0);
  const [firstCame, setFirstCame] = useState(0);
  const [trouble, setTrouble] = useState<Trouble | undefined>();
  const [out, setOut] = useState<TakenOut | undefined>();
  const [asked, setAsked] = useState(elsewhere);
  useEffect(() => setAsked(elsewhere), [elsewhere]);
  const [etag, setEtag] = useState(first.etag);
  const { name } = splitPath(path);

  const text = (): string => view.current?.state.doc.toString() ?? first.text;

  /** Keep what's typed in the tab, or let it go once the file has it. */
  const keepNow = useCallback((): void => {
    window.clearTimeout(keeping.current);
    keeping.current = undefined;
    if (view.current === undefined) return;
    const now = view.current.state.doc.toString();
    if (now === file.current.inFile)
      drop(sessionStorage, whoseKey(whose), path);
    else if (
      !keep(sessionStorage, whoseKey(whose), path, {
        login,
        file: file.current,
        text: now,
        tab: thisWindow(),
      })
    )
      setTrouble({ kind: "not-kept" });
  }, [whose, path, login]);

  /** And on the machine, soon after: once it's in the file, that copy goes. */
  const madeSender = useRef<DraftSender | undefined>(undefined);
  const sender = useCallback(
    (): DraftSender => (madeSender.current ??= new DraftSender(whose, path)),
    [whose, path],
  );
  const sending = useRef<number | undefined>(undefined);
  const byHand = useRef(false);
  const sendSoon = useCallback(
    (typed: boolean): void => {
      byHand.current ||= typed;
      sending.current ??= window.setTimeout(() => {
        sending.current = undefined;
        const now = view.current?.state.doc.toString();
        const { inFile, etag: tag } = file.current;
        if (now === undefined || now === inFile) return;
        void sender().send(tag, { base: inFile, text: now }, byHand.current);
        byHand.current = false;
      }, 1500);
    },
    [sender],
  );

  // Closing the window takes the tab's copy with it, so the browser asks first while the machine hasn't these words: it
  // doesn't answer, or they were typed a moment ago.
  useEffect(() => {
    const ask = (e: BeforeUnloadEvent): void => {
      const now = view.current?.state.doc.toString();
      if (now === undefined || now === file.current.inFile) return;
      if (!sender().has(now)) e.preventDefault();
    };
    // Read again by itself, the page would meet the same question (lib/renew.ts): it waits for the file to be saved.
    const hold = (e: Event): void => {
      const now = view.current?.state.doc.toString();
      if (now !== undefined && now !== file.current.inFile) e.preventDefault();
    };
    window.addEventListener("beforeunload", ask);
    document.addEventListener(RENEWING, hold);
    return () => {
      window.removeEventListener("beforeunload", ask);
      document.removeEventListener(RENEWING, hold);
    };
  }, [sender]);

  const tell = useRef(onText);
  tell.current = onText;
  const look = useCallback((): void => {
    const v = view.current;
    if (v === undefined) return;
    tell.current?.(v.state.doc.toString());
    const differs = v.state.doc.toString() !== file.current.inFile;
    setUnsaved(differs);
    if (differs) setJustSaved(false);
    setChoose(openClashes(v.state));
    const places = unseen(v.state);
    setCame(places.length);
    const [first_] = places;
    setFirstCame(first_ === undefined ? 0 : v.state.doc.lineAt(first_).number);
  }, []);

  const early = useRef<{ theirs: string; tag: string } | undefined>(undefined);
  const bringIn = useCallback(
    (theirs: string, tag: string): void => {
      const v = view.current;
      // Heard before the editor is made, which is usual when following opens a file just as it changes.
      if (v === undefined) {
        early.current = { theirs, tag };
        return;
      }
      const a = arrived(file.current, v.state.doc.toString(), theirs, tag);
      file.current = a.file;
      setEtag(tag);
      putIn(v, a.changes, a.clashes);
      if (a.takenOut !== undefined) setOut(a.takenOut);
      keepNow();
      sendSoon(false);
      look();
    },
    [keepNow, look, sendSoon],
  );

  const save = useCallback(async (): Promise<void> => {
    // One at a time: a second waits for the first, then saves what's been typed since.
    while (saving.current !== undefined) await saving.current;
    const run = async (): Promise<void> => {
      for (let tries = 0; tries < 6; tries++) {
        const v = view.current;
        if (v === undefined) return;
        const now = v.state.doc.toString();
        if (now === file.current.inFile || openClashes(v.state) > 0) return;
        const r = await saveFile(
          whose,
          path,
          now,
          ends.current,
          file.current.etag,
        );
        if (r.kind === "changed") {
          bringIn(r.text, r.etag);
          continue;
        }
        if (r.kind === "saved") {
          sender().forget();
          file.current = saved(file.current, now, r.etag);
          setEtag(r.etag);
          setTrouble(undefined);
          keepNow();
          look();
          setJustSaved(true);
        } else setTrouble(r);
        return;
      }
      setTrouble({
        kind: "failed",
        why: "Somebody keeps changing this file just as it's saved.",
      });
    };
    saving.current = run();
    try {
      await saving.current;
    } finally {
      saving.current = undefined;
    }
  }, [whose, path, bringIn, keepNow, look]);

  // The newest `save`, for the editor's own keys, which are set once.
  const saveNow = useRef(save);
  saveNow.current = save;

  useEffect(() => {
    const parent = box.current;
    if (parent === null) return;
    const left = kept(sessionStorage, whoseKey(whose), path, login);
    if (left !== undefined) file.current = left.file;
    const run = { gone: false };
    const prose = /\.(md|markdown|txt)$/i.test(path);
    // Code wraps only where it has little room, which changes as an app shows beside it.
    const room = new ResizeObserver(() => {
      if (!prose && view.current !== undefined)
        wrapsIn(view.current, parent.clientWidth);
    });
    room.observe(parent);
    const given = (): boolean => run.gone;
    void (async () => {
      const language = await languageOf(path).catch(() => []);
      if (given()) return;
      const v = new EditorView({
        parent,
        state: editorState(
          {
            path,
            text: left?.text ?? first.text,
            wrap: prose,
            onSave: () => {
              const c = firstClash(v.state);
              if (c !== undefined)
                v.dispatch({
                  selection: { anchor: c },
                  effects: EditorView.scrollIntoView(c, { y: "center" }),
                });
              else void saveNow.current();
            },
            onUpdate: (_state, typed) => {
              if (typed) {
                keeping.current ??= window.setTimeout(keepNow, 300);
                sendSoon(true);
              }
              look();
            },
          },
          language,
        ),
      });
      view.current = v;
      if (!prose) wrapsIn(v, parent.clientWidth);
      // What they left here, brought up to what the file is now.
      if (left !== undefined && left.file.inFile !== first.text)
        bringIn(first.text, first.etag);
      const heard = early.current;
      early.current = undefined;
      if (heard !== undefined && heard.tag !== file.current.etag)
        bringIn(heard.theirs, heard.tag);
      if (left !== undefined) {
        // The copy there from before the reload is under the name this window had then.
        if (left.tab !== undefined) sender().takeOver(left.tab);
        sendSoon(false);
      }
      look();
      if (at !== undefined) goTo(v, at.line, at.end);
      if (focus) v.focus();
    })();
    return () => {
      run.gone = true;
      room.disconnect();
      keepNow();
      view.current?.destroy();
      view.current = undefined;
    };
    // An editor is made once for a file and then kept: the page gives each file one of its own by its key.
    // `first` and `at` are where it began.
  }, []);

  // The tab going away keeps what's typed, whatever was still waiting to be.
  useEffect(() => {
    window.addEventListener("pagehide", keepNow);
    return () => window.removeEventListener("pagehide", keepNow);
  }, [keepNow]);

  // Not in the file because the machine couldn't be reached: tried again when the connection is back, and now and then.
  useEffect(() => {
    if (trouble?.kind !== "failed") return;
    const again = (): void => void saveNow.current();
    const t = window.setInterval(again, 15_000);
    window.addEventListener("online", again);
    return () => {
      window.clearInterval(t);
      window.removeEventListener("online", again);
    };
  }, [trouble]);

  const say = useRef(onState);
  say.current = onState;
  useEffect(() => {
    say.current(path, { unsaved, choose: choose > 0, etag });
  }, [path, unsaved, choose, etag]);

  useImperativeHandle(
    ref,
    () => ({
      save,
      changed: (tag) => {
        if (tag === null) {
          setTrouble({ kind: "gone" });
          return;
        }
        if (tag === file.current.etag || saving.current !== undefined) return;
        void (async () => {
          const r = await readFile(whose, path, "again");
          if (r.kind === "text" && r.etag !== file.current.etag) {
            ends.current = r.ends;
            setTrouble((had) => (had?.kind === "gone" ? undefined : had));
            bringIn(r.text, r.etag);
          } else if (r.kind === "gone") setTrouble({ kind: "gone" });
        })();
      },
      goTo: (line, end) => {
        if (view.current !== undefined) goTo(view.current, line, end);
      },
      focus: () => view.current?.focus(),
    }),
    [whose, path, bringIn, save],
  );

  /** Leaving the editor puts what's typed into the file; leaving the window, to read something else, doesn't. */
  const onLeave = (e: React.FocusEvent): void => {
    if (e.currentTarget.contains(e.relatedTarget)) return;
    window.setTimeout(() => {
      if (document.hasFocus()) void save();
    });
  };

  /** Words from another window, put in as this person's own: an undo takes them out, and nobody else's go. */
  const bringOwn = async (at_: DraftAt): Promise<void> => {
    const d = await readDraft(whose, path, at_.tab);
    const v = view.current;
    if (v === undefined) return;
    setAsked(undefined);
    if (d === undefined) return;
    const b = puttingBack(
      { before: d.base, mine: d.text },
      v.state.doc.toString(),
    );
    putBack(v, b.changes, b.clashes);
    keepNow();
    v.focus();
    // The other window's copy goes only once these words are the machine's from here, or are what's in the file.
    sender().takeOver(at_.tab);
    const now = v.state.doc.toString();
    const { inFile, etag: tag } = file.current;
    if (now === inFile) sender().forget();
    else await sender().send(tag, { base: inFile, text: now }, true);
  };

  const makeAgain = async (): Promise<void> => {
    const now = text();
    const r = await saveFile(whose, path, now, ends.current, null);
    if (r.kind === "saved") {
      file.current = opened(now, r.etag);
      setEtag(r.etag);
      setTrouble(undefined);
      keepNow();
      look();
    } else
      setTrouble({
        kind: "failed",
        why: r.kind === "failed" ? r.why : "It couldn't be put back.",
      });
  };

  return (
    <section
      ref={root}
      className="ws-ed"
      aria-label={name}
      hidden={!shown}
      onBlur={onLeave}
    >
      {out !== undefined && (
        <div className="ws-say" role="status">
          <p>
            <b>A change took out something you wrote here.</b>
          </p>
          <pre>{linesOf(out)}</pre>
          <div className="ws-say-acts">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => {
                const v = view.current;
                if (v !== undefined) {
                  const b = puttingBack(out, v.state.doc.toString());
                  putBack(v, b.changes, b.clashes);
                  v.focus();
                }
                setOut(undefined);
              }}
            >
              Put it back
            </button>
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              onClick={() => setOut(undefined)}
            >
              Leave it out
            </button>
          </div>
        </div>
      )}
      {asked !== undefined && (
        <div className="ws-say" role="status">
          <p>
            <b>You left words here that aren't in the file,</b> in another
            window, {relative(asked.at)}.
          </p>
          <div className="ws-say-acts">
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => void bringOwn(asked)}
            >
              Bring them in
            </button>
            <button
              type="button"
              className="btn btn-sm btn-quiet"
              onClick={() => {
                setAsked(undefined);
                void letGo(whose, path, asked.tab);
              }}
            >
              Leave them out
            </button>
          </div>
        </div>
      )}
      {trouble !== undefined && !(stopped && trouble.kind === "failed") && (
        <div className="ws-say trouble" role="alert">
          <TroubleWords trouble={trouble} name={name} unsaved={unsaved} />
          <div className="ws-say-acts">
            {trouble.kind === "gone" ? (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void makeAgain()}
              >
                Put it back
              </button>
            ) : trouble.kind === "signed-out" ? (
              <a
                className="btn btn-sm"
                href={`/signin?next=${encodeURIComponent(window.location.pathname + window.location.search)}`}
              >
                Sign in
              </a>
            ) : (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() => void save()}
              >
                Try again
              </button>
            )}
          </div>
        </div>
      )}
      <div ref={box} className="ws-cm" />
      <p className="ws-foot">
        <span role="status">
          {choose > 0
            ? "Not in the file yet: choose between the two versions above."
            : unsaved
              ? "Not in the file yet. Save it, or go to something else, which saves it too."
              : justSaved
                ? "Saved. It's in the file."
                : ""}
        </span>
        {/* A screen reader hears it as the editor's name (lib/workspace/editor.ts). */}
        <span className="ws-way-out" aria-hidden="true">
          <kbd>Esc</kbd>, then <kbd>Tab</kbd>, leaves the editor
        </span>
        {came > 0 && (
          <span className="ws-came">
            <span role="status">
              {came === 1
                ? `A change came in at line ${String(firstCame)}.`
                : `Changes came in at ${String(came)} places.`}
            </span>{" "}
            <button
              type="button"
              className="btn-link"
              onClick={() => {
                const v = view.current;
                if (v === undefined) return;
                const here = v.state.selection.main.head;
                const places = unseen(v.state);
                const next = places.find((p) => p > here) ?? places[0];
                if (next !== undefined)
                  v.dispatch({
                    selection: { anchor: next },
                    effects: EditorView.scrollIntoView(next, { y: "center" }),
                  });
              }}
            >
              Show
            </button>{" "}
            <button
              type="button"
              className="btn-link"
              onClick={() => {
                if (view.current !== undefined) sawThem(view.current);
              }}
            >
              Got it
            </button>
          </span>
        )}
      </p>
    </section>
  );
}

/** The lines of yours that went, a few of them. */
function linesOf(out: TakenOut): string {
  const mine = out.lost;
  if (mine.length === 0) return "(lines you had taken out are back)";
  return mine.length > 5
    ? `${mine.slice(0, 4).join("\n")}\n… and ${String(mine.length - 4)} more lines`
    : mine.join("\n");
}

function TroubleWords({
  trouble,
  name,
  unsaved,
}: {
  trouble: Trouble;
  name: string;
  unsaved: boolean;
}): ReactNode {
  if (trouble.kind === "gone")
    return (
      <p>
        <b>{name} isn't there anymore.</b> Somebody deleted or moved it. What
        you see here is as you had it.
      </p>
    );
  if (trouble.kind === "signed-out")
    return (
      <p>
        <b>You're signed out, so this isn't in the file.</b> It's kept in this
        tab for when you sign in again.
      </p>
    );
  if (trouble.kind === "not-kept")
    return (
      <p>
        <b>Save this soon:</b> your browser has no room to keep a copy of it.
      </p>
    );
  return (
    <p>
      <b>Not in the file yet.</b> {trouble.why}{" "}
      {unsaved && "It's kept in this tab, and it'll be tried again."}
    </p>
  );
}

// A codespace of one's own while it starts (program#474: "waking never shows an empty page"). The workspace's own
// layout fills in at once from what githost knows without the machine: its repository's files at the branch its
// clone was on, read through the repository as its pages read them (`tree.json`, `raw`), and the files the person
// had open in this tab, those with something unsaved saying it waits for the machine. Nothing here writes: once
// the machine answers with the repository cloned there, islands/Machine.tsx puts the workspace itself in its place, which reopens those tabs.
import {
  Suspense,
  useCallback,
  useEffect,
  useState,
  type ReactNode,
} from "react";
import { keepOpen, keptOpen, unsavedIn } from "../../lib/workspace/unsaved";
import {
  lookOf,
  readmeOf,
  type MachineListing,
  type StandIn,
  type Whose,
  whoseKey,
} from "../../lib/machine-view";
import { safeMarkdown } from "../../lib/workspace/safe-markdown";
import type { LimitWords } from "../../lib/limit-words";
import { Tree, treeKeys } from "./Tree.tsx";
import { Ico } from "./Ico.tsx";
import { late } from "../late.tsx";

const MachineShell = late(() => import("../MachineShell.tsx"));

interface Props {
  whose: Whose;
  short: string;
  login: string;
  standIn: StandIn;
  /** Seconds since it was asked to start, or was first seen cloning. */
  secs: number;
  /** It's up, and its repository is being cloned there: a terminal can be used, and its files are on their way. */
  cloning: boolean;
  /** It didn't come up, or starting it was refused: say so, and offer to start it again unless a limit holds it. */
  down: boolean;
  /** Starting it was refused for a limit reached this month: that, in place of "isn't running". */
  limit: Omit<LimitWords, "lift"> | undefined;
  /** Why its last start failed, as a sentence; undefined where nothing said. */
  why: string | undefined;
  onStart: () => void;
}

const narrow = (): boolean => window.matchMedia("(max-width: 40rem)").matches;

/** What a file shows while the machine starts. */
type Text =
  | { readonly kind: "reading" }
  | { readonly kind: "text"; readonly text: string }
  | { readonly kind: "waits"; readonly why: string };

/** Most of a file this shows; past it, the file waits for the machine, whose editor reads any size. */
const MOST = 512 * 1024;

const NONE: ReadonlySet<string> = new Set();
const UNCHANGED: ReadonlyMap<string, boolean> = new Map();

export default function Starting(props: Props): ReactNode {
  const { whose, short, login, standIn, secs, cloning, down, limit, why } =
    props;
  const base = `/${standIn.repo}`;
  // A tab the workspace kept may name the clone's own folder first, where the machine's folder holds the clone.
  const clone = `${standIn.repo.slice(standIn.repo.indexOf("/") + 1)}/`;
  const at = (path: string): string =>
    `ref=${encodeURIComponent(standIn.ref)}&path=${encodeURIComponent(path.startsWith(clone) ? path.slice(clone.length) : path)}`;
  const [listings, setListings] = useState<ReadonlyMap<string, MachineListing>>(
    new Map(),
  );
  const [open, setOpen] = useState<ReadonlySet<string>>(new Set());
  const [cut, setCut] = useState(false);
  // What was open in this tab, and the files with something unsaved: kept by the workspace (lib/workspace/unsaved).
  // Read once in the browser: the page is drawn on the server first, where there's no sessionStorage.
  const [unsaved, setUnsaved] = useState<readonly string[]>([]);
  const [tabs, setTabs] = useState<readonly string[]>([]);
  const [on, setOn] = useState<string | undefined>(undefined);
  useEffect(() => {
    const left = unsavedIn(sessionStorage, whoseKey(whose), login);
    const was = keptOpen(sessionStorage, whoseKey(whose), login);
    setUnsaved(left);
    setTabs((t) => [...new Set([...(was?.paths ?? []), ...left, ...t])]);
    setOn((o) => o ?? was?.on);
  }, [whose, login]);
  const [texts, setTexts] = useState<ReadonlyMap<string, Text>>(new Map());
  // Pressed into a file, or typed at it: it can't change until the machine is up, and saying so where the keys
  // went keeps them from reading as broken. What's typed isn't carried in: the clone's copy may differ (`unpushed`).
  const [tried, setTried] = useState(false);

  const list = useCallback(
    async (dir: string) => {
      const res = await fetch(`${base}/tree.json?${at(dir)}`, {
        credentials: "same-origin",
      }).catch(() => null);
      if (res === null || !res.ok) {
        if (dir === "") setCut(true);
        return;
      }
      const got = (await res.json()) as {
        entries: {
          name: string;
          type: "file" | "dir" | "link";
          size: number;
        }[];
        truncated: boolean;
      };
      setListings((m) =>
        new Map(m).set(dir, {
          entries: got.entries.map((e) => ({ ...e, mtime: 0 })),
          truncated: got.truncated,
        }),
      );
    },
    // `at` reads only `standIn`, which `base` and `clone` follow.
    [base, clone, standIn.ref],
  );

  useEffect(() => {
    void list("");
  }, [list]);

  const read = useCallback(
    async (path: string) => {
      if (unsaved.includes(path)) {
        setTexts((m) =>
          new Map(m).set(path, {
            kind: "waits",
            why: `What you typed here and didn't save is kept in this browser, and opens as you left it once ${short} is up.`,
          }),
        );
        return;
      }
      setTexts((m) => new Map(m).set(path, { kind: "reading" }));
      const res = await fetch(`${base}/raw?${at(path)}`, {
        credentials: "same-origin",
      }).catch(() => null);
      const bytes =
        res !== null && res.ok
          ? new Uint8Array(await res.arrayBuffer())
          : undefined;
      const text: Text =
        bytes === undefined
          ? {
              kind: "waits",
              why: `It isn't on ${standIn.ref} in ${standIn.repo}, so it opens once ${short} is up.`,
            }
          : bytes.length > MOST || bytes.includes(0)
            ? { kind: "waits", why: `It opens once ${short} is up.` }
            : { kind: "text", text: new TextDecoder().decode(bytes) };
      setTexts((m) => new Map(m).set(path, text));
    },
    [base, clone, standIn.ref, standIn.repo, short, unsaved],
  );

  useEffect(() => {
    if (on !== undefined && !texts.has(on)) void read(on);
  }, [on, texts, read]);

  // Beside the files there's room to read one, so its README opens by itself when nothing was open. It isn't kept as
  // theirs: they didn't open it.
  const readme = readmeOf(listings.get("")?.entries);
  useEffect(() => {
    if (readme === undefined || narrow()) return;
    if (
      (keptOpen(sessionStorage, whoseKey(whose), login)?.paths ?? []).length > 0
    )
      return;
    setTabs((t) => (t.length === 0 ? [readme] : t));
    setOn((o) => o ?? readme);
  }, [readme, whose, login]);

  const toggle = (path: string): void => {
    const shut = open.has(path);
    const next = new Set(open);
    if (shut) next.delete(path);
    else next.add(path);
    setOpen(next);
    if (!shut && !listings.has(path)) void list(path);
  };
  const choose = (path: string): void => {
    const all = tabs.includes(path) ? tabs : [...tabs, path];
    setTabs(all);
    setOn(path);
    // Open there too, once its own files are.
    const was = keptOpen(sessionStorage, whoseKey(whose), login);
    keepOpen(sessionStorage, whoseKey(whose), login, {
      paths: all,
      on: path,
      mine: [...new Set([...(was?.mine ?? []), path])],
    });
  };
  /** The terminal, over the whole page or beside the files. On a phone the files come first, and it's one press away. */
  const [terminal, setTerminal] = useState<"beside" | "full" | "away">("away");
  // Decided in the browser, which alone knows its width: the page is drawn on the server first.
  useEffect(() => {
    if (cloning && !narrow()) setTerminal("beside");
  }, [cloning]);
  const ready = cloning ? `${standIn.repo} is there` : `${short} is up`;

  const shown = on === undefined ? undefined : texts.get(on);
  const time = `${String(Math.floor(secs / 60))}:${String(secs % 60).padStart(2, "0")}`;
  return (
    <div
      className={`ws ws-standin${on === undefined ? "" : " ws-reading"}${cloning && terminal === "full" ? " ws-terminal" : ""}`}
      data-workspace=""
    >
      <aside className="ws-side" aria-label="Files">
        <p className="ws-from">
          {cloning
            ? `From ${standIn.ref} in ${standIn.repo}, which is being cloned to ${short} now.`
            : standIn.unpushed
              ? `From ${standIn.ref} in ${standIn.repo}. ${short} may hold work that isn't there yet, and shows it once it's up.`
              : `From ${standIn.ref} in ${standIn.repo}, as ${short} has it.`}
        </p>
        <nav className="ws-tree" aria-label="Files" onKeyDown={treeKeys}>
          <Tree
            whose={whose}
            dir=""
            level={1}
            listings={listings}
            open={open}
            fresh={NONE}
            current={on ?? ""}
            beside={undefined}
            changed={UNCHANGED}
            drop={null}
            onToggle={toggle}
            onOpen={choose}
            onMenu={() => undefined}
            onDragOver={() => undefined}
            onDrop={() => undefined}
          />
          {cut && <p className="mc-cut">Its files show once {short} is up.</p>}
          {(listings.get("")?.truncated ?? false) && (
            <p className="mc-cut">
              There's more in this folder than shows here. {short} shows it all
              once it's up.
            </p>
          )}
        </nav>
      </aside>

      <div className="ws-main">
        <div className="ws-tabs">
          <button
            type="button"
            className="ws-back"
            onClick={() => setOn(undefined)}
          >
            <Ico name="chevron-left" />
            Files
          </button>
          <ul aria-label="Open files">
            {tabs.map((path) => (
              <li key={path} data-on={on === path ? "" : undefined}>
                <button
                  type="button"
                  aria-current={on === path ? "page" : undefined}
                  title={path}
                  onClick={() => setOn(path)}
                >
                  {path.slice(path.lastIndexOf("/") + 1)}
                  {unsaved.includes(path) && (
                    <span className="ws-dot" title="Not in the file yet">
                      <span className="sr-only">, not in the file yet</span>
                    </span>
                  )}
                </button>
              </li>
            ))}
          </ul>
        </div>
        <div className="ws-standin-body">
          {shown === undefined ? (
            <p className="ws-note">
              {cloning
                ? `Open a file to read it while ${standIn.repo} is cloned.`
                : down
                  ? "Open a file to read it."
                  : `Open a file to read it while ${short} starts.`}{" "}
              You can change it once {ready}.
            </p>
          ) : shown.kind === "reading" ? (
            <p className="ws-note">Reading {on}…</p>
          ) : shown.kind === "waits" ? (
            <p className="ws-note">{shown.why}</p>
          ) : on !== undefined && lookOf(on) === "markdown" ? (
            <article
              className="markdown ws-md"
              aria-label={on}
              dangerouslySetInnerHTML={{ __html: safeMarkdown(shown.text) }}
            />
          ) : (
            <>
              {tried && (
                <p className="ws-standin-hint" role="status">
                  You can change it once {ready}.
                </p>
              )}
              <pre
                className="ws-standin-text"
                tabIndex={0}
                aria-label={on}
                aria-description={`Read-only until ${ready}`}
                onPointerDown={() => setTried(true)}
                onKeyDown={(e) => {
                  if (e.key.length === 1 && !e.metaKey && !e.ctrlKey)
                    setTried(true);
                }}
              >
                {shown.text}
              </pre>
            </>
          )}
        </div>
        {cloning && terminal !== "away" && (
          <div
            className="ws-dock"
            style={terminal === "full" ? undefined : { height: 260 }}
          >
            <Suspense fallback={<p className="ws-note">Opening a terminal…</p>}>
              <MachineShell
                whose={whose}
                short={short}
                reach="up"
                wants
                login={login}
                shown
                full={terminal === "full"}
                onFill={() => setTerminal("full")}
                onBeside={() => setTerminal(narrow() ? "away" : "beside")}
              />
            </Suspense>
          </div>
        )}
      </div>
      <div
        className={`ws-dockbar ws-starting${limit === undefined ? "" : " ws-limited"}`}
      >
        <Ico name="terminal" />
        {down ? (
          <>
            {limit === undefined ? (
              <span role="status">
                <b>
                  {short} {why === undefined ? "isn't running" : "didn't start"}
                  .
                </b>{" "}
                {why}
              </span>
            ) : (
              <span role="status">
                {limit.line} {limit.who}
              </span>
            )}
            {limit?.link != null && (
              <a className="btn btn-sm btn-primary" href={limit.link.href}>
                {limit.link.text}
              </a>
            )}
            {limit === undefined && (
              <button
                type="button"
                className="btn btn-sm btn-primary"
                onClick={props.onStart}
              >
                Start {short}
              </button>
            )}
          </>
        ) : (
          <>
            <b role="status">
              {cloning ? `Cloning ${standIn.repo}…` : `Starting ${short}…`}
            </b>
            <span className="ws-starting-t" aria-hidden="true">
              {time}
            </span>
            {cloning && terminal !== "beside" && (
              <button
                type="button"
                className="btn btn-sm"
                onClick={() =>
                  setTerminal(
                    terminal === "away" ? "full" : narrow() ? "away" : "beside",
                  )
                }
              >
                {terminal === "away" ? "Terminal" : "Files"}
              </button>
            )}
          </>
        )}
      </div>
    </div>
  );
}

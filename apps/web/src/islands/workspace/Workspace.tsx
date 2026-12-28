// A place to work in on a machine (program#489): its files at the side, the ones open as tabs, an editor, and the
// terminals below, where people expect each to be. A codespace opens on it, and an agent's page shows the same one as
// its files. Everything that opens a file goes through one way in, `openFile`: the tree, finding by name, a search's
// result, a line of a diff, and following an agent.
//
// Files stay as they were in their tabs while others show, so undo, the cursor and anything unsaved stay too. One
// connection hears what changes among what's open (lib/workspace/files.ts, Watch).
import {
  Suspense,
  useCallback,
  useEffect,
  useImperativeHandle,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type ReactNode,
  type Ref,
} from "react";
import { flushSync } from "react-dom";
import {
  isPersons,
  contentDigest,
  isWork,
  joinPath,
  lookOf,
  machineUrl,
  readmeOf,
  splitPath,
  type MachineChange,
  type MachineListing,
  type MachineMemory,
  type Whose,
  whoseKey,
} from "../../lib/machine-view";
import { refusedMs } from "../../lib/live-page";
import { draftsHere, type DraftAt } from "../../lib/workspace/drafts";
import { fileNames, Watch, type Watched } from "../../lib/workspace/files";
import { onSignedOut } from "../../lib/edit-draft";
import { agentPath } from "../../lib/format";
import * as Write from "../../lib/write-draft";
import {
  clear,
  drop,
  kept,
  keepOpen,
  keptOpen,
  sweep,
  dropTerminal,
  keptTerminal,
  reloaded,
  unsavedIn,
} from "../../lib/workspace/unsaved";
import type { Clone } from "../MachineChanges.tsx";
import { changedThere, type FileChanged } from "../../lib/workspace/app-stale";
import { type AskToPush, Changes } from "./Changes.tsx";
import type { FileState } from "./CodeEditor.tsx";
import { FileView, type At, type FileHandle } from "./FileView.tsx";
import { FindFile } from "./FindFile.tsx";
import { Ico } from "./Ico.tsx";
import { Lately } from "./Lately.tsx";
import { list, reason } from "./machine-calls.ts";
import { RowMenu, type MenuAt, type RowAct } from "./RowMenu.tsx";
import { AppView } from "./AppView.tsx";
import {
  type AppHere,
  type PortPressed,
  Running,
  type ShowApp,
} from "./Running.tsx";
import { Search } from "./Search.tsx";
import { Tree, treeKeys } from "./Tree.tsx";
import { usePaced, type Looked } from "./usePaced.ts";
import type { AgentRun } from "../MachineShell.tsx";
import type { Reach } from "../TerminalView.tsx";
import { late } from "../late.tsx";

const MachineShell = late(() => import("../MachineShell.tsx"));

/** Whether a folder has nothing in it but what programs keep for themselves, such as `.cache`. */
const nothingYet = (listing: MachineListing | undefined): boolean =>
  listing !== undefined &&
  !listing.truncated &&
  listing.entries.every((e) => e.type === "dir" && e.name.startsWith("."));

/** Something to open, and where in it. */
export interface Opening {
  readonly path: string;
  /** Lines from 1, marked when it opens. */
  readonly line?: number | undefined;
  readonly end?: number | undefined;
  /** Following somebody: it takes the one tab kept for that, unless the file is open already. */
  readonly follow?: boolean | undefined;
  /** Open it on what changed in it. */
  readonly changes?: boolean | undefined;
  /** Opened by the page on arriving, as it was left, and not by anybody just now. */
  readonly arriving?: boolean | undefined;
  /** Put the keyboard in it. Otherwise it stays where it was, in the tree or a terminal. */
  readonly focus?: boolean | undefined;
}

/** Somebody else at work here: their face goes on the file they're in, in the tree and on its tab. */
export interface Beside {
  readonly path: string;
  readonly face: ReactNode;
  /** What that says to somebody who can't see it: "tide is here". */
  readonly words: string;
}

/** What the page around it can ask for. */
export interface WorkspaceHandle {
  openFile: (what: Opening) => void;
  seeTerminals: () => void;
  /** The agent's own session, over the whole page: a question of its is there, and has to be read whole. */
  showSession: () => void;
  /** Put whatever is typed and unsaved into its files, before something that should find it there. */
  saveAll: () => Promise<void>;
  /**
   * Files changed on the machine, open here or not: the tree and the list of changes look again. `paths` are those that
   * are known, for an app shown beside them.
   */
  changed: (paths?: readonly string[]) => void;
}

interface Props {
  /** The agent, `owner/name`, whose machine it is. */
  whose: Whose;
  short: string;
  login: string;
  folder: MachineListing;
  lately: readonly MachineChange[];
  now: number;
  beside?: Beside | undefined;
  /** A commit can go out from here as this person: their own codespace, and never an agent's machine. */
  pushes?: boolean | undefined;
  /** One's own codespace: its repository, `owner/name`, where a pushed commit has its page. */
  repo?: string | undefined;
  /** Whether the machine can be reached. While it's "unheard", the page doesn't say that nothing is there. */
  reach: Reach;
  /** The agents here, by login, that wait since their person stopped them. */
  held: readonly string[];
  /** The agent whose place this is, by login: undefined in a person's own. */
  its: string | undefined;
  /** Asks the agent whose place it is to show an app it runs. Undefined where nobody could answer. */
  showApp: ShowApp | undefined;
  /** Asks the agent whose place it is to push what's committed there, which only it can. */
  askToPush: AskToPush | undefined;
  /** The agent has a question open for its person. */
  asking: boolean;
  /** Whether the agent's session is what's in front. */
  onSession: (inFront: boolean) => void;
  onMemory: (memory: MachineMemory | null) => void;
  /** How many times it has come back, or gone to another machine: its terminals went with it each time. */
  starts: number;
  /** The person opened or typed in something themselves. */
  onTheirOwn?: (() => void) | undefined;
  /** Somebody is following the agent here: what lands in a file is shown arriving. */
  following?: boolean | undefined;
  /** The command the agent is writing or running, drawn by islands/Following.tsx, as a tab of the terminals. */
  run?: AgentRun | undefined;
  ref?: Ref<WorkspaceHandle>;
}

interface Tab {
  readonly path: string;
  /** Opened by one press and not touched since: the next one takes its place, as in other editors. */
  readonly passing: boolean;
  /** The one tab that following somebody opens files in. */
  readonly follow: boolean;
  readonly at: At | undefined;
  /** Counts up each time the keyboard is to go in it. */
  readonly focus: number;
  /** Counts up each time it's to open on what changed in it. */
  readonly toChanges: number;
  readonly arriving: boolean;
}

/** Something being named at the head of the tree. */
type Naming =
  | {
      readonly kind: "file" | "folder";
      readonly dir: string;
      readonly text: string;
      /** The row whose menu asked for it; undefined from the button over the tree. */
      readonly row?: string | undefined;
    }
  | { readonly kind: "move"; readonly from: string; readonly text: string };

/** The tree's rows as they show, from the top. */
const rowsOf = (tree: HTMLElement | null): readonly HTMLElement[] => [
  ...(tree?.querySelectorAll<HTMLElement>(".mc-row-open") ?? []),
];

/** Those of `paths` that are `path` or in it. */
const under = (path: string, paths: readonly string[]): string[] =>
  paths.filter((p) => p === path || p.startsWith(`${path}/`));

/** The folders `path` is in, the outermost first. */
const above = (path: string): string[] => {
  const parts = splitPath(path).dir.split("/").filter(Boolean);
  return parts.map((_, k) => parts.slice(0, k + 1).join("/"));
};

/** How long the word that a file went in stays, where nothing in it is to be pressed. */
const NOTE_MS = 8_000;

/** A note at the foot, after a file went in. */
interface Note {
  readonly text: ReactNode;
  readonly tone: "done" | "failed";
}

/** What to show first: the README people wrote to be read first, in the folder itself or its one clone. */
function readmeIn(
  dir: string,
  folder: MachineListing | undefined,
): string | undefined {
  const found = readmeOf(folder?.entries);
  return found === undefined ? undefined : joinPath(dir, found);
}

const DOCK_MIN = 120;

const ONE = {
  files: "Files",
  search: "Search",
  changes: "Changes",
  terminal: "Terminal",
} as const;

/** One thing shows at a time (workspace.css). */
const NARROW = "(max-width: 47.99rem)";
const narrow = (): boolean => window.matchMedia(NARROW).matches;

export default function Workspace({
  whose,
  short,
  login,
  folder,
  lately,
  now,
  beside,
  pushes = false,
  repo,
  reach,
  held,
  its,
  showApp,
  askToPush,
  asking,
  onSession,
  onMemory,
  starts,
  onTheirOwn,
  following = false,
  run,
  ref,
}: Props): ReactNode {
  const [listings, setListings] = useState<ReadonlyMap<string, MachineListing>>(
    () => new Map([["", folder]]),
  );
  const [open, setOpen] = useState<ReadonlySet<string>>(() => new Set());
  const [tabs, setTabs] = useState<readonly Tab[]>([]);
  /** The one showing; undefined is the first page, what changed lately. */
  const [on, setOn] = useState<string | undefined>();
  const [states, setStates] = useState<ReadonlyMap<string, FileState>>(
    () => new Map(),
  );
  const [side, setSide] = useState<"files" | "search" | "changes">("files");
  /** The terminal that was in front before a reload. Arriving any other way opens none (githost/githost#794). */
  const [wasOn] = useState(() =>
    reloaded()
      ? keptTerminal(sessionStorage, whoseKey(whose), login)
      : undefined,
  );
  /** The terminals fill the page, with the files behind them. */
  const [onlyTerminal, onOnlyTerminal] = useState(wasOn?.full === true);
  const [toSession, setToSession] = useState(0);
  /** The keyboard is to go to the terminal, once there's one to take it. */
  const [takeKeys, setTakeKeys] = useState(false);
  const tookKeys = useCallback(() => setTakeKeys(false), []);
  /** Where the keyboard was before it went to the terminal by its key, and goes again as that puts the terminal away. */
  const cameFrom = useRef<HTMLElement | null>(null);
  const dockbar = useRef<HTMLButtonElement>(null);
  const newFile = useRef<HTMLButtonElement>(null);
  const [clones, setClones] = useState<readonly Clone[] | undefined>();
  /** Files with words this person left unsaved in another window. */
  const [elsewhere, setElsewhere] = useState<ReadonlyMap<string, DraftAt>>(
    () => new Map(),
  );
  /** Files this person typed in here, kept over a reload: a commit offers these first. */
  const [mine, setMine] = useState<ReadonlySet<string>>(() => new Set());
  /** What this person did here is theirs to commit: typed in, made, put in, moved or deleted. */
  const touched = (...paths: readonly string[]): void =>
    setMine((had) =>
      paths.every((p) => had.has(p)) ? had : new Set([...had, ...paths]),
    );
  const [clonesFailed, setClonesFailed] = useState(false);
  /** The machine says that a push from here goes out as this person, in an agent's folder too. */
  const [pushesAs, setPushesAs] = useState(false);
  const [searchFocus, setSearchFocus] = useState(0);
  const [finding, setFinding] = useState(false);
  const [names, setNames] = useState<
    { readonly files: readonly string[]; readonly etag: string } | undefined
  >();
  const [namesFailed, setNamesFailed] = useState(false);
  const [recent, setRecent] = useState<readonly string[]>([]);
  const [changes, setChanges] = useState(lately);
  // Open from the start where there's room: it's what somebody who knows a codespace looks for.
  const [dock, setDock] = useState(() => !narrow());
  /** One thing shows at a time, so an app running beside the terminals is out of sight and has to show with the files. */
  const [phone, setPhone] = useState(false);
  useEffect(() => {
    const at = window.matchMedia(NARROW);
    const look = (): void => setPhone(at.matches);
    look();
    at.addEventListener("change", look);
    return () => at.removeEventListener("change", look);
  }, []);
  const [dockTall, setDockTall] = useState(260);
  /** The port in the machine's own address last pressed in a terminal, and which press it was. */
  const [pressed, setPressed] = useState<PortPressed | undefined>();
  /** The app shown beside the files. On a phone, where one thing shows at a time, `appFront` says it's the one. */
  const [app, setApp] = useState<AppHere | undefined>();
  const [appStarted, setAppStarted] = useState<number | undefined>();
  /** The last file known to have changed, open here or the agent's, whoever changed it, and how many times one has. */
  const [saved, setSaved] = useState<FileChanged>({
    path: "",
    n: 0,
    here: true,
    at: 0,
  });
  const [appFront, setAppFront] = useState(false);
  // An agent's own machine shows none yet (auth's openMachine).
  const showsApps = whose.agent === undefined;
  const [everShell, setEverShell] = useState(dock);
  /**
   * They asked for a terminal. In a codespace of their own, coming is asking; on an agent's machine it's on the
   * record that somebody opened its shell, so nothing opens one for them (githost/githost#794).
   */
  const [wants, setWants] = useState(whose.agent === undefined);
  const [note, setNote] = useState<Note | null>(null);
  // In one's own codespace "Put in" asks nothing, and the file shows in the list, so it goes by itself.
  useEffect(() => {
    if (note?.tone !== "done" || !isPersons(whose)) return;
    const goes = window.setTimeout(() => setNote(null), NOTE_MS);
    return () => window.clearTimeout(goes);
  }, [note, whose]);
  const [naming, setNaming] = useState<Naming | undefined>();
  const [menu, setMenu] = useState<MenuAt | undefined>();
  const tree = useRef<HTMLElement>(null);
  /** The row the keyboard is to be on, once it's drawn, unless they've gone somewhere else by then. */
  const [toRow, setToRow] = useState<string | undefined>();
  useEffect(() => {
    if (toRow === undefined) return;
    if (document.activeElement === document.body)
      rowsOf(tree.current)
        .find((r) => r.dataset["path"] === toRow)
        ?.focus();
    setToRow(undefined);
  }, [toRow]);
  const [drag, setDrag] = useState<
    { readonly over: string; readonly name: string } | undefined
  >();
  const [fresh, setFresh] = useState<ReadonlySet<string>>(() => new Set());
  const putInput = useRef<HTMLInputElement>(null);
  const files = useRef(new Map<string, FileHandle>());
  const folders = useRef<readonly string[]>([]);
  const watch = useRef<Watch | undefined>(undefined);
  const count = useRef(0);
  const arrived = useRef(false);
  const root = useRef<HTMLDivElement>(null);

  /** Counts the listings asked for, and which one each folder shows: answers can come out of order. */
  const asks = useRef(0);
  const listed = useRef(new Map<string, number>());
  const refresh = useCallback(
    async (dir: string, byItself = false): Promise<void> => {
      const n = ++asks.current;
      try {
        const l = await list(whose, dir, byItself);
        // One asked for later has answered already: this is older.
        if (n < (listed.current.get(dir) ?? 0)) return;
        listed.current.set(dir, n);
        setListings((m) => new Map(m).set(dir, l));
      } catch {
        // The tree keeps what it had.
      }
    },
    [whose],
  );

  const openFile = useCallback((what: Opening): void => {
    // Following on a phone: the file it went to shows, in place of its command.
    if (what.follow === true && narrow()) onOnlyTerminal(false);
    const at: At | undefined =
      what.line === undefined
        ? undefined
        : { line: what.line, end: what.end, n: ++count.current };
    setTabs((had) => {
      const i = had.findIndex((t) => t.path === what.path);
      const follow = what.follow === true;
      const focus = what.focus === true ? ++count.current : undefined;
      const toChanges = what.changes === true ? ++count.current : undefined;
      if (i >= 0)
        return had.map((t, k) =>
          k === i
            ? {
                ...t,
                at: at ?? t.at,
                focus: focus ?? t.focus,
                toChanges: toChanges ?? t.toChanges,
              }
            : t,
        );
      const tab: Tab = {
        path: what.path,
        passing: true,
        follow,
        at,
        arriving: what.arriving === true,
        focus: focus ?? 0,
        toChanges: toChanges ?? 0,
      };
      const spare = had.findIndex((t) => t.passing && t.follow === follow);
      return spare < 0
        ? [...had, tab]
        : had.map((t, k) => (k === spare ? tab : t));
    });
    setOn(what.path);
    setRecent((had) =>
      [what.path, ...had.filter((p) => p !== what.path)].slice(0, 20),
    );
    // Its folders open in the tree, so that it's seen where it lives.
    setOpen((had) => new Set([...had, ...above(what.path)]));
  }, []);

  const opensTheirs = useCallback(
    (what: Opening): void => {
      onTheirOwn?.();
      openFile(what);
      onOnlyTerminal(false);
    },
    [openFile, onTheirOwn],
  );

  const keepTab = useCallback((path: string): void => {
    setTabs((had) =>
      had.some((t) => t.path === path && t.passing)
        ? had.map((t) => (t.path === path ? { ...t, passing: false } : t))
        : had,
    );
  }, []);

  const closeTab = useCallback(
    async (path: string): Promise<void> => {
      // What's typed goes into the file as it closes; what can't be stays open, saying why.
      await files.current.get(path)?.save();
      if (unsavedIn(sessionStorage, whoseKey(whose), login).includes(path)) {
        setOn(path);
        return;
      }
      const i = tabs.findIndex((t) => t.path === path);
      const next = tabs[i + 1] ?? tabs[i - 1];
      setTabs((had) => had.filter((t) => t.path !== path));
      setStates((had) => {
        const m = new Map(had);
        m.delete(path);
        return m;
      });
      setOn((had) => (had === path ? next?.path : had));
    },
    [whose, login, tabs],
  );

  // A folder that's open and hasn't been read yet is read, however it came to be open.
  useEffect(() => {
    for (const dir of open)
      if (
        !listings.has(dir) &&
        (dir === "" || listings.has(splitPath(dir).dir))
      )
        void refresh(dir);
  }, [open, listings, refresh]);

  // Arriving: whatever was left unsaved here comes back in its tab, and otherwise the README.
  useEffect(() => {
    void (async () => {
      // Somebody else's, on a computer that people share, goes before anything is read.
      sweep(sessionStorage, login);
      // Nor does a terminal from an earlier visit come back at a reload of this one.
      if (!reloaded()) dropTerminal(sessionStorage, whoseKey(whose));
      const were = keptOpen(sessionStorage, whoseKey(whose), login);
      if (were !== undefined) setMine(new Set(were.mine));
      const left = new Set([
        ...(were?.paths ?? []),
        ...unsavedIn(sessionStorage, whoseKey(whose), login),
      ]);
      arrived.current = true;
      if (left.size > 0) {
        for (const path of left) {
          openFile({ path, arriving: true });
          keepTab(path);
        }
        if (were !== undefined) setOn(were.on);
        return;
      }
      // On a phone the files come first: opening one would hide them.
      const listOnly = narrow();
      const top = readmeIn("", folder);
      if (top !== undefined && !listOnly) {
        openFile({ path: top, arriving: true });
        return;
      }
      const clones = folder.entries.filter((e) => e.branch !== undefined);
      const [only] = clones;
      if (only === undefined || clones.length > 1) return;
      const l = await list(whose, only.name, true).catch(() => undefined);
      if (l === undefined) return;
      setListings((m) => new Map(m).set(only.name, l));
      setOpen((had) => new Set(had).add(only.name));
      const readme = readmeIn(only.name, l);
      if (readme !== undefined && !listOnly)
        openFile({ path: readme, arriving: true });
    })();
    // Once, on arriving.
  }, []);

  // And words they left in another window, which only the machine has: each file with some opens, and offers them.
  useEffect(() => {
    void (async () => {
      const had = new Set(
        unsavedIn(sessionStorage, whoseKey(whose), login).map(
          (path) => kept(sessionStorage, whoseKey(whose), path, login)?.tab,
        ),
      );
      // The newest of each file's. This window's own, from before a reload, it has already.
      const drafts = new Map(
        (await draftsHere(whose))
          .filter((d) => !had.has(d.tab))
          .reverse()
          .map((d) => [d.path, d]),
      );
      if (drafts.size === 0) return;
      setElsewhere(drafts);
      for (const path of drafts.keys()) {
        openFile({ path, arriving: true });
        keepTab(path);
      }
    })();
    // Once, on arriving.
  }, []);

  // What's changed: read on arriving, for how many there are, again soon after something here does, and while it's
  // looked at. One look waits for the last one's answer, so slow ones don't pile up on the machine.
  const looking = useRef(false);
  const lookSoon = useRef<number | undefined>(undefined);
  /** The last answer, to tell whether anything changed. */
  const lastChanges = useRef("");
  const lookAtChanges = useCallback(async (): Promise<Looked> => {
    if (looking.current || document.visibilityState !== "visible") return false;
    looking.current = true;
    const res = await fetch(machineUrl(whose, "changes"), {
      credentials: "same-origin",
    }).catch(() => null);
    looking.current = false;
    setClonesFailed(res?.ok !== true);
    if (res?.status === 429)
      return { refusedMs: refusedMs(res.headers.get("retry-after")) };
    if (res?.ok !== true) return false;
    const said = await res.text();
    if (said === lastChanges.current) return false;
    lastChanges.current = said;
    const read = JSON.parse(said) as { clones: Clone[]; pushes?: boolean };
    setClones(read.clones);
    setPushesAs(read.pushes === true);
    return true;
  }, [whose]);
  const changedHere = useCallback((): void => {
    window.clearTimeout(lookSoon.current);
    lookSoon.current = window.setTimeout(() => void lookAtChanges(), 1000);
  }, [lookAtChanges]);
  useEffect(() => {
    void lookAtChanges();
  }, [lookAtChanges]);
  usePaced(lookAtChanges, side === "changes");
  const changed = useMemo(
    () =>
      new Map(
        (clones ?? []).flatMap((c) =>
          c.files.map((file) => [
            joinPath(c.path, file.path),
            { clone: c.path, file },
          ]),
        ),
      ),
    [clones],
  );
  const looseFiles = useMemo(
    () =>
      new Map(
        [...changed]
          .filter(([, c]) => !c.file.committed)
          .map(([path, c]) => [path, c.file.new]),
      ),
    [changed],
  );
  const loose = looseFiles.size;

  // The same files are open after a reload.
  useEffect(() => {
    if (arrived.current)
      keepOpen(sessionStorage, whoseKey(whose), login, {
        paths: tabs.map((t) => t.path),
        on,
        mine: [...mine],
      });
  }, [whose, login, tabs, on, mine]);

  // Signed out in another tab: nothing of theirs stays here to be read, on the page or kept.
  useEffect(() => {
    onSignedOut(() => {
      clear(sessionStorage);
      window.location.reload();
    });
  }, []);

  // Hearing what changes: the files open here and the folders open in the tree.
  useEffect(() => {
    const w = new Watch(
      whose,
      (news) => {
        // A log isn't work to commit, and one being written would have the changes read every other second.
        if (!("file" in news) || lookOf(news.file) !== "log") changedHere();
        if ("file" in news) {
          files.current.get(news.file)?.changed(news.etag);
          const path = news.file;
          if (lookOf(path) !== "log")
            setSaved((had) => changedThere(had, path));
        } else void refresh(news.folder, true);
      },
      // Back after being away: files are answered for by their ETags, and folders have none, so they're read again.
      () => {
        changedHere();
        for (const dir of folders.current) void refresh(dir, true);
      },
    );
    watch.current = w;
    return () => w.close();
  }, [whose, refresh, changedHere]);
  // A tab whose file wasn't there yet looks again once its folder lists it.
  useEffect(() => {
    for (const t of tabs) {
      const { dir, name } = splitPath(t.path);
      if (listings.get(dir)?.entries.some((e) => e.name === name) === true)
        files.current.get(t.path)?.there();
    }
  }, [listings, tabs]);
  const watched = useMemo(
    () => ({
      files: tabs.flatMap((t): Watched["files"] => {
        // A log is read as it grows, so there's no version of it to name.
        if (lookOf(t.path) === "log") return [t.path];
        const etag = states.get(t.path)?.etag;
        return etag === undefined ? [] : [{ path: t.path, etag }];
      }),
      folders: ["", ...open].flatMap((d): Watched["folders"] => {
        const l = listings.get(d);
        if (l === undefined) return [];
        return l.names === undefined ? [d] : [{ path: d, names: l.names }];
      }),
    }),
    [tabs, states, open, listings],
  );
  useEffect(() => {
    folders.current = watched.folders.map((f) =>
      typeof f === "string" ? f : f.path,
    );
    watch.current?.want(watched);
  }, [watched]);

  const askNames = useCallback(async (): Promise<void> => {
    setNamesFailed(false);
    // A machine that has only just come up can miss the first ask: the finder is open, waiting for the answer.
    for (const wait of [0, 1_000, 3_000]) {
      await new Promise((r) => window.setTimeout(r, wait));
      const got = await fileNames(whose, names);
      if (got !== undefined) {
        setNames(got);
        return;
      }
    }
    setNamesFailed(true);
  }, [whose, names]);

  const showSession = useCallback((): void => {
    setEverShell(true);
    onOnlyTerminal(true);
    setToSession((n) => n + 1);
  }, []);
  /** The terminals' part of the page, with nothing opened there: what the agent runs shows in it too. */
  const seeTerminals = useCallback((): void => {
    setEverShell(true);
    // Where there's room for one thing at a time, it's the terminal.
    if (narrow()) onOnlyTerminal(true);
    else setDock(true);
  }, []);
  const showTerminal = useCallback((): void => {
    setWants(true);
    seeTerminals();
  }, [seeTerminals]);

  /** The terminals, with the keyboard in the one in front. */
  const toTerminal = useCallback((): void => {
    const from = document.activeElement;
    cameFrom.current =
      from instanceof HTMLElement && from !== document.body ? from : null;
    setFinding(false);
    seeTerminals();
    setTakeKeys(true);
  }, [seeTerminals]);
  /** The terminals go, and the keyboard is back where it was, or on the bar that brings them again. */
  const putAway = useCallback((): void => {
    flushSync(() => {
      setTakeKeys(false);
      setDock(false);
      onOnlyTerminal(false);
    });
    const to = cameFrom.current;
    cameFrom.current = null;
    to?.focus();
    if (to === null || document.activeElement !== to) dockbar.current?.focus();
  }, []);

  // Arriving with `?view=`: a link that says where to land, such as an agent's page asking its person to type
  // in the terminal (`terminal`), to answer it in its session (`session`), or to look at what changed (`changes`,
  // `search`, `files`). Read once.
  useEffect(() => {
    const view = new URLSearchParams(window.location.search).get("view");
    if (view === "terminal" || view === "session") {
      // On an agent's machine an address shows where they are, and the press is theirs.
      if (whose.agent !== undefined) seeTerminals();
      else if (view === "terminal") showTerminal();
      else showSession();
    } else if (view === "changes" || view === "search" || view === "files")
      setSide(view);
  }, [whose, seeTerminals, showTerminal, showSession]);

  const saveAll = useCallback(async (): Promise<void> => {
    await Promise.all([...files.current.values()].map((f) => f.save()));
  }, []);

  useImperativeHandle(
    ref,
    () => ({
      openFile,
      seeTerminals,
      showSession,
      saveAll,
      changed: (paths = []) => {
        changedHere();
        for (const path of paths)
          if (lookOf(path) !== "log")
            setSaved((had) => changedThere(had, path));
      },
    }),
    [openFile, seeTerminals, showSession, saveAll, changedHere],
  );

  const find = useCallback((): void => {
    setFinding(true);
    void askNames();
  }, [askNames]);
  const search = useCallback((): void => {
    setSide("search");
    setSearchFocus((n) => n + 1);
  }, []);

  // The keys other editors have. ⌘S anywhere saves the file that shows, and never the browser's page.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      const cmd = e.metaKey || e.ctrlKey;
      const inTerminal =
        e.target instanceof Element && e.target.closest(".xterm") !== null;
      // Ctrl's letters are the terminal's own while it has the keyboard.
      if (inTerminal && !e.metaKey && e.key !== "`") return;
      if (e.ctrlKey && e.key === "`") {
        // From anywhere else it goes to the terminal, open or not, so that what's typed next is never put in a file.
        // Where no terminal is open yet, the button that opens one stands for it.
        const there =
          inTerminal ||
          (e.target instanceof Element &&
            e.target.closest("[data-opens-terminal]") !== null);
        if (there) putAway();
        else toTerminal();
      } else if (cmd && !e.altKey && e.shiftKey && e.key.toLowerCase() === "f")
        search();
      else if (cmd && !e.altKey && !e.shiftKey && e.key === "p") find();
      else if (cmd && !e.altKey && !e.shiftKey && e.key === "s") {
        if (e.defaultPrevented) return;
        if (on !== undefined) void files.current.get(on)?.save();
      } else return;
      e.preventDefault();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [on, find, search, putAway, toTerminal]);

  const toggle = (path: string): void =>
    setOpen((had) => {
      const next = new Set(had);
      if (next.has(path)) next.delete(path);
      else next.add(path);
      return next;
    });

  // The folder something new goes into: that of the file showing.
  const here = on === undefined ? "" : splitPath(on).dir;

  /** Put one file in `dir`: asked first when one of that name is there already. */
  const put = async (file: File, dir: string): Promise<void> => {
    const path = joinPath(dir, file.name);
    const body = await file.arrayBuffer();
    const digest = await contentDigest(body);
    const send = (replace: boolean): Promise<Response> =>
      fetch(machineUrl(whose, "file", { path }), {
        method: "PUT",
        credentials: "same-origin",
        headers: {
          "content-digest": digest,
          ...(replace ? {} : { "if-none-match": "*" }),
        },
        body,
      });
    let res = await send(false);
    if (res.status === 412) {
      if (!window.confirm(`${path} is already there. Replace it with yours?`))
        return;
      res = await send(true);
    }
    // The bytes are checked against their digest there, and sent again where they arrived damaged.
    for (let tries = 0; res.status === 422 && tries < 2; tries++)
      res = await send(true);
    if (!res.ok) {
      const why = await reason(res);
      setNote({
        tone: "failed",
        text: (
          <>
            <code>{file.name}</code> wasn't put in. {why}
          </>
        ),
      });
      return;
    }
    setFresh((f) => new Set(f).add(path));
    touched(path);
    if (dir !== "") setOpen((o) => new Set(o).add(dir));
    await refresh(dir);
    setNote({
      tone: "done",
      text: (
        <>
          <b>Put in.</b> <code>{path}</code>.
          {!isPersons(whose) && its !== undefined && (
            <>
              {" "}
              {short} hasn't been told.{" "}
              <a
                href={`${agentPath(its)}#write`}
                onClick={() => {
                  try {
                    Write.offer(
                      sessionStorage,
                      agentPath(its),
                      login,
                      `I put ${path} in your folder.`,
                    );
                  } catch {
                    // Storage refused: the box is empty there.
                  }
                }}
              >
                Tell it…
              </a>
            </>
          )}
        </>
      ),
    });
  };
  const putAll = async (
    all: FileList | readonly File[],
    dir: string,
  ): Promise<void> => {
    for (const f of Array.from(all)) await put(f, dir);
  };
  const onDragOver = (e: DragEvent, dir: string): void => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    const item = e.dataTransfer.items[0];
    const name = item?.kind === "file" ? (item.getAsFile()?.name ?? "") : "";
    if (drag?.over !== dir) setDrag({ over: dir, name });
  };
  const onDrop = (e: DragEvent, dir: string): void => {
    if (!e.dataTransfer.types.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    setDrag(undefined);
    void putAll(e.dataTransfer.files, dir);
  };

  /** Every folder that shows above `path`, read again: something in one of them is new or gone. */
  const readAbove = async (path: string): Promise<void> => {
    await Promise.all(
      ["", ...above(path)]
        .filter((d) => listings.has(d))
        .map((d) => refresh(d)),
    );
  };

  /** Asks the machine to make, move or delete something. What it won't do is said, and undefined comes back. */
  const change = async (
    not: string,
    query: Record<string, string>,
    init: RequestInit = {},
  ): Promise<Response | undefined> => {
    const res = await fetch(machineUrl(whose, "file", query), {
      method: "PUT",
      credentials: "same-origin",
      ...init,
    }).catch(() => null);
    if (res?.ok === true) return res;
    const why =
      res === null
        ? "the machine couldn't be reached."
        : res.status === 412 && query["act"] !== "remove"
          ? `${query["path"] ?? ""} is there already.`
          : await reason(res);
    setNote({
      tone: "failed",
      text: (
        <>
          {not}: {why}
        </>
      ),
    });
    return undefined;
  };

  const name = async (n: Naming): Promise<void> => {
    const typed = n.text.trim().replaceAll(/^\/+|\/+$/g, "");
    if (typed === "") return;
    // A new thing is named from the folder it goes in, and a moved one by its whole path.
    const path = n.kind === "move" ? typed : joinPath(n.dir, typed);
    if (n.kind === "move") {
      if (path === n.from) {
        setNaming(undefined);
        setToRow(path);
        return;
      }
      await saveAll();
      const left = under(
        n.from,
        unsavedIn(sessionStorage, whoseKey(whose), login),
      );
      if (left[0] !== undefined) {
        setNote({
          tone: "failed",
          text: `Not moved: ${splitPath(left[0]).name} has words that aren't in the file yet.`,
        });
        return;
      }
      const went = await change("Not moved", {
        path,
        from: n.from,
        act: "move",
      });
      if (went === undefined) return;
      const to = (p: string): string =>
        p === n.from || p.startsWith(`${n.from}/`)
          ? path + p.slice(n.from.length)
          : p;
      setTabs((had) => had.map((t) => ({ ...t, path: to(t.path) })));
      setOn((had) => (had === undefined ? had : to(had)));
      setOpen((had) => new Set([...[...had].map(to), ...above(path)]));
      setMine((had) => new Set([...had].map(to)));
      touched(n.from, path);
      setRecent((had) => had.map(to));
      setListings((had) => {
        const next = new Map(had);
        for (const d of under(n.from, [...had.keys()])) next.delete(d);
        return next;
      });
      setNaming(undefined);
      await Promise.all([readAbove(n.from), readAbove(path)]);
      setToRow(path);
      return;
    }
    const made =
      n.kind === "folder"
        ? await change("Not made", { path, act: "folder" })
        : await change(
            "Not made",
            { path },
            { headers: { "if-none-match": "*" }, body: "" },
          );
    if (made === undefined) return;
    setNaming(undefined);
    await readAbove(path);
    if (n.kind === "folder") {
      setOpen((had) => new Set([...had, ...above(path), path]));
      setToRow(path);
      return;
    }
    touched(path);
    opensTheirs({ path, focus: true });
    keepTab(path);
  };

  const remove = async (path: string, folder: boolean): Promise<void> => {
    const what = splitPath(path).name;
    if (
      !window.confirm(
        folder
          ? `Delete ${what} and everything in it? Only what's committed can be brought back.`
          : `Delete ${what}? Only what's committed can be brought back.`,
      )
    )
      return;
    const etag = folder ? undefined : states.get(path)?.etag;
    // One that's open goes only as it was last seen here: somebody may have just changed it.
    const gone = await change(
      "Not deleted",
      { path, act: "remove" },
      etag === undefined ? {} : { headers: { "if-match": etag } },
    );
    if (gone === undefined) return;
    touched(path);
    setNote(null);
    const shut = under(
      path,
      tabs.map((t) => t.path),
    );
    const rest = tabs.filter((t) => !shut.includes(t.path));
    setTabs(rest);
    setOn((had) =>
      had !== undefined && shut.includes(had) ? rest.at(-1)?.path : had,
    );
    for (const p of shut) drop(sessionStorage, whoseKey(whose), p);
    setOpen((had) => {
      const dirs = [...had];
      const went = under(path, dirs);
      return new Set(dirs.filter((d) => !went.includes(d)));
    });
    // The row it was asked for on goes with it: the keyboard is on the one that takes its place, or the one before.
    const rows = rowsOf(tree.current).map((r) => r.dataset["path"] ?? "");
    const at = rows.indexOf(path);
    const next = rows.find((r, i) => i > at && !r.startsWith(`${path}/`));
    await readAbove(path);
    setToRow(next ?? rows[at - 1]);
  };

  const act = (what: RowAct, path: string, folder: boolean): void => {
    const dir = folder ? path : splitPath(path).dir;
    if (what === "remove") void remove(path, folder);
    else if (what === "move")
      setNaming({ kind: "move", from: path, text: path });
    else
      setNaming({
        kind: what === "new-file" ? "file" : "folder",
        dir,
        text: "",
        row: path,
      });
  };

  const refreshLately = useCallback(async () => {
    const res = await fetch(machineUrl(whose, "lately", { within: "3600" }), {
      credentials: "same-origin",
    });
    if (res.ok)
      setChanges(((await res.json()) as { entries: MachineChange[] }).entries);
  }, [whose]);

  /** The line between the editor and the terminals, dragged or moved by the arrow keys. */
  const size = (to: number): void =>
    setDockTall(
      Math.max(
        DOCK_MIN,
        Math.min(to, (root.current?.clientHeight ?? 600) - DOCK_MIN),
      ),
    );

  /** `beside` its files, where what it opens is said in words anybody knows, and not beside the terminals. */
  const appsRunning = (from: typeof pressed, beside: boolean): ReactNode => (
    <Running
      beside={beside}
      whose={whose}
      its={its}
      held={held}
      showApp={showApp}
      pressed={from}
      showing={app?.port}
      hides={narrow() ? undefined : app?.port}
      onStarted={setAppStarted}
      onMemory={onMemory}
      onShow={
        showsApps
          ? (next, stays) => {
              // Its button pressed again puts it away, as anything else that opens from a button.
              const away =
                stays !== true && app?.port === next.port && !narrow();
              setApp(away ? undefined : next);
              if (next.port !== app?.port) setAppStarted(undefined);
              setAppFront(!away);
            }
          : undefined
      }
    />
  );
  const terminalShows = onlyTerminal || dock;
  const shows =
    app !== undefined && appFront ? "app" : onlyTerminal ? "terminal" : side;
  return (
    <div
      ref={root}
      className={`ws${onlyTerminal ? " ws-terminal" : ""}${on === undefined ? "" : " ws-reading"}${following ? " ws-follows" : ""}${app === undefined ? "" : appFront ? " ws-with-app ws-app-front" : " ws-with-app"}`}
      data-workspace=""
      onDragLeave={(e) => {
        if (e.currentTarget === e.target) setDrag(undefined);
      }}
    >
      {/* On a phone one thing shows at a time, and this says which. */}
      <div className="mc-seg ws-one" role="group" aria-label="What shows">
        {(["files", "search", "changes", "terminal"] as const).map((v) => (
          <button
            key={v}
            type="button"
            aria-pressed={v === shows}
            onClick={() => {
              void saveAll();
              // Their choice of the one thing that shows: the agent's next step doesn't take it away.
              onTheirOwn?.();
              setAppFront(false);
              if (v === "terminal") {
                showTerminal();
                return;
              }
              onOnlyTerminal(false);
              setSide(v);
              // To its list, except from a terminal back to what was there before it.
              if ((!onlyTerminal && !appFront) || v !== side) setOn(undefined);
              if (v === "search") setSearchFocus((n) => n + 1);
            }}
          >
            {ONE[v]}
            {v === "changes" && loose > 0 && (
              <span className="ws-count">{loose}</span>
            )}
          </button>
        ))}
        {app !== undefined && (
          <button
            type="button"
            aria-pressed={shows === "app"}
            onClick={() => {
              void saveAll();
              onTheirOwn?.();
              setAppFront(true);
            }}
          >
            App
          </button>
        )}
      </div>
      <aside className="ws-side" aria-label="Files, search and changes">
        <div className="ws-side-h">
          <div className="mc-fseg" role="group" aria-label="What's at the side">
            <button
              type="button"
              aria-pressed={side === "files"}
              onClick={() => setSide("files")}
            >
              Files
            </button>
            <button
              type="button"
              aria-pressed={side === "search"}
              title="Search the files (⌘⇧F)"
              onClick={search}
            >
              Search
            </button>
            <button
              type="button"
              aria-pressed={side === "changes"}
              onClick={() => {
                void saveAll();
                setSide("changes");
              }}
            >
              Changes
              {loose > 0 && (
                <span className="ws-count">
                  {loose}
                  <span className="sr-only"> not committed</span>
                </span>
              )}
            </button>
          </div>
          <span className="ws-side-acts" hidden={side !== "files"}>
            <button type="button" className="ws-find-go" onClick={find}>
              <Ico name="search" />
              <span>Find a file</span>
              <kbd>⌘P</kbd>
            </button>
            <button
              type="button"
              className="mc-ico"
              ref={newFile}
              title="New file"
              onClick={() => setNaming({ kind: "file", dir: here, text: "" })}
            >
              <Ico name="plus" />
            </button>
            <button
              type="button"
              className="mc-ico"
              title="Put files in from your computer"
              onClick={() => putInput.current?.click()}
            >
              <Ico name="upload" />
            </button>
          </span>
          <input
            ref={putInput}
            type="file"
            multiple
            hidden
            onChange={(e) => {
              if (e.currentTarget.files !== null)
                void putAll(Array.from(e.currentTarget.files), here);
              e.currentTarget.value = "";
            }}
          />
        </div>
        <Search
          whose={whose}
          focus={searchFocus}
          shown={side === "search"}
          onOpen={(path, line) => opensTheirs({ path, line })}
        />
        <Changes
          whose={whose}
          short={short}
          mine={mine}
          pushes={pushes}
          pushesAs={pushesAs}
          login={login}
          askToPush={askToPush}
          repo={repo}
          before={async (paths) => {
            await saveAll();
            const left = unsavedIn(sessionStorage, whoseKey(whose), login).find(
              (p) => paths.includes(p),
            );
            return left === undefined
              ? undefined
              : `${splitPath(left).name} has words that aren't in the file yet. Open it to see why, then commit.`;
          }}
          onCommitted={() => void lookAtChanges()}
          clones={clones}
          failed={clonesFailed}
          shown={side === "changes"}
          current={on}
          onOpen={(path) => opensTheirs({ path, changes: true })}
        />
        {naming !== undefined && side === "files" && (
          <form
            className="ws-new"
            onSubmit={(e) => {
              e.preventDefault();
              void name(naming);
            }}
          >
            <label htmlFor="ws-new">
              {naming.kind === "move"
                ? `Rename or move ${splitPath(naming.from).name}`
                : `New ${naming.kind}${naming.dir === "" ? "" : ` in ${naming.dir}/`}`}
            </label>
            <input
              id="ws-new"
              key={
                naming.kind === "move" ? naming.from : naming.kind + naming.dir
              }
              autoFocus
              autoCapitalize="off"
              autoComplete="off"
              spellCheck={false}
              placeholder={naming.kind === "folder" ? "name" : "name.ts"}
              value={naming.text}
              onFocus={(e) => {
                // A rename mostly changes the name alone, not its folder or its ending.
                const at = naming.text.lastIndexOf("/") + 1;
                const dot = naming.text.lastIndexOf(".");
                e.currentTarget.setSelectionRange(
                  at,
                  dot > at ? dot : naming.text.length,
                );
              }}
              onChange={(e) =>
                setNaming({ ...naming, text: e.currentTarget.value })
              }
              onBlur={() => {
                if (naming.text === "" || naming.kind === "move")
                  setNaming(undefined);
              }}
              onKeyDown={(e) => {
                if (e.key === "Escape") {
                  // Back to the row it was asked for on, or to the button.
                  const row = naming.kind === "move" ? naming.from : naming.row;
                  setNaming(undefined);
                  if (row === undefined)
                    window.setTimeout(() => newFile.current?.focus());
                  else setToRow(row);
                }
                e.stopPropagation();
              }}
            />
          </form>
        )}
        {phone && shows === "files" && on === undefined && (
          <div className="ws-apps">{appsRunning(undefined, true)}</div>
        )}
        <nav
          ref={tree}
          className="ws-tree"
          aria-label="Files"
          hidden={side !== "files"}
          onKeyDown={treeKeys}
          onDragOver={(e) => onDragOver(e, "")}
          onDrop={(e) => onDrop(e, "")}
        >
          <Tree
            whose={whose}
            dir=""
            level={1}
            listings={listings}
            open={open}
            fresh={fresh}
            current={on ?? ""}
            beside={beside}
            changed={looseFiles}
            drop={drag?.over ?? null}
            onToggle={toggle}
            onOpen={(path) => opensTheirs({ path })}
            onMenu={setMenu}
            onDragOver={onDragOver}
            onDrop={onDrop}
          />
          {reach !== "unheard" && nothingYet(listings.get("")) && (
            <p className="mc-cut">
              {!isPersons(whose)
                ? `${short} hasn't put any files here yet.`
                : "No files here yet."}
            </p>
          )}
          {(listings.get("")?.truncated ?? false) && (
            <p className="mc-cut">
              There's more in this folder than shows here. The terminal lists
              the rest.
            </p>
          )}
        </nav>
      </aside>

      <div className="ws-main">
        <div className="ws-tabs">
          <button
            type="button"
            className="ws-back"
            onClick={() => {
              if (on !== undefined) void files.current.get(on)?.save();
              setOn(undefined);
            }}
          >
            <Ico name="chevron-left" />
            {ONE[side]}
          </button>
          <ul aria-label="Open files">
            {tabs.map((t) => {
              const s = states.get(t.path);
              const { name } = splitPath(t.path);
              const same = tabs.some(
                (o) => o.path !== t.path && splitPath(o.path).name === name,
              );
              return (
                <li
                  key={t.path}
                  className={t.passing ? "passing" : undefined}
                  data-on={on === t.path ? "" : undefined}
                >
                  <button
                    type="button"
                    aria-current={on === t.path ? "page" : undefined}
                    title={t.path}
                    onClick={() => {
                      onTheirOwn?.();
                      setOn(t.path);
                    }}
                    onDoubleClick={() => keepTab(t.path)}
                    onAuxClick={(e) => {
                      if (e.button === 1) void closeTab(t.path);
                    }}
                  >
                    {beside?.path === t.path && (
                      <span className="ws-face" title={beside.words}>
                        {beside.face}
                        <span className="sr-only">{beside.words}: </span>
                      </span>
                    )}
                    {name}
                    {same && (
                      <span className="ws-tab-d">
                        {splitPath(splitPath(t.path).dir).name}
                      </span>
                    )}
                    {s?.unsaved === true && (
                      <span
                        className={s.choose ? "ws-dot choose" : "ws-dot"}
                        title={
                          s.choose
                            ? "Waiting for you to choose"
                            : "Not in the file yet"
                        }
                      >
                        <span className="sr-only">
                          {s.choose
                            ? ", waiting for you to choose"
                            : ", not in the file yet"}
                        </span>
                      </span>
                    )}
                  </button>
                  <button
                    type="button"
                    className="ws-tab-x"
                    aria-label={`Close ${name}`}
                    onClick={() => void closeTab(t.path)}
                  >
                    <Ico name="x" />
                  </button>
                </li>
              );
            })}
          </ul>
        </div>
        <div
          className="ws-view"
          onDragOver={(e) => onDragOver(e, here)}
          onDrop={(e) => onDrop(e, here)}
        >
          {drag !== undefined && (
            <div className="ws-drop mc-drop" aria-hidden="true">
              <p className="mc-drop-where">
                Drop to put {drag.name === "" ? "it" : drag.name} in{" "}
                <span className="mono">
                  {drag.over === "" ? "the top folder" : `${drag.over}/`}
                </span>
              </p>
            </div>
          )}
          {tabs.map((t) => (
            <FileView
              key={t.path}
              ref={(f) => {
                if (f === null) files.current.delete(t.path);
                else files.current.set(t.path, f);
              }}
              whose={whose}
              path={t.path}
              login={login}
              stopped={reach === "stopped" || reach === "offline"}
              shown={on === t.path}
              at={t.at}
              focus={t.focus}
              elsewhere={elsewhere.get(t.path)}
              arriving={t.arriving}
              change={changed.get(t.path)}
              toChanges={t.toChanges}
              onState={(path, s) => {
                // Saved here: the count of changes says so now, not when Changes is next looked at.
                const was = states.get(path);
                if (
                  was?.unsaved === true &&
                  !s.unsaved &&
                  was.etag !== s.etag
                ) {
                  changedHere();
                  setSaved((had) => ({
                    path,
                    n: had.n + 1,
                    here: true,
                    at: performance.now(),
                  }));
                }
                setStates((had) => new Map(had).set(path, s));
                if (s.unsaved) {
                  touched(path);
                  keepTab(path);
                  onTheirOwn?.();
                }
              }}
            />
          ))}
          {on === undefined && (
            <div className="ws-first">
              <Lately
                whose={whose}
                short={short}
                changes={changes.filter((c) => isWork(c.path, clones ?? []))}
                now={now}
                onOpen={(path) => opensTheirs({ path })}
                onRefresh={refreshLately}
              />
            </div>
          )}
        </div>
        {terminalShows && !onlyTerminal && (
          <div
            className="ws-split"
            role="separator"
            aria-orientation="horizontal"
            aria-label="How tall the terminal is"
            aria-valuenow={dockTall}
            aria-valuemin={DOCK_MIN}
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === "ArrowUp") size(dockTall + 24);
              else if (e.key === "ArrowDown") size(dockTall - 24);
              else return;
              e.preventDefault();
            }}
            onPointerDown={(e) => {
              const from = e.clientY;
              const was = dockTall;
              const el = e.currentTarget;
              el.setPointerCapture(e.pointerId);
              const move = (m: PointerEvent): void =>
                size(was + from - m.clientY);
              el.addEventListener("pointermove", move);
              el.addEventListener(
                "lostpointercapture",
                () => el.removeEventListener("pointermove", move),
                { once: true },
              );
            }}
          />
        )}
        {(everShell || onlyTerminal) && (
          <div
            className="ws-dock"
            hidden={!terminalShows}
            onFocus={(e) => {
              // Typing where one thing shows at a time: a file the agent opens would take the terminal away.
              if (narrow() && e.target.closest(".xterm") !== null)
                onTheirOwn?.();
            }}
            style={onlyTerminal ? undefined : { height: dockTall }}
          >
            <Suspense fallback={<p className="ws-note">Opening a terminal…</p>}>
              <MachineShell
                key={starts}
                whose={whose}
                short={short}
                reach={reach}
                wants={wants}
                login={login}
                wasOn={wasOn?.id}
                shown={terminalShows}
                full={onlyTerminal}
                run={run}
                asking={asking}
                toSession={toSession}
                takeKeys={takeKeys}
                onTook={tookKeys}
                onSession={onSession}
                running={appsRunning(pressed, false)}
                onLocal={(port) =>
                  setPressed((was) => ({ port, n: (was?.n ?? 0) + 1 }))
                }
                onFill={() => onOnlyTerminal(true)}
                onBeside={() => {
                  onOnlyTerminal(false);
                  seeTerminals();
                }}
              />
            </Suspense>
          </div>
        )}
        {!terminalShows && (
          <button
            ref={dockbar}
            type="button"
            className="ws-dockbar"
            aria-expanded="false"
            onClick={() => {
              setWants(true);
              toTerminal();
            }}
          >
            <Ico name="terminal" />
            <b>Terminal</b>
            <kbd>⌃`</kbd>
          </button>
        )}
      </div>

      {app !== undefined && (
        <AppView
          key={app.port}
          whose={whose}
          app={app}
          reach={reach}
          started={appStarted}
          saved={saved}
          onClose={() => {
            setApp(undefined);
            setAppFront(false);
          }}
        />
      )}

      {menu !== undefined && (
        <RowMenu
          whose={whose}
          at={menu}
          onAct={act}
          onClose={() => setMenu(undefined)}
        />
      )}
      {finding && (
        <FindFile
          names={names?.files}
          failed={namesFailed}
          onAgain={() => void askNames()}
          recent={recent}
          onOpen={(path) => opensTheirs({ path, focus: true })}
          onClose={() => setFinding(false)}
        />
      )}
      {note !== null && (
        <div className={`mc-toast ${note.tone}`} role="status">
          {note.tone === "failed" && (
            <span className="mc-toast-i">
              <Ico name="alert" />
            </span>
          )}
          <p>{note.text}</p>
          <button
            type="button"
            className="mc-x"
            aria-label="Dismiss"
            onClick={() => setNote(null)}
          >
            <Ico name="x" />
          </button>
        </div>
      )}
    </div>
  );
}

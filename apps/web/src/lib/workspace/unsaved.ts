// What somebody typed into a file on a machine and isn't in the file yet, kept in this browser tab (sessionStorage) so
// a reload, a lost connection or a machine that fell asleep doesn't lose it (program#489). It goes once it's in the
// file. By the same rules as the file editor's text (lib/edit-draft.ts), it's one person's, on a computer that may not
// be: signing out removes it in every open tab, and a page another account opens removes what the last one left.
import type { SharedFile } from "./shared-file.ts";

const PREFIX = "githost:workspace:";
const TEXT = `${PREFIX}text:`;
const OPEN = `${PREFIX}open:`;
const TERMINAL = `${PREFIX}terminal:`;

export interface Unsaved {
  /** Who typed it. */
  readonly login: string;
  /** The file as they had it, which their text is merged from when it has changed since. */
  readonly file: SharedFile;
  readonly text: string;
  /** The window that typed it, as the machine's copy of it is named (drafts.ts). */
  readonly tab?: string | undefined;
}

type Store = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

const keys = (store: Store): string[] =>
  Array.from({ length: store.length }, (_, i) => store.key(i)).filter(
    (k): k is string => k?.startsWith(PREFIX) === true,
  );

const at = (agent: string, path: string): string => `${TEXT}${agent}:${path}`;

function loginOf(s: string | null): string | undefined {
  if (s === null) return undefined;
  try {
    const d: unknown = JSON.parse(s);
    const login: unknown =
      typeof d === "object" && d !== null ? Reflect.get(d, "login") : undefined;
    return typeof login === "string" ? login : undefined;
  } catch {
    return undefined;
  }
}

function parse(s: string | null): Unsaved | undefined {
  if (s === null) return undefined;
  try {
    const d = JSON.parse(s) as Unsaved | null;
    return typeof d?.login === "string" &&
      typeof d.text === "string" &&
      typeof d.file.inFile === "string" &&
      typeof d.file.withoutMine === "string" &&
      typeof d.file.etag === "string"
      ? d
      : undefined;
  } catch {
    return undefined;
  }
}

/** Keep it; false where the browser won't, such as when the tab's room is full. */
export function keep(
  store: Store,
  agent: string,
  path: string,
  what: Unsaved,
): boolean {
  if (over) return true;
  try {
    store.setItem(at(agent, path), JSON.stringify(what));
    return true;
  } catch {
    // An older copy left there would come back in place of what was typed since.
    store.removeItem(at(agent, path));
    return false;
  }
}

/** What `login` left unsaved in it; another person's is never answered. */
export function kept(
  store: Store,
  agent: string,
  path: string,
  login: string,
): Unsaved | undefined {
  const d = parse(store.getItem(at(agent, path)));
  return d?.login === login ? d : undefined;
}

export function drop(store: Store, agent: string, path: string): void {
  store.removeItem(at(agent, path));
}

/** The files on this machine that `login` left something unsaved in. */
export const unsavedIn = (
  store: Store,
  agent: string,
  login: string,
): string[] =>
  keys(store)
    .filter((k) => k.startsWith(at(agent, "")))
    .filter((k) => parse(store.getItem(k))?.login === login)
    .map((k) => k.slice(at(agent, "").length));

export const holds = (store: Store): boolean => keys(store).length > 0;

// Set once somebody signed out: a page still open keeps what's typed as it goes away, and mustn't put it back.
let over = false;

/** All of it, gone, and nothing more kept by this page. */
export function clear(store: Store): void {
  over = true;
  for (const k of keys(store)) store.removeItem(k);
}

/** On a page `login` opened: what anyone else left goes. */
export function sweep(store: Store, login: string): void {
  for (const k of keys(store))
    if (loginOf(store.getItem(k)) !== login) store.removeItem(k);
}

/** The files open on a machine, in their order, and the one that shows, so a reload comes back to the same place. */
export interface OpenTabs {
  readonly paths: readonly string[];
  readonly on: string | undefined;
  /** The files typed in here, which a commit is offered with. */
  readonly mine: readonly string[];
}

export function keepOpen(
  store: Store,
  agent: string,
  login: string,
  open: OpenTabs,
): void {
  if (over) return;
  try {
    store.setItem(OPEN + agent, JSON.stringify({ login, ...open }));
  } catch {
    // No room: a reload opens the README again, and nothing typed is lost by it.
  }
}

export function keptOpen(
  store: Store,
  agent: string,
  login: string,
): OpenTabs | undefined {
  const s = store.getItem(OPEN + agent);
  if (s === null || loginOf(s) !== login) return undefined;
  const d = JSON.parse(s) as Partial<OpenTabs>;
  const texts = (l: unknown): string[] =>
    Array.isArray(l) ? l.filter((p) => typeof p === "string") : [];
  return { paths: texts(d.paths), on: d.on, mine: texts(d.mine) };
}

/** The terminal in front on a machine, and whether it filled the page, so a reload comes back to it. */
export interface InFront {
  readonly id: string;
  readonly full: boolean;
}

export function keepTerminal(
  store: Store,
  agent: string,
  login: string,
  it: InFront,
): void {
  if (over) return;
  try {
    store.setItem(TERMINAL + agent, JSON.stringify({ login, ...it }));
  } catch {
    // No room: a reload shows the terminals as arriving does.
  }
}

export const dropTerminal = (store: Store, agent: string): void =>
  store.removeItem(TERMINAL + agent);

export function keptTerminal(
  store: Store,
  agent: string,
  login: string,
): InFront | undefined {
  const s = store.getItem(TERMINAL + agent);
  if (s === null || loginOf(s) !== login) return undefined;
  const d = JSON.parse(s) as Partial<InFront>;
  return typeof d.id === "string"
    ? { id: d.id, full: d.full === true }
    : undefined;
}

/** Whether this page was read again, by its reader or by itself, rather than come to. */
export const reloaded = (): boolean =>
  performance
    .getEntriesByType("navigation")
    .some(
      (e) => e instanceof PerformanceNavigationTiming && e.type === "reload",
    );

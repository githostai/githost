// What somebody typed into a file on a machine and isn't in the file yet, kept in this browser tab (sessionStorage) so
// a reload, a lost connection or a machine that fell asleep doesn't lose it (program#489). It goes once it's in the
// file. By the same rules as the file editor's text (lib/edit-draft.ts), it's one person's, on a computer that may not
// be: signing out removes it in every open tab, and a page another account opens removes what the last one left.
import type { SharedFile } from "./shared-file.ts";

const PREFIX = "githost:unsaved:";

export interface Unsaved {
  /** Who typed it. */
  readonly login: string;
  /** The file as they had it, which their text is merged from when it has changed since. */
  readonly file: SharedFile;
  readonly text: string;
}

type Store = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

const keys = (store: Store): string[] =>
  Array.from({ length: store.length }, (_, i) => store.key(i)).filter(
    (k): k is string => k?.startsWith(PREFIX) === true,
  );

const at = (agent: string, path: string): string =>
  `${PREFIX}${agent}:${path}`;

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

/** All of it, gone. */
export function clear(store: Store): void {
  for (const k of keys(store)) store.removeItem(k);
}

/** On a page `login` opened: what anyone else left goes. */
export function sweep(store: Store, login: string): void {
  for (const k of keys(store))
    if (parse(store.getItem(k))?.login !== login) store.removeItem(k);
}

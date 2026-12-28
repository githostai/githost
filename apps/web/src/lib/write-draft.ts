// What someone has typed to an agent and not sent (components/agents/WriteBox.astro), kept in their
// browser tab (sessionStorage). As with the file editor's text (lib/edit-draft.ts), it's one
// person's, on a computer that may not be: signing out removes it in every open tab, a page another
// account opens removes what the last one left, and a box is filled only for whoever typed in it.

import { letGo } from "./let-go.ts";

const PREFIX = "githost:write:";

export interface WriteDraft {
  /** Who typed it. */
  login: string;
  text: string;
  title: string;
  /** The tab it was written in. */
  tab: string;
  /** Its box's id (lib/sent.ts): sent again with it, these words go once. */
  id?: string | undefined;
  /** A page wrote these words for them (`offer`), and they've changed nothing in them. */
  offered?: boolean | undefined;
}

type Store = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

/** A form's words come back with CRLF line breaks; a box has LF. */
const lf = (s: string): string => s.replace(/\r\n?/g, "\n");

const keys = (store: Store): string[] => {
  const found: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k?.startsWith(PREFIX) === true) found.push(k);
  }
  return found;
};

const parse = (s: string | null): WriteDraft | undefined => {
  if (s === null) return undefined;
  try {
    const d = JSON.parse(s) as Partial<
      Record<keyof WriteDraft, unknown>
    > | null;
    return d !== null &&
      typeof d === "object" &&
      typeof d.login === "string" &&
      typeof d.text === "string" &&
      typeof d.title === "string" &&
      typeof d.tab === "string" &&
      (d.id === undefined || typeof d.id === "string") &&
      (d.offered === undefined || typeof d.offered === "boolean")
      ? (d as WriteDraft)
      : undefined;
  } catch {
    return undefined;
  }
};

export function keep(store: Store, at: string, draft: WriteDraft): void {
  store.setItem(PREFIX + at, JSON.stringify(draft));
}

/** What `login` left in the box at `at`; another person's is never answered. */
export function kept(
  store: Store,
  at: string,
  login: string,
): WriteDraft | undefined {
  const d = parse(store.getItem(PREFIX + at));
  return d?.login === login ? d : undefined;
}

/**
 * Words for `login` to send from the message box at `at`, unless they've typed something there themselves. Ones offered
 * before and still as they were gain a line, as both hold.
 */
export function offer(
  store: Store,
  at: string,
  login: string,
  text: string,
): void {
  const had = kept(store, at, login);
  if (had !== undefined && had.offered !== true) return;
  const lines = had?.text.split("\n") ?? [];
  if (lines.includes(text)) return;
  keep(store, at, {
    login,
    text: [...lines, text].join("\n"),
    title: "",
    tab: "message",
    offered: true,
  });
}

/** Whether `texts` are what's kept in the box on the page at `pathname`. */
export function holdsAll(
  store: Store,
  pathname: string,
  texts: readonly string[],
): boolean {
  const d = parse(store.getItem(PREFIX + pathname));
  const has = (t: string): boolean => {
    const typed = lf(t).trim();
    return typed === lf(d?.text ?? "").trim() || typed === d?.title.trim();
  };
  return d !== undefined && texts.length > 0 && texts.every(has);
}

/** `login`'s words in `texts` go by `id` from now on: the one they had can't send them anymore. */
export function renew(
  store: Store,
  login: string,
  texts: readonly string[],
  id: string,
): void {
  const those = new Set(texts.map((t) => lf(t).trim()));
  for (const k of keys(store)) {
    const d = parse(store.getItem(k));
    if (d?.login === login && those.has(lf(d.text).trim()))
      store.setItem(k, JSON.stringify({ ...d, id }));
  }
}

export function drop(store: Store, at: string): void {
  store.removeItem(PREFIX + at);
}

/** What was kept in the box at `at` has been sent: Back doesn't offer it again. */
export function sent(store: Store, at: string): void {
  const d = parse(store.getItem(PREFIX + at));
  drop(store, at);
  if (d !== undefined) letGo(store, at, d.login, d.text);
}

export const holds = (store: Store): boolean => keys(store).length > 0;

export function clear(store: Store): void {
  for (const k of keys(store)) store.removeItem(k);
}

/** On a page `login` opened: what anyone else left goes. */
export function sweep(store: Store, login: string): void {
  for (const k of keys(store))
    if (parse(store.getItem(k))?.login !== login) store.removeItem(k);
}

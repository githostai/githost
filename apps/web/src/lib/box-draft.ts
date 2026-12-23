// What someone has typed into a comment box, or an issue's or pull request's form, and not sent, kept in their browser tab
// (sessionStorage): a line comment's form opens as a page of its own, so pressing another line's
// number, following a link or a reload would otherwise empty every box on the page.
//
// A box says it's kept with `data-keep="<its name on this page>"`; the header's script does the rest
// (components/AppHeader.astro, `keepBoxes`). As with the file editor's text (lib/edit-draft.ts),
// it's one person's, on a computer that may not be: signing out removes it in every open tab, and a
// page another account opens removes what the last one left.

import { letGo } from "./let-go.ts";

const PREFIX = "githost:box:";

export interface BoxDraft {
  /** Who typed it. */
  login: string;
  text: string;
  /** What the box held when they began: an edit is compared with this, not with what's stored now. */
  from: string;
  /** The choice made beside it (a review's answer), whose box shows only once one is made. */
  choice: string;
  /** What it's about, as it was when they began (a review's commit), where its form says (`data-keep-on`). */
  on?: string | undefined;
  /** The branch that merges into, as it was when they answered, where its form says (`data-keep-base`). */
  base?: string | undefined;
  /** Its form's id (lib/sent.ts): sent again, it's still posted once. */
  id?: string | undefined;
  /** Posted: removed once a page says it was done. */
  sent: boolean;
}

type Store = Pick<
  Storage,
  "getItem" | "setItem" | "removeItem" | "key" | "length"
>;

const keys = (store: Store): string[] => {
  const found: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k?.startsWith(PREFIX) === true) found.push(k);
  }
  return found;
};

const parse = (s: string | null): BoxDraft | undefined => {
  if (s === null) return undefined;
  try {
    const d = JSON.parse(s) as Partial<Record<keyof BoxDraft, unknown>> | null;
    return d !== null &&
      typeof d === "object" &&
      typeof d.login === "string" &&
      typeof d.text === "string" &&
      typeof d.from === "string" &&
      typeof d.choice === "string" &&
      (d.on === undefined || typeof d.on === "string") &&
      (d.base === undefined || typeof d.base === "string") &&
      (d.id === undefined || typeof d.id === "string") &&
      typeof d.sent === "boolean"
      ? (d as BoxDraft)
      : undefined;
  } catch {
    return undefined;
  }
};

/** A pull request's conversation and its Files changed show the same review: one place for both. */
export const boxAt = (pathname: string, name: string): string =>
  `${pathname.replace(/(\/pull\/\d+)\/files$/, "$1")}#${name}`;

export function keep(store: Store, at: string, draft: BoxDraft): void {
  store.setItem(PREFIX + at, JSON.stringify(draft));
}

/** What `login` left in the box at `at`; another person's is never answered. */
export function kept(
  store: Store,
  at: string,
  login: string,
): BoxDraft | undefined {
  const d = parse(store.getItem(PREFIX + at));
  return d?.login === login ? d : undefined;
}

/** Whether what was kept is an approval of what merges into `base`. One that wasn't kept was given for nobody knows what. */
export const approves = (
  words: BoxDraft | undefined,
  base: string | undefined,
): boolean => words?.choice === "APPROVE" && words.base === base;

export function drop(store: Store, at: string): void {
  store.removeItem(PREFIX + at);
}

/** Whether the boxes of the page at `pathname` hold every one of `texts`: its form would open with them in it. */
export function holdsAll(
  store: Store,
  pathname: string,
  texts: readonly string[],
): boolean {
  const lf = (s: string): string => s.replace(/\r\n?/g, "\n");
  const at = PREFIX + boxAt(pathname, "");
  const held = new Set(
    keys(store)
      .filter((k) => k.startsWith(at))
      .map((k) => parse(store.getItem(k)))
      .flatMap((d) => (d === undefined ? [] : [lf(d.text)])),
  );
  return texts.length > 0 && texts.every((t) => held.has(lf(t)));
}

/** What `login` has just sent takes the id `id`: the one it had can't post anymore. */
export function renew(store: Store, login: string, id: string): void {
  for (const k of keys(store)) {
    const d = parse(store.getItem(k));
    if (d?.login === login && d.sent)
      store.setItem(k, JSON.stringify({ ...d, id }));
  }
}

export const holds = (store: Store): boolean => keys(store).length > 0;

export function clear(store: Store): void {
  for (const k of keys(store)) store.removeItem(k);
}

/**
 * On a page `login` opened: what anyone else left goes. What was posted goes once a page says it was
 * done; on a page that says nothing of it, it wasn't, so it's theirs to send again.
 */
export function sweep(store: Store, login: string, done: boolean): void {
  for (const k of keys(store)) {
    const d = parse(store.getItem(k));
    if (d === undefined || d.login !== login) store.removeItem(k);
    else if (done && d.sent) {
      store.removeItem(k);
      letGo(store, k.slice(PREFIX.length), login, d.text);
    } else if (d.sent) store.setItem(k, JSON.stringify({ ...d, sent: false }));
  }
}

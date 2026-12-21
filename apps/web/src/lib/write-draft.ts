// What someone has typed to an agent and not sent (components/agents/WriteBox.astro), kept in their
// browser tab (sessionStorage). As with the file editor's text (lib/edit-draft.ts), it's one
// person's, on a computer that may not be: signing out removes it in every open tab, a page another
// account opens removes what the last one left, and a box is filled only for whoever typed in it.

const PREFIX = "githost:write:";

export interface WriteDraft {
  /** Who typed it. */
  login: string;
  text: string;
  title: string;
  /** The tab it was written in. */
  tab: string;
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
      typeof d.tab === "string"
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

export function drop(store: Store, at: string): void {
  store.removeItem(PREFIX + at);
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

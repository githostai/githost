// Which words this browser tab has let go: sent, or cancelled. Going Back, a browser fills a box again with what was
// typed in it, and only these are emptied (lib/box-keep.ts, lib/write-box.ts). Any others may never have been sent, as
// those typed before the page's script was ready, so they stay: words offered twice are a nuisance, and words lost are gone.
//
// A mark of the words is kept, never the words, for the last few boxes: somebody can go back past several.

const KEY = "githost:let-go";
const MOST = 50;

type Store = Pick<Storage, "getItem" | "setItem" | "removeItem">;

/** The same words in the same box, whatever the line breaks: a form's are CRLF, a box's LF. */
const markOf = (at: string, text: string): string => {
  const words = `${at}\n${text.replace(/\r\n?/g, "\n").trim()}`;
  let a = 0xdeadbeef;
  let b = 0x41c6ce57;
  for (let i = 0; i < words.length; i++) {
    const c = words.charCodeAt(i);
    a = Math.imul(a ^ c, 2654435761);
    b = Math.imul(b ^ c, 1597334677);
  }
  return `${words.length.toString(36)}.${(a >>> 0).toString(36)}.${(b >>> 0).toString(36)}`;
};

const marksOf = (store: Store, login: string): string[] => {
  try {
    const d = JSON.parse(store.getItem(KEY) ?? "null") as {
      login?: unknown;
      marks?: unknown;
    } | null;
    return d?.login === login && Array.isArray(d.marks)
      ? d.marks.filter((m) => typeof m === "string")
      : [];
  } catch {
    return [];
  }
};

/** `login`'s words `text`, in the box at `at`, were sent or cancelled. */
export function letGo(
  store: Store,
  at: string,
  login: string,
  text: string,
): void {
  if (text.trim() === "") return;
  const mark = markOf(at, text);
  const marks = marksOf(store, login).filter((m) => m !== mark);
  try {
    store.setItem(
      KEY,
      JSON.stringify({ login, marks: [...marks, mark].slice(-MOST) }),
    );
  } catch {
    // Storage refused or full: Back may offer these words again.
  }
}

export const wasLetGo = (
  store: Store,
  at: string,
  login: string,
  text: string,
): boolean => marksOf(store, login).includes(markOf(at, text));

export function clear(store: Store): void {
  store.removeItem(KEY);
}

// What web pages in repositories remember in this browser (lib/running-page.ts, githost/githost#773): each by who's
// signed in, its repository's id, the version its link names and its path.

/** Every key's start, in localStorage. */
export const PAGES = "page:";

/** What's kept under a page's own key and every other's, but `key`'s. */
export function keptBeside(store: Storage, key: string): number {
  let size = 0;
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k !== null && k !== key && k.startsWith(PAGES))
      size += k.length + (store.getItem(k)?.length ?? 0);
  }
  return size;
}

/** When somebody last signed out in this browser: a page still open in another tab saves nothing after it. */
export const LEFT = "pages-left";

/** Somebody signed out: what pages remembered for people signed in here goes. Nobody's (`page:0:`) stays. */
export function forgetPages(store: Storage, now: number = Date.now()): void {
  const theirs: string[] = [];
  for (let i = 0; i < store.length; i++) {
    const k = store.key(i);
    if (k !== null && k.startsWith(PAGES) && !k.startsWith(`${PAGES}0:`))
      theirs.push(k);
  }
  for (const k of theirs) store.removeItem(k);
  store.setItem(LEFT, String(now));
}

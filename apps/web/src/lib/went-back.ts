// Going back to a page the browser kept in memory shows it as it was: a list somebody just removed an agent from still
// has them, which reads as a removal that failed (githost#902). So a page older than the tab's last change is read again
// as it's shown. One with something typed in it stays as it was left: nobody's words go for a fresher list.
import { typedIn } from "./typed-fields.ts";

const CHANGED = "githost:changed";

/** Whether a page shown at `since` came before the tab's last change, `changed` as the tab keeps it. */
export function isStale(since: number, changed: string | null): boolean {
  const at = Number(changed ?? "");
  return changed !== null && Number.isFinite(at) && at > since;
}

/** The tab's own store, or nothing where the browser keeps none for this page. */
const stored = (use: (tab: Storage) => string | null): string | null => {
  try {
    return use(sessionStorage);
  } catch {
    return null;
  }
};

/**
 * On every page: note each form posted from it, and read it again when it's gone back to after one. Not a page that
 * answered a post itself (`answered`): reading that again would post again.
 */
export function freshWhenBack(answered: boolean): void {
  let shown = Date.now();
  document.addEventListener("submit", (e) => {
    const by = e.submitter?.getAttribute("formmethod");
    const method =
      by ??
      (e.target instanceof HTMLFormElement
        ? e.target.getAttribute("method")
        : null);
    if (method?.toLowerCase() === "post")
      stored((tab) => {
        tab.setItem(CHANGED, String(Date.now()));
        return null;
      });
  });
  addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    const was = shown;
    shown = Date.now();
    // Once the page's own handlers have run: a box empties itself of words that were sent (box-keep.ts).
    setTimeout(() => {
      const changed = stored((tab) => tab.getItem(CHANGED));
      const typing = [...document.forms].some(
        (form) => typedIn(form, false).length > 0,
      );
      if (!answered && isStale(was, changed) && !typing) location.reload();
    });
  });
}

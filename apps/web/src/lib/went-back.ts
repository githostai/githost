// Going back to a page the browser kept in memory shows it as it was: a list somebody just removed an agent from still
// has them, which reads as a removal that failed (githost#902). So a page older than the tab's last change is read again
// as it's shown. One with something begun in it stays as it was left: nobody's work goes for a fresher list.

import { passOver } from "./pass-over.ts";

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
 * Whether a field holds something other than what the page came with: words, a choice, a tick or a file. Not a search,
 * which is looking and nothing to lose.
 */
function isChanged(field: Element): boolean {
  if (field instanceof HTMLTextAreaElement)
    return field.value !== field.defaultValue;
  if (field instanceof HTMLSelectElement) {
    const options = [...field.options];
    // With none marked, a list of one starts on its first.
    return options.some((o) => o.defaultSelected)
      ? options.some((o) => o.selected !== o.defaultSelected)
      : field.multiple
        ? options.some((o) => o.selected)
        : field.selectedIndex > 0;
  }
  if (!(field instanceof HTMLInputElement)) return false;
  if (field.type === "hidden" || field.type === "search") return false;
  if (field.type === "file") return (field.files?.length ?? 0) > 0;
  if (field.type === "checkbox" || field.type === "radio")
    return field.checked !== field.defaultChecked;
  return field.value !== field.defaultValue;
}

/** Whether the page would ask before it closes: how one that holds work outside its fields, as an editor does, says so. */
function wouldAsk(): boolean {
  return !dispatchEvent(new Event("beforeunload", { cancelable: true }));
}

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
      const begun =
        [...document.querySelectorAll("input, textarea, select")].some(
          isChanged,
        ) || wouldAsk();
      if (answered || begun || passOver()) return;
      if (isStale(was, changed)) location.reload();
    });
  });
}

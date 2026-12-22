// In the browser: when somebody is really looking at a page. A tab opened in the background, or a page
// the browser drew ahead of a click, hasn't been seen until it's turned to.

/** The slice of a document this reads. */
type Doc = Pick<
  Document,
  "visibilityState" | "addEventListener" | "removeEventListener"
> & { readonly prerendering?: boolean };

/** Calls `seen` once: now if the page is in view, else when it first is. */
export function onceInView(doc: Doc, seen: () => void): void {
  const inView = (): boolean =>
    doc.visibilityState === "visible" && doc.prerendering !== true;
  if (inView()) {
    seen();
    return;
  }
  const events = ["visibilitychange", "prerenderingchange"] as const;
  const look = (): void => {
    if (!inView()) return;
    for (const e of events) doc.removeEventListener(e, look);
    seen();
  };
  for (const e of events) doc.addEventListener(e, look);
}

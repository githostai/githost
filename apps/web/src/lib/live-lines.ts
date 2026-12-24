// In the browser: says what a conversation has gained while it was open (`data-live-new`, live-page.ts). What
// somebody wrote is added at its end, out of sight of whoever is reading further up, so a button over the foot of
// the screen says who wrote and leads there, until they've seen it. Nothing's over the box somebody is writing in.

/** What the document hears once everything a conversation gained has been seen; its detail is the page as last read. */
export const SEEN = "githost:lines-seen";

/** What the button says, and what's read out: whose it is where there's one. */
export const gainedWords = (said: readonly string[]): string =>
  said.length === 1
    ? (said[0] ?? "")
    : said.length === 0
      ? ""
      : `${String(said.length)} new comments`;

/** Whether they're writing something: the button would be over their words on a phone. */
const writing = (): boolean =>
  document.activeElement instanceof HTMLTextAreaElement;

/** Returns what to call each time `page` was written afresh from `read`: the words to read out for what it gained, or "". */
export function tellsOfNew(page: HTMLElement): (read: Document) => string {
  const box = document.createElement("div");
  box.className = "live-held";
  const button = document.createElement("button");
  button.type = "button";
  button.className = "btn";
  button.hidden = true;
  box.append(button);
  const unseen = new Map<Element, string>();
  let latest: Document | undefined;
  const show = (): void => {
    button.textContent = gainedWords([...unseen.values()]);
    button.hidden = unseen.size === 0 || writing();
    if (!button.hidden && !box.isConnected) page.append(box);
  };
  const looks = new IntersectionObserver(
    (changes) => {
      const before = unseen.size;
      for (const c of changes)
        if (c.isIntersecting) {
          unseen.delete(c.target);
          looks.unobserve(c.target);
        }
      show();
      if (before > 0 && unseen.size === 0)
        document.dispatchEvent(new CustomEvent(SEEN, { detail: latest }));
    },
    // What only peeks in at the bottom hasn't been read.
    { rootMargin: "0px 0px -10% 0px" },
  );
  button.addEventListener("click", () => {
    const [row] = unseen.keys();
    const to = row?.querySelector<HTMLElement>("article[id]") ?? row;
    if (!(to instanceof HTMLElement)) return;
    to.setAttribute("tabindex", "-1");
    to.focus({ preventScroll: true });
    to.scrollIntoView({
      block: to.offsetHeight < innerHeight * 0.7 ? "center" : "start",
    });
  });
  for (const e of ["focusin", "focusout"])
    // As focus leaves one field, nothing has it yet: asked once it's settled.
    document.addEventListener(e, () => {
      if (unseen.size > 0) setTimeout(show);
    });
  return (read) => {
    latest = read;
    const said: string[] = [];
    for (const row of page.querySelectorAll("[data-live-new]")) {
      row.removeAttribute("data-live-new");
      const words = row.getAttribute("data-live-line") ?? "";
      if (words === "") continue;
      said.push(words);
      unseen.set(row, words);
      looks.observe(row);
    }
    // The button waits for the observer's first look: what came into view needs none.
    return gainedWords(said);
  };
}

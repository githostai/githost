// In the browser: a page that moves while it's open, by asking for itself again and writing what
// changed into the parts marked `data-live-part` (an Actions run's page: its state, its jobs). The
// page stays the one place that says how it's drawn; there's no second shape of it to keep.
//
// Only what differs is touched, so what the reader holds stays theirs: focus, a selection, where
// a list was scrolled to, a disclosure or menu they opened. A control is never turned into another
// one: an element whose `data-live-key` differs is replaced whole, so a click on "Cancel run" can't
// land on a "Re-run" that took its place. A list's rows are found by their `data-live-key` wherever
// they've moved to. An element marked `data-live-keep` (a box somebody writes in) is never touched,
// but for a part of its own inside it; and a part whose form the reader is filling in, or that holds a box
// marked `data-live-hold`, waits.

/** What the document hears each time a page that keeps up by itself has been written afresh. */
export const WRITTEN = "githost:written";

/** How often an open page asks for itself, and how long after it was refused or unreachable. */
export const LIVE_MS = 5_000;
export const REFUSED_MS = 30_000;
/** The longest an open page waits between two asks. */
export const SLOWEST_MS = 60_000;

/**
 * How long to wait before asking again, when nothing has changed for `still` ms: a tenth of that, so what
 * changes at last shows within a tenth of the time it took. The asks come out of what its reader's open pages
 * may ask for by themselves, 20,000 an hour, apart from the pages they open (docs/api/rate-limits.md): one tab at
 * LIVE_MS throughout asks at most 720 times.
 */
export const paceMs = (still: number): number =>
  Math.min(SLOWEST_MS, Math.max(LIVE_MS, still / 10));

/** The longest between asks while an agent is in a turn: somebody watching it work is waiting to see it finish (githost#470). */
export const WORKING_MS = 15_000;

/**
 * How long a page waits after an answer that isn't its own, by the answer's `Retry-After` in seconds: as long as
 * it's told, which over the hour's allowance is until it's counted afresh; REFUSED_MS where it isn't told.
 */
export const refusedMs = (retryAfter: string | null): number => {
  const told = Number(retryAfter ?? "");
  return Number.isFinite(told) ? Math.max(REFUSED_MS, told * 1000) : REFUSED_MS;
};

/** What a page says while it isn't kept up to date; `until` (ms) where it was told when it may ask again. */
export const notLive = (until: number | undefined): string =>
  until === undefined
    ? "This page isn't live just now: githost didn't answer it. It tries again by itself."
    : `This page isn't live just now: your open pages have asked githost for as much as they may in an hour. It goes on by itself at ${new Date(until).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" })}.`;

/**
 * Whether its reader has been signed out since `shown` was read, in another tab or for good, by what the page answers
 * now. What it answers a stranger isn't written into theirs. One they may not read anymore answers them as themselves.
 */
export const signedOutSince = (shown: Document, read: Document): boolean =>
  !shown.body.hasAttribute("data-stranger") &&
  read.body.hasAttribute("data-stranger");

/** What a page says of how things stand, by which one that has moved is told from one that hasn't: never its times. */
export const standing = (page: Element): string =>
  [
    page,
    ...page.querySelectorAll("[data-state], [data-standing], [data-live-key]"),
  ]
    .map((e) =>
      ["data-state", "data-standing", "data-live-key"]
        .map((name) => e.getAttribute(name) ?? "")
        .join(" "),
    )
    .join("\n");

const attribute = (n: Node, name: string): string | null =>
  n.nodeType === 1 ? (n as Element).getAttribute(name) : null;

const keep = (n: Node): string | null => attribute(n, "data-live-keep");

const key = (n: Node): string | null => {
  const kept = keep(n);
  return kept !== null ? `keep:${kept}` : attribute(n, "data-live-key");
};

/** Whether `now` can become `next` in place: the same kind of node, and the same control. */
const alike = (now: Node, next: Node): boolean =>
  now.nodeType === next.nodeType &&
  now.nodeName === next.nodeName &&
  key(now) === key(next);

/** A menu's panel the reader has open: what's under their pointer stays what it was. */
const openPanel = (a: Element): boolean =>
  a.hasAttribute("popover") && "showPopover" in a && a.matches(":popover-open");

/**
 * Attributes that aren't the page's to write again: a disclosure is open or shut by its reader, and a
 * popover's address is made up at each render, the same thing by another name.
 */
const theirs = (a: Element, name: string): boolean =>
  (name === "open" && a.nodeName === "DETAILS") ||
  ((name === "id" || name === "popovertarget" || name === "style") &&
    (a.hasAttribute("popover") || a.hasAttribute("popovertarget")));

/** `now` made the same as `next`, keeping every node that can stay. */
export function become(now: Node, next: Node): void {
  if (now.nodeType !== 1) {
    if (now.nodeValue !== next.nodeValue) now.nodeValue = next.nodeValue;
    return;
  }
  const a = now as Element;
  const b = next as Element;
  if (keep(a) !== null || openPanel(a)) return;
  for (const { name } of [...a.attributes])
    if (!b.hasAttribute(name) && !theirs(a, name)) a.removeAttribute(name);
  for (const { name, value } of b.attributes)
    if (a.getAttribute(name) !== value && !theirs(a, name))
      a.setAttribute(name, value);
  children(a, [...b.childNodes]);
}

/** `a`'s children made the same as `news`, each keyed one found wherever it is among them. */
function children(a: Element, news: readonly Node[]): void {
  const coming = new Set(news.map(key));
  for (const o of [...a.childNodes])
    if (key(o) !== null && keep(o) === null && !coming.has(key(o))) o.remove();
  // Everything before `at` is written; what's from it on is still the old page's.
  let at: ChildNode | null = a.firstChild;
  for (const n of news) {
    const keyed = key(n) !== null;
    let o: ChildNode | null = at;
    while (keyed && o !== null && !alike(o, n)) o = o.nextSibling;
    if (o === null || !alike(o, n)) {
      const made = a.ownerDocument.importNode(n, true);
      // One plain node gives way to another; a keyed one is still to be met.
      if (at !== null && key(at) === null && !keyed) {
        const after: ChildNode | null = at.nextSibling;
        at.replaceWith(made);
        at = after;
      } else a.insertBefore(made, at);
      continue;
    }
    // What stood between was plain, and the new page has moved past it.
    while (at !== null && at !== o && key(at) === null) {
      const after: ChildNode | null = at.nextSibling;
      at.remove();
      at = after;
    }
    if (at === o) at = o.nextSibling;
    else a.insertBefore(o, at);
    become(o, n);
  }
  while (at !== null) {
    const after: ChildNode | null = at.nextSibling;
    if (keep(at) === null) at.remove();
    at = after;
  }
}

type Field = HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement;

/** Whether it holds something else than the page came with: typed, ticked or chosen. */
export function changedByReader(f: Field): boolean {
  if ("options" in f) {
    // With none marked as chosen, the browser shows the first: nobody can tell what it came with.
    const options = [...f.options];
    return (
      options.some((o) => o.defaultSelected) &&
      options.some((o) => o.selected !== o.defaultSelected)
    );
  }
  // A box to tick has a value that never changes, and "on" where the page gives none.
  return "checked" in f && (f.type === "checkbox" || f.type === "radio")
    ? f.checked !== f.defaultChecked
    : f.value !== f.defaultValue;
}

/**
 * Whether the reader is filling in a form in `part`: something typed or ticked, a field with focus, or a box they
 * opened that the page as read again wouldn't have (`data-live-hold`).
 */
export function filling(part: Element): boolean {
  if (part.querySelector("[data-live-hold]") !== null) return true;
  const fields = part.querySelectorAll<
    HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement
  >("input:not([type=hidden]), textarea, select");
  return [...fields].some(
    (f) =>
      f.closest("[data-live-keep]") === null &&
      (f === part.ownerDocument.activeElement || changedByReader(f)),
  );
}

/**
 * The part somebody acts on that has become about something else since they read it, such as a merge box whose branch
 * was pushed to: it says in `data-live-gone` what to tell them, and its part's name says what it was drawn for. The page
 * then stays whole as they read it.
 */
export function movedOn(shown: Document, read: Document): Element | undefined {
  const from = read.querySelector("[data-live-page]");
  if (from === null) return undefined;
  const names = new Set(
    [...from.querySelectorAll("[data-live-part]")].map((p) =>
      p.getAttribute("data-live-part"),
    ),
  );
  return [...shown.querySelectorAll("[data-live-part][data-live-gone]")].find(
    (p) => !names.has(p.getAttribute("data-live-part")),
  );
}

/**
 * Points each link to what came since `gone` was read (`data-live-from`, an address that ends where the newest goes) at
 * the newest, where the page says what that is (`data-live-now`). Pushed twice, the first push alone isn't what's new.
 * Hidden while there's nothing newer than what's shown. Returns whether a link changed.
 */
export function leadToNewest(
  page: ParentNode,
  gone: Element,
  read: Document,
): boolean {
  const now = read
    .querySelector("[data-live-now]")
    ?.getAttribute("data-live-now");
  if (now === null || now === undefined) return false;
  const newer = now !== gone.getAttribute("data-live-now");
  let changed = false;
  for (const a of page.querySelectorAll<HTMLAnchorElement>(
    "a[data-live-from]",
  )) {
    const to = `${a.getAttribute("data-live-from") ?? ""}${encodeURIComponent(now)}`;
    if (a.hidden !== newer && a.getAttribute("href") === to) continue;
    a.setAttribute("href", to);
    a.hidden = !newer;
    changed = true;
  }
  return changed;
}

/** What a list's row is known by: its own id, or that of the entry it holds. */
const rowId = (row: Element): string =>
  row.id !== "" ? row.id : (row.firstElementChild?.id ?? "");

/**
 * The lines a conversation has gained since it was shown (`data-live-line`, in a list marked `data-live-adds`), added
 * at its end: what became of the thing itself, so it doesn't end at "added this to the merge queue" above a box that
 * says it was taken out. What people wrote meanwhile isn't slipped in while somebody reads; it's there at the next load.
 */
function addLines(shown: Document, from: Element): void {
  for (const list of shown.querySelectorAll("[data-live-adds]")) {
    const name = list.getAttribute("data-live-adds");
    const next = [...from.querySelectorAll("[data-live-adds]")].find(
      (l) => l.getAttribute("data-live-adds") === name,
    );
    if (next === undefined) continue;
    const have = new Set([...list.children].map(rowId));
    have.delete("");
    const rows = [...next.children];
    const last = rows.findLastIndex((r) => have.has(rowId(r)));
    // Nothing in common: a longer conversation has moved on past all that's shown.
    if (last === -1 && have.size > 0) continue;
    for (const row of rows.slice(last + 1))
      if (row.hasAttribute("data-live-line"))
        list.append(shown.importNode(row, true));
  }
}

/**
 * The page as just read, written into the one shown. A part only one of them has is left for the
 * next load. Returns whether the page is still moving (`data-live` on it), or null when what came
 * back isn't this page (signed out meanwhile, gone): nothing is written then.
 */
export function update(shown: Document, read: Document): boolean | null {
  const from = read.querySelector("[data-live-page]");
  if (from === null) return null;
  for (const part of shown.querySelectorAll("[data-live-part]")) {
    const name = part.getAttribute("data-live-part") ?? "";
    const next = [...from.querySelectorAll("[data-live-part]")].find(
      (p) => p.getAttribute("data-live-part") === name,
    );
    if (next !== undefined && !filling(part)) become(part, next);
  }
  addLines(shown, from);
  return from.hasAttribute("data-live");
}

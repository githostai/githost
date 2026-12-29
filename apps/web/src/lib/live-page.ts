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

/** What a list that stays put says it holds back: who waits for the reader first, since that's what they came for. */
export const heldWords = (held: HeldBack): string => {
  const [first, ...others] = held.waiting;
  if (first === undefined)
    return held.changed === 0 ? "" : `${String(held.changed)} changed`;
  return others.length === 0
    ? `${first.name} is waiting for you`
    : `${String(held.waiting.length)} more are waiting for you`;
};

/** What the document hears each time a page that keeps up by itself has been written afresh. */
export const WRITTEN = "githost:written";

/**
 * How a list to press keeps its place as what's above it becomes `moved` px taller, or shorter where that's below 0
 * (githost#1098): by scrolling, and at the top of the page, where nothing's left to scroll, by the `room` kept empty above it.
 */
export function keptPlace(
  moved: number,
  room: number,
  scrolled: number,
): { readonly room: number; readonly scroll: number } {
  if (moved >= 0) {
    const back = Math.min(room, moved);
    return { room: room - back, scroll: moved - back };
  }
  const up = Math.min(-moved, Math.max(0, scrolled));
  return { room: room - moved - up, scroll: up === 0 ? 0 : -up };
}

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

/**
 * How long a page waits after an ask that got no answer, and whether it says so. Once is a passing hiccup: a phone
 * just woken, or Safari, which drops a page's asks as its reader follows a link, where the line pushed down what they
 * were pressing (githost#1130). So it asks again soon, and only missed twice in a row says that what's shown may be old.
 */
export const missedAsk = (
  missed: number,
): { readonly wait: number; readonly say: boolean } =>
  missed < 2 ? { wait: LIVE_MS, say: false } : { wait: REFUSED_MS, say: true };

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

/**
 * On a page that stays as it was read, the parts marked `data-live-newest` go on being the newest's: what they lead to
 * is outside the page and moves on without it, so kept as read they'd offer one thing by another's name (a pull
 * request's site, githost#1110).
 */
export function keepNewest(page: ParentNode, read: Document): void {
  for (const part of page.querySelectorAll(
    "[data-live-part][data-live-newest]",
  )) {
    const name = part.getAttribute("data-live-part");
    const next = [...read.querySelectorAll("[data-live-part]")].find(
      (p) => p.getAttribute("data-live-part") === name,
    );
    if (next !== undefined) become(part, next);
  }
}

/** What a list's row is known by: its own id, or that of the entry it holds. */
const rowId = (row: Element): string =>
  row.id !== "" ? row.id : (row.querySelector("article[id]")?.id ?? "");

/**
 * The lines a conversation has gained since it was shown (`data-live-line`, in a list marked `data-live-adds`), added
 * at its end, each marked `data-live-new`: what became of the thing itself, and what somebody wrote, since whoever asked
 * an agent something waits there for its answer (githost#1007). Only at its end, so nothing's slipped in above what
 * somebody reads. Where they left off (`#left-off`) is a place in it, not a line of it: read again, it may have moved.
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
    have.delete("left-off");
    const rows = [...next.children];
    const last = rows.findLastIndex((r) => have.has(rowId(r)));
    // Nothing in common: a longer conversation has moved on past all that's shown.
    if (last === -1 && have.size > 0) continue;
    for (const row of rows.slice(last + 1))
      if (row.hasAttribute("data-live-line")) {
        const added = shown.importNode(row, true);
        added.setAttribute("data-live-new", "");
        list.append(added);
      }
  }
}

/** What a list that stays put holds back from its reader (`data-live-still`). */
export interface HeldBack {
  /** Rows that came, went, or belong somewhere else in it now. */
  readonly changed: number;
  /** Those that wait for the reader and didn't when the list was last in order, by the name each says (`data-live-row`). */
  readonly waiting: readonly { readonly key: string; readonly name: string }[];
  /** The row at the first place where the new order differs, to take the reader to. */
  readonly first?: string | undefined;
}

export const NOTHING_HELD: HeldBack = { changed: 0, waiting: [] };

const rowsOf = (part: Element): readonly Element[] => [
  ...part.querySelectorAll("[data-live-row]"),
];
const waits = (row: Element): boolean => row.hasAttribute("data-live-waits");
/** Those that wait in `part`: its rows, and those it only counts or names under them (`data-live-also`, their keys as JSON). */
const waitingIn = (part: Element): ReadonlySet<string | null> =>
  new Set([
    ...rowsOf(part).filter(waits).map(key),
    ...[...part.querySelectorAll("[data-live-also]")].flatMap((e): string[] => {
      const keys: unknown = JSON.parse(e.getAttribute("data-live-also") ?? "");
      return Array.isArray(keys)
        ? keys.filter((k) => typeof k === "string")
        : [];
    }),
  ]);

/** Which rows waited for the reader when each list was last in order: its rows' own words are kept true since. */
const waitedThen = new WeakMap<Element, ReadonlySet<string | null>>();

/** How many of `now` can stay where they are as the rest move to stand in `next`'s order. */
const staying = (now: readonly string[], next: readonly string[]): number => {
  const places = now.map((k) => next.indexOf(k));
  const longest: number[] = [];
  for (const at of places)
    longest.push(
      1 +
        Math.max(
          0,
          ...longest.filter((_, before) => (places[before] ?? 0) < at),
        ),
    );
  return Math.max(0, ...longest);
};

/** Each row's key with the section it's under, so that one that goes from "Waiting for you" to "Today" has moved. */
const placed = (part: Element): readonly string[] =>
  rowsOf(part).map((r) => {
    const under = r.parentElement?.closest("[data-live-key]");
    const section =
      under === null || under === undefined || !part.contains(under)
        ? ""
        : (key(under) ?? "");
    return `${section}\n${key(r) ?? ""}`;
  });

/** What putting `part` in the order of `next` would do to its rows. */
function heldBack(part: Element, next: Element): HeldBack {
  const now = placed(part);
  const then = placed(next);
  const both = now.filter((k) => then.includes(k));
  const row = (k: string): string => k.slice(k.indexOf("\n") + 1);
  const moving = [
    ...now.filter((k) => !then.includes(k)),
    ...then.filter((k) => !now.includes(k)),
  ];
  const waited = waitedThen.get(part) ?? waitingIn(part);
  const first = then.find((k, at) => k !== now[at]);
  return {
    first: first === undefined ? undefined : row(first),
    changed: new Set(moving.map(row)).size + both.length - staying(both, then),
    waiting: rowsOf(next)
      .filter((r) => waits(r) && !waited.has(key(r)))
      .map((r) => ({
        key: key(r) ?? "",
        name: r.getAttribute("data-live-row") ?? "",
      })),
  };
}

/** Whether `next` has every row of `part` where it is, and more only after the last: none that somebody could be about to press moves. */
function onlyAdds(part: Element, next: Element): boolean {
  const then = placed(next);
  return placed(part).every((k, at) => k === then[at]);
}

/**
 * Whether what `row` offers is still on offer in `next`: in another row, where one thing asked is said with another, or
 * among those only named. Where `next` couldn't be read whole (`data-live-unread`) nobody can tell, so it is.
 */
function stillOffered(row: Element, next: Element): boolean {
  const leads = [...row.querySelectorAll('a[data-live-key="act"]')].map((a) =>
    a.getAttribute("href"),
  );
  return (
    next.querySelector("[data-live-unread]") !== null ||
    waitingIn(next).has(key(row)) ||
    [...next.querySelectorAll("a[href]")].some((a) =>
      leads.includes(a.getAttribute("href")),
    )
  );
}

/**
 * A list of things to press, while its reader is on it: each row says what's so now, in the place it had. One that's
 * gone from it keeps its room, marked `data-live-over`, so that it offers nothing that's past (githost#981). Where that
 * leaves the order as it should be, or rows only come after the last, the rest of the part is written too. One it only
 * names under them (`data-live-line`, its key) is marked alike.
 */
function keepStill(part: Element, next: Element): HeldBack {
  if (!waitedThen.has(part)) waitedThen.set(part, waitingIn(part));
  const held = heldBack(part, next);
  if (held.changed === 0 || onlyAdds(part, next)) {
    if (!filling(part)) become(part, next);
    waitedThen.set(part, waitingIn(next));
    return NOTHING_HELD;
  }
  const news = new Map(rowsOf(next).map((r) => [key(r), r]));
  for (const row of rowsOf(part)) {
    const now = news.get(key(row));
    if (now === undefined)
      row.toggleAttribute("data-live-over", !stillOffered(row, next));
    else if (!filling(row)) become(row, now);
  }
  // Those only named under the rows: with a row held, an answered one still read as waiting beside a count that had dropped.
  const waiting = waitingIn(next);
  const unread = next.querySelector("[data-live-unread]") !== null;
  for (const line of part.querySelectorAll("[data-live-line]"))
    line.toggleAttribute(
      "data-live-over",
      !unread && !waiting.has(line.getAttribute("data-live-line")),
    );
  return held;
}

/**
 * The page as just read, written into the one shown. A part only one of them has is left for the
 * next load. Returns whether the page is still moving (`data-live` on it), or null when what came
 * back isn't this page (signed out meanwhile, gone): nothing is written then.
 *
 * With `hold`, a part marked `data-live-still` keeps its rows where they are, and `hold` hears what that holds back.
 * Without, it's put in its new order.
 */
export function update(
  shown: Document,
  read: Document,
  hold?: (held: HeldBack) => void,
): boolean | null {
  const from = read.querySelector("[data-live-page]");
  if (from === null) return null;
  // What somebody in another tab reads of it.
  if (shown.title !== read.title) shown.title = read.title;
  const kept: HeldBack[] = [];
  for (const part of shown.querySelectorAll("[data-live-part]")) {
    const name = part.getAttribute("data-live-part") ?? "";
    const next = [...from.querySelectorAll("[data-live-part]")].find(
      (p) => p.getAttribute("data-live-part") === name,
    );
    if (next === undefined) continue;
    const still = part.hasAttribute("data-live-still");
    if (still && hold !== undefined) kept.push(keepStill(part, next));
    else if (!filling(part)) {
      become(part, next);
      if (still) waitedThen.set(part, waitingIn(next));
    }
  }
  hold?.({
    changed: kept.reduce((n, h) => n + h.changed, 0),
    waiting: kept.flatMap((h) => h.waiting),
    first: kept.find((h) => h.first !== undefined)?.first,
  });
  addLines(shown, from);
  return from.hasAttribute("data-live");
}

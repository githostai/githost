// In the browser: a list of who can be assigned, or asked to review (components/collab/ChoicesFind.astro), says under each
// agent what it was asked for, and is searched by that as well as by name (githost#1122). People remember the job, and
// seldom which agent has it. The words come from the read a comment's @ uses (pages/-/read/agents.ts), once the list is opened,
// so a page nobody assigns from asks nothing, and a goal this reader may not read is neither shown nor found.
//
// It listens on the document, and holds the list while it's open: a page that follows what changes on it (lib/live-page.ts)
// would draw it again without the words. Opened again, it asks again.
import type { Suggestion } from "./login-text.ts";
import { FEWEST } from "./login-text.ts";
import { mark, pictures, read, words } from "./rows.ts";

/** How long typing stops before what agents were asked for is searched. */
const PAUSE_MS = 150;

interface List {
  readonly rows: HTMLElement;
  /** What each agent was asked for, as the list opened, by lowercased login. */
  first: ReadonlyMap<string, Suggestion>;
  asking: AbortController | undefined;
  timer: number;
}
const lists = new WeakMap<HTMLElement, List>();

const keyOf = (login: string): string => login.toLowerCase();
const rowsOf = (list: List): HTMLElement[] => [
  ...list.rows.querySelectorAll<HTMLElement>(".choice[data-name]"),
];
/** Whose row it is, by lowercased login; a team's has none. */
const whoseOf = (row: HTMLElement): string => {
  const box = row.querySelector<HTMLInputElement>("input[type=checkbox]");
  return box === null ? "" : keyOf(box.value);
};
const byKey = (
  people: readonly Suggestion[],
): ReadonlyMap<string, Suggestion> =>
  new Map(people.map((p) => [keyOf(p.login), p]));

/** What's said under `one`'s name: why it couldn't start now, and what it was asked for. */
export function choiceWords(one: Suggestion | undefined): string {
  const held =
    one?.held === undefined
      ? ""
      : `${one.held.charAt(0).toUpperCase()}${one.held.slice(1)}.`;
  const asked =
    one?.asked === undefined
      ? ""
      : `${one.asked.yours ? "You asked" : "Asked for"}: ${one.asked.words}`;
  return [held, asked].filter((x) => x !== "").join(" ");
}

function say(row: HTMLElement, one: Suggestion | undefined): void {
  const said = choiceWords(one);
  const there = row.querySelector<HTMLElement>(".choice-asked");
  if (said === "") there?.remove();
  else if (there === null) row.append(words("choice-asked", said));
  else if (there.textContent !== said) there.textContent = said;
}

/** A row for `one`, who can be chosen and is past the first hundred the page listed. */
function rowFor(list: List, one: Suggestion): HTMLElement | undefined {
  const like = list.rows.querySelector<HTMLInputElement>(
    ".choice[data-name] input:is([name=assignee], [name=reviewer])",
  );
  if (like === null) return undefined;
  const row = document.createElement("label");
  row.className = "choice";
  row.dataset["name"] = keyOf(one.login);
  const box = document.createElement("input");
  box.type = "checkbox";
  box.name = like.name;
  box.value = one.login;
  const what = words("choice-what", "");
  const who = words(one.agent ? "who who-agent" : "who", "");
  who.append(...mark(one.login, one.agent), words("who-name", one.login));
  what.append(who);
  row.append(box, what);
  return row;
}

const ask = async (
  list: List,
  typed: string,
): Promise<readonly Suggestion[] | undefined> => {
  list.asking?.abort();
  const asking = new AbortController();
  list.asking = asking;
  const q = new URLSearchParams({
    repo: list.rows.dataset["choices"] ?? "",
    asked: "1",
    text: typed,
    ...(list.rows.dataset["readers"] === undefined ? {} : { readers: "1" }),
  });
  const answer = await read<{ readonly people: readonly Suggestion[] }>(
    `/-/read/agents?${q.toString()}`,
    asking.signal,
  );
  return asking.signal.aborted ? undefined : answer?.people;
};

/** Shows who `typed` finds: by name, and `found` by what they were asked for. */
function show(
  list: List,
  typed: string,
  found: ReadonlyMap<string, Suggestion>,
): number {
  let shown = 0;
  for (const row of rowsOf(list)) {
    const name = row.dataset["name"] ?? "";
    const whose = whoseOf(row);
    const here = typed === "" || name.includes(typed) || found.has(whose);
    row.hidden = !here;
    if (here) shown += 1;
    say(row, found.get(whose) ?? list.first.get(whose));
  }
  return shown;
}

function listOf(rows: HTMLElement): List {
  const known = lists.get(rows);
  if (known !== undefined) return known;
  const list: List = { rows, first: new Map(), asking: undefined, timer: 0 };
  lists.set(rows, list);
  return list;
}

/** The list in the menu that `at` is, or is in. */
const rowsAt = (at: EventTarget | null): HTMLElement | null =>
  at instanceof Element
    ? (at
        .closest("details")
        ?.querySelector<HTMLElement>("fieldset[data-choices]") ?? null)
    : null;

const findOf = (rows: HTMLElement): HTMLInputElement | null =>
  rows
    .closest("details")
    ?.querySelector<HTMLInputElement>("input[type=search]") ?? null;

const typedIn = (rows: HTMLElement): string =>
  (findOf(rows)?.value ?? "").trim().replace(/^@/, "").toLowerCase();

async function opened(rows: HTMLElement): Promise<void> {
  if (lists.has(rows)) return;
  const list = listOf(rows);
  rows.dataset["liveHold"] = "";
  const find = findOf(rows);
  if (find !== null) {
    find.hidden = false;
    // The filter of a list past its first hundred finds names alone until there's a script.
    if (rows.querySelector(".choice[data-name*='/']") !== null) {
      find.placeholder = "Name, or what you asked for";
      find.ariaLabel = "Find by name, or by what an agent was asked for";
    }
  }
  const people = await ask(list, "");
  if (people === undefined) return;
  list.first = byKey(people);
  for (const row of rowsOf(list)) say(row, list.first.get(whoseOf(row)));
  if (typedIn(rows) !== "") await typed(rows);
}

function closed(rows: HTMLElement): void {
  const list = lists.get(rows);
  list?.asking?.abort();
  window.clearTimeout(list?.timer);
  lists.delete(rows);
  delete rows.dataset["liveHold"];
}

async function typed(rows: HTMLElement): Promise<void> {
  const list = listOf(rows);
  const text = typedIn(rows);
  const none = rows
    .closest("details")
    ?.querySelector<HTMLElement>("[data-choices-none]");
  const tell = (words: string): void => {
    if (none != null && none.textContent !== words) none.textContent = words;
  };
  // "The first 100" is of the whole list. One the address filtered keeps its line, whose link clears that.
  const note = rows
    .closest("details")
    ?.querySelector<HTMLElement>(".menu-filter-note");
  if (note != null && note.querySelector("a") === null)
    note.hidden = text !== "";
  window.clearTimeout(list.timer);
  const named = show(list, text, new Map());
  if (text.length < FEWEST) {
    tell("");
    return;
  }
  if (named === 0) tell("Looking…");
  await new Promise<void>((done) => {
    list.timer = window.setTimeout(done, PAUSE_MS);
  });
  const [people] = await Promise.all([ask(list, text), pictures()]);
  // Somebody typed on: what's in the field now has its own answer coming.
  if (typedIn(rows) !== text) return;
  const found = byKey(people ?? []);
  const there = new Set(rowsOf(list).map(whoseOf));
  for (const [key, one] of found) {
    // A pull request's author isn't asked to review it.
    if (there.has(key) || key === keyOf(rows.dataset["except"] ?? "")) continue;
    const row = rowFor(list, one);
    if (row !== undefined) rows.append(row);
  }
  const shown = show(list, text, found);
  tell(
    shown > 0
      ? ""
      : people === undefined
        ? "Couldn't look just now. Try again in a moment."
        : `Nobody matches “${text}”.`,
  );
}

/** Starts it on this page, once. */
export function followChoices(): void {
  document.addEventListener(
    "toggle",
    (e) => {
      const rows = rowsAt(e.target);
      if (rows !== null && e.target instanceof HTMLDetailsElement)
        if (e.target.open) void opened(rows);
        else closed(rows);
    },
    true,
  );
  document.addEventListener("input", (e) => {
    const rows = rowsAt(e.target);
    if (rows !== null && e.target === findOf(rows)) void typed(rows);
  });
  // What a filter's button would load again, by name alone, is on the page already. In a form that's being filled in, the
  // field and its button are the form's own (SideChoice), so they're stopped before they send it.
  const stops = (e: Event, from: EventTarget | null): void => {
    const rows = rowsAt(from);
    if (rows === null || !lists.has(rows)) return;
    e.preventDefault();
    e.stopPropagation();
  };
  document.addEventListener("submit", (e) => {
    if (e.target instanceof HTMLFormElement && e.target.matches(".menu-filter"))
      stops(e, e.target);
  });
  document.addEventListener(
    "keydown",
    (e) => {
      const rows = e.key === "Enter" ? rowsAt(e.target) : null;
      if (rows !== null && e.target === findOf(rows)) stops(e, e.target);
    },
    true,
  );
  document.addEventListener(
    "click",
    (e) => {
      const at = e.target instanceof Element ? e.target : null;
      const button = at?.closest("button[name=find]") ?? null;
      if (button !== null) stops(e, button);
    },
    true,
  );
  for (const rows of document.querySelectorAll<HTMLElement>(
    "details[open] fieldset[data-choices]",
  ))
    void opened(rows);
}

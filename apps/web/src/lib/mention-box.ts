// The names suggested after an @ in a box of Markdown (components/MarkdownBox.astro, githost#1122): whoever has a role in
// the repository, agents with what each was asked for, by a word of which they're found too. Those assigned here come first, then who took part. The
// first is chosen as the list opens, so Enter or Tab writes it; Escape closes the list, and Enter is then a new line.
import {
  type Answered,
  begun,
  type Begun,
  named,
  narrowed,
  noteFor,
  whomPath,
} from "./mention-text";
import type { Suggestion } from "./people-box/login-text";
import { agentRow, loginRow, mark, pictures, read } from "./people-box/rows";
import { suggestList } from "./suggest-list";

/** How long typing stops before anybody is looked up. */
const PAUSE_MS = 150;
/** As many as the read puts first. */
const NEAR_MOST = 20;

/** The logins in a JSON attribute this site drew. */
const logins = (json: string | undefined): readonly string[] =>
  json === undefined ? [] : (JSON.parse(json) as readonly string[]);

/** How far down `text` the line at `at` ends, in the box as it's scrolled. */
function lineFoot(text: HTMLTextAreaElement, at: number): number {
  // Lines wrap, so it's measured: a copy of the box, holding only what's before it.
  const copy = text.cloneNode() as HTMLTextAreaElement;
  for (const name of ["id", "name", "required"]) copy.removeAttribute(name);
  copy.setAttribute("aria-hidden", "true");
  copy.tabIndex = -1;
  copy.value = text.value.slice(0, at);
  copy.style.cssText = `position:absolute;visibility:hidden;height:0;min-height:0;width:${String(text.offsetWidth)}px`;
  text.after(copy);
  const foot =
    copy.scrollHeight - Number.parseFloat(getComputedStyle(copy).paddingBottom);
  copy.remove();
  return Math.min(foot - text.scrollTop, text.offsetHeight);
}

function mentionBox(box: HTMLElement, id: string): void {
  const text = box.querySelector("textarea");
  const repo = box.dataset["mdPeople"];
  if (text === null || repo === undefined) return;
  const list = document.createElement("ul");
  list.id = id;
  list.className = "suggest suggest-first";
  list.setAttribute("role", "listbox");
  list.setAttribute("aria-label", "People and agents");
  list.hidden = true;
  const said = document.createElement("span");
  said.className = "sr-only";
  said.setAttribute("aria-live", "polite");
  text.after(list, said);
  text.setAttribute("aria-autocomplete", "list");
  text.setAttribute("aria-controls", id);

  const near = (): readonly string[] =>
    [
      ...new Set([
        ...logins(
          text.form?.querySelector<HTMLElement>("[data-assigned]")?.dataset[
            "assigned"
          ],
        ),
        ...logins(
          document.querySelector<HTMLElement>("[data-took-part]")?.dataset[
            "tookPart"
          ],
        ),
      ]),
    ].slice(0, NEAR_MOST);

  let timer = 0;
  let asked: AbortController | undefined;
  /** The last answer, for this one name: after an owner's slash it's narrowed here, since each ask ranks everybody with a role. */
  let answered: Answered | undefined;
  /** Whether a plain @ offers this reader anybody here; undefined until something has told. */
  let offers: boolean | undefined;
  /** The name the list is for. */
  let at: Begun | undefined;
  const stop = (): void => {
    clearTimeout(timer);
    asked?.abort();
  };
  const now = (): Begun | undefined =>
    text.selectionStart === text.selectionEnd
      ? begun(text.value, text.selectionStart)
      : undefined;
  const suggestions = suggestList<Suggestion>({
    input: text,
    list,
    said,
    row: (s) => [
      ...mark(s.login, s.agent),
      s.agent
        ? agentRow(s, s.held === undefined ? [] : [s.held])
        : loginRow(s.login, undefined),
    ],
    take: (s) => {
      stop();
      suggestions.close();
      if (at === undefined) return;
      const put = named(text.value, at, s.login);
      text.focus();
      text.setRangeText(put.words, at.from, at.to);
      text.setSelectionRange(put.caret, put.caret);
      at = undefined;
      // Who will read it is looked up from what's in the box (collab/Reach.astro).
      text.dispatchEvent(new Event("input", { bubbles: true }));
    },
    open: () => undefined,
    choosing: stop,
    first: true,
    line: () =>
      text.getBoundingClientRect().top +
      (at === undefined ? 0 : lineFoot(text, at.from) - 24),
  });
  const look = async (): Promise<void> => {
    const me = new AbortController();
    asked = me;
    const wanted = at;
    if (wanted === undefined) return;
    let people =
      answered === undefined ? undefined : narrowed(answered, wanted.typed);
    let more = false;
    const ask = (typed: string) =>
      read<{ people: Suggestion[]; more?: boolean | undefined }>(
        whomPath(repo, typed, near()),
        me.signal,
      );
    if (people === undefined) {
      const [answer] = await Promise.all([ask(wanted.typed), pictures()]);
      people = answer?.people ?? [];
      more = answer?.more === true;
      if (people.length > 0) offers = true;
      // Nobody found: worth saying only where somebody could have been.
      else if (offers === undefined && answer !== undefined) {
        const all = wanted.typed === "" ? answer : await ask("");
        if (all !== undefined) offers = all.people.length > 0;
      }
      if (me.signal.aborted || document.activeElement !== text) return;
      answered =
        answer === undefined ? undefined : { typed: wanted.typed, people };
    }
    // A name typed whole, and nobody else it could be, needs no list over what's being written.
    const whole =
      people.length === 1 &&
      people[0]?.login.toLowerCase() === wanted.typed.toLowerCase();
    list.style.top = `${String(text.offsetTop + lineFoot(text, wanted.from) + 4)}px`;
    if (whole) suggestions.close();
    else
      suggestions.show(
        people,
        noteFor(wanted.typed, people.length, more, offers === true),
      );
  };
  text.addEventListener("input", (e) => {
    stop();
    at = e instanceof InputEvent && e.isComposing ? undefined : now();
    if (at === undefined) {
      answered = undefined;
      suggestions.close();
    } else timer = window.setTimeout(() => void look(), PAUSE_MS);
  });
  // The caret has gone elsewhere, with nothing typed.
  for (const on of ["keyup", "click"])
    text.addEventListener(on, () => {
      if (at !== undefined && now()?.from !== at.from) {
        stop();
        at = undefined;
        suggestions.close();
      }
    });
  text.form?.addEventListener("submit", () => {
    stop();
    suggestions.close();
  });
}

/** Gives every box of Markdown on a repository's page in `root` its names. */
export function mentionBoxes(root: ParentNode): void {
  root
    .querySelectorAll<HTMLElement>("[data-md-people]")
    .forEach((box, i) => mentionBox(box, `md-people-${String(i)}`));
}

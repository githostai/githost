// A list of suggestions under a text box (WAI-ARIA's combobox with a list): the roles, the keys, and which
// press counts. What to suggest, and what taking one does, are the caller's. Used by LoginBox.astro, a comment's
// @ (lib/mention-box.ts) and a Project's filter (projects/ViewBar.astro); the look is styles/components/suggest.css.
//
// - Nothing is chosen until the arrows choose it, so Enter still sends the form with what was typed. In a box of many lines
//   (`first`) Enter sends nothing, and the first is chosen at once, as people know it from other boxes.
// - The list changes all at once, and a press just after it changed is passed over: it was meant for
//   whatever was there a moment ago.
// - Once somebody is choosing, by the arrows or a finger, `choosing` stops what would change the list.

/** How long after the list changes a press doesn't count: about as long as it takes to stop a finger. */
const SETTLES_MS = 350;

export interface SuggestList<T> {
  /** Shows `items` in place of what was there, with `note` under them, which can't be chosen; neither closes it. */
  readonly show: (items: readonly T[], note?: string) => void;
  readonly close: () => void;
}

export interface SuggestParts<T> {
  readonly input: HTMLInputElement | HTMLTextAreaElement;
  /** `<ul role="listbox" hidden>`, with an id. */
  readonly list: HTMLUListElement;
  /** A live region that says how many there are. */
  readonly said: HTMLElement;
  /** What one shows, inside its row. */
  readonly row: (item: T) => readonly Node[];
  readonly take: (item: T) => void;
  /** The down arrow in a closed list: show what suits the text, if there's any. */
  readonly open: () => void;
  readonly choosing?: (() => void) | undefined;
  /** The first is chosen as they're shown, so Enter or Tab takes it. */
  readonly first?: boolean | undefined;
  /** In a tall box, the top of the line it's about, in the window: kept in sight in place of the box's own. */
  readonly line?: (() => number) | undefined;
}

export function suggestList<T>(p: SuggestParts<T>): SuggestList<T> {
  const { input, list, said } = p;
  // As an element of either kind, whose keys have one type.
  const field: HTMLElement = input;
  let items: readonly T[] = [];
  let active = -1;
  let changedAt = 0;
  let pressed: Element | null = null;
  // A box of many lines is a textbox to ARIA, which has no expanded state: `said` tells what came.
  const expanded = (is: boolean): void => {
    if (input instanceof HTMLInputElement)
      input.setAttribute("aria-expanded", String(is));
  };

  const close = (): void => {
    items = [];
    active = -1;
    pressed = null;
    list.hidden = true;
    list.replaceChildren();
    said.textContent = "";
    expanded(false);
    input.removeAttribute("aria-activedescendant");
  };

  const choose = (k: number): Element | undefined => {
    active = k;
    [...list.children].forEach((li, j) => {
      li.setAttribute("aria-selected", String(j === active));
    });
    const li = list.children[active];
    if (li !== undefined) input.setAttribute("aria-activedescendant", li.id);
    return li;
  };
  const mark = (k: number): void => {
    if (items.length === 0) return;
    p.choosing?.();
    choose((k + items.length) % items.length)?.scrollIntoView({
      block: "nearest",
    });
  };

  /** On a phone the keyboard covers the page's foot: bring the list into what's left, never the box out of it. */
  const reveal = (): void => {
    const seen = window.visualViewport;
    if (seen === null) return;
    const foot = seen.offsetTop + seen.height;
    const below = list.getBoundingClientRect().bottom + 8 - foot;
    const room =
      (p.line?.() ?? input.getBoundingClientRect().top) - seen.offsetTop - 72;
    const by = Math.min(below, room);
    if (by > 0) window.scrollBy({ top: by });
  };

  /** Words in the list that nobody can choose: `said` tells them, since a listbox holds only what can be. */
  const noteRow = (words: string): HTMLElement => {
    const li = document.createElement("li");
    li.className = "suggest-note";
    li.setAttribute("aria-hidden", "true");
    li.textContent = words;
    return li;
  };

  const show = (next: readonly T[], note?: string): void => {
    if (next.length === 0 && note === undefined) {
      close();
      return;
    }
    items = next;
    active = -1;
    pressed = null;
    changedAt = performance.now();
    input.removeAttribute("aria-activedescendant");
    list.replaceChildren(
      ...next.map((item, k) => {
        const li = document.createElement("li");
        li.id = `${list.id}-${String(k)}`;
        li.setAttribute("role", "option");
        li.setAttribute("aria-selected", "false");
        li.append(...p.row(item));
        return li;
      }),
      ...(note === undefined ? [] : [noteRow(note)]),
    );
    list.hidden = false;
    list.scrollTop = 0;
    if (p.first === true && next.length > 0) choose(0);
    expanded(next.length > 0);
    const count =
      next.length === 1 ? "1 suggestion" : `${String(next.length)} suggestions`;
    said.textContent = [
      ...(next.length === 0 ? [] : [count]),
      ...(note === undefined ? [] : [note]),
    ].join(". ");
    reveal();
  };

  const take = (k: number): void => {
    const item = items[k];
    if (item !== undefined) p.take(item);
  };

  input.addEventListener("blur", () =>
    setTimeout(() => {
      if (document.activeElement !== input) close();
    }, 150),
  );
  field.addEventListener("keydown", (e) => {
    if (e.isComposing) return;
    if (items.length === 0) {
      if (e.key === "ArrowDown") {
        p.open();
        if (list.querySelector("[role=option]") === null) return;
        e.preventDefault();
        mark(0);
      } else if (e.key === "Escape" && list.hidden === false) {
        e.preventDefault();
        e.stopPropagation();
        close();
      }
      return;
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      e.preventDefault();
      mark(active + (e.key === "ArrowDown" ? 1 : active < 0 ? 0 : -1));
    } else if ((e.key === "Enter" || e.key === "Tab") && active >= 0) {
      e.preventDefault();
      take(active);
    } else if (e.key === "Escape") {
      // The list closes, and the box keeps what's typed.
      e.preventDefault();
      e.stopPropagation();
      close();
    }
  });

  const rowOf = (e: Event): Element | null =>
    e.target instanceof Element ? e.target.closest("[role=option]") : null;
  // The box keeps its focus, and so a phone its keyboard, while a row is pressed.
  list.addEventListener("mousedown", (e) => e.preventDefault());
  list.addEventListener("pointerdown", (e) => {
    pressed = performance.now() - changedAt < SETTLES_MS ? null : rowOf(e);
    if (pressed !== null) p.choosing?.();
  });
  // With one chosen already, the mouse moves the choice, or two would look chosen. At rest where the list opens, it doesn't.
  if (p.first === true)
    list.addEventListener("mousemove", (e) => {
      const li = rowOf(e);
      if (li === null || (e.movementX === 0 && e.movementY === 0)) return;
      const k = [...list.children].indexOf(li);
      if (k !== active) choose(k);
    });
  // Taken as the press ends, on the row it began on: a finger that scrolls the list takes nothing.
  list.addEventListener("click", (e) => {
    const li = rowOf(e);
    // A click with no pointer behind it (a screen reader's) says what it means.
    if (li === null || (li !== pressed && e.detail !== 0)) return;
    pressed = null;
    take([...list.children].indexOf(li));
  });

  return { show, close };
}

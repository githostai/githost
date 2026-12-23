// The page's half of lib/box-draft.ts: every box marked `data-keep` is filled with what its reader
// left in it, and kept as they type.
import * as Box from "./box-draft";
import { cameBack, justDone } from "./came-back";
import { WRITTEN } from "./live-page";
import { newSendId, SEND_ID } from "./sent";

type Field = HTMLTextAreaElement | HTMLInputElement;

/** A browser writes line breaks as LF in a box, whatever the page sent. */
const lf = (s: string): string => s.replace(/\r\n?/g, "\n");

/**
 * What was begun about one commit is now about another, since the page was opened again: said beside its button
 * (`data-keep-moved`), with a link to what came between (`data-keep-since`, an address that ends where the older goes).
 * Where the page says it already, of comments begun earlier, its own link stands.
 */
function sayMoved(form: HTMLFormElement | null, on: string): void {
  for (const line of form?.querySelectorAll<HTMLElement>("[data-keep-moved]") ??
    []) {
    if (line.hidden === false) continue;
    for (const a of line.querySelectorAll<HTMLAnchorElement>(
      "a[data-keep-since]",
    ))
      a.href = `${a.dataset["keepSince"] ?? ""}${encodeURIComponent(on)}`;
    line.hidden = false;
  }
}

/** An answer of `APPROVE` was to what merged into another branch, `base`: said, and left to be given again. */
function sayRebased(form: HTMLFormElement | null, base: string): void {
  for (const line of form?.querySelectorAll<HTMLElement>(
    "[data-keep-rebased]",
  ) ?? []) {
    for (const was of line.querySelectorAll("[data-keep-base-was]"))
      was.textContent = base;
    line.hidden = false;
  }
}

export function keepBoxes(store: Storage, login: string): void {
  // A save that didn't happen answers with a page that holds the words itself (pages/-/kept.astro,
  // pages/-/edit-conflict.astro): what was sent is still being sent, until it's let go there.
  const answering = document.querySelector("[data-kept]");
  if (answering === null) Box.sweep(store, login, justDone());
  const renewed = answering?.getAttribute("data-send-id") ?? "";
  if (renewed !== "") Box.renew(store, login, renewed);
  for (const a of answering?.querySelectorAll("[data-keep-cancel]") ?? [])
    a.addEventListener("click", () => {
      Box.sweep(store, login, true);
    });
  const answers = (box: Field): HTMLInputElement[] => [
    ...(box.form?.querySelectorAll<HTMLInputElement>(
      'input[type="radio"][name="event"]',
    ) ?? []),
  ];
  const keepOne = (box: Field): void => {
    const at = Box.boxAt(location.pathname, box.dataset["keep"] ?? "");
    const was = box.form?.querySelector<HTMLInputElement>(
      `input[type="hidden"][name="${box.name}_was"]`,
    );
    const id = box.form?.querySelector<HTMLInputElement>(
      `input[type="hidden"][name="${SEND_ID}"]`,
    );
    const now = box.form?.querySelector<HTMLInputElement>(
      "input[data-keep-on]",
    )?.value;
    const base = box.form?.querySelector<HTMLInputElement>(
      "input[data-keep-base]",
    )?.value;
    let on = now;
    let from = lf(box.defaultValue);
    /** Storage refused what they typed last: that it isn't kept says nothing of whether it was sent. */
    let unkept = false;
    const save = (sent = false): void => {
      const choice = answers(box).find((a) => a.checked)?.value ?? "";
      try {
        // An answer chosen with nothing typed is kept too, for what it was an answer to.
        if (lf(box.value) === from && (choice === "" || on === undefined))
          Box.drop(store, at);
        else
          Box.keep(store, at, {
            login,
            text: box.value,
            from,
            choice,
            on,
            base,
            id: id?.value,
            sent,
          });
        unkept = false;
      } catch {
        // Storage refused or full: the box still holds the text.
        unkept = true;
      }
    };
    const left = Box.kept(store, at, login);
    if (left?.on !== undefined && now !== undefined && left.on !== now) {
      on = left.on;
      sayMoved(box.form, left.on);
    }
    const answered = left?.choice === "APPROVE" ? left.base : undefined;
    const rebased =
      answered !== undefined && base !== undefined && answered !== base;
    if (rebased) {
      sayRebased(box.form, answered);
      // A browser that filled the form itself chose it already.
      for (const a of answers(box))
        if (a.value === "APPROVE") a.checked = false;
    }
    // Nothing typed here yet: a browser that filled the box itself (Back) has it already.
    if (left !== undefined && lf(box.value) === from) {
      // An edit begun from an older text still says so, and the save is compared with that.
      if (was !== undefined && was !== null) {
        was.value = left.from;
        from = left.from;
      }
      box.value = left.text;
      if (id !== undefined && id !== null && left.id !== undefined)
        id.value = left.id;
      const answer = answers(box).find((a) => a.value === left.choice);
      if (answer !== undefined && !rebased) answer.checked = true;
      const folded = box.closest("details");
      if (folded !== null) folded.open = true;
      // What reads the box as it's typed in (the reach line) hears of it.
      box.dispatchEvent(new Event("input", { bubbles: true }));
    }
    box.addEventListener("input", () => {
      save();
    });
    // Back to this page once what it sent is done: the browser puts those words in the box again, where they'd be
    // posted twice. They go, and what's written next is another. Words that weren't sent are kept, and stay.
    window.addEventListener("pageshow", (e) => {
      if (
        !(e.persisted || cameBack()) ||
        id === undefined ||
        id === null ||
        unkept ||
        Box.kept(store, at, login) !== undefined
      )
        return;
      id.value = newSendId();
      if (lf(box.value) === lf(box.defaultValue)) return;
      box.value = box.defaultValue;
      for (const a of answers(box)) a.checked = a.defaultChecked;
      // What reads the box as it's typed in hears of it, and nothing's kept of an empty one.
      box.dispatchEvent(new Event("input", { bubbles: true }));
      Box.drop(store, at);
    });
    for (const a of answers(box))
      a.addEventListener("change", () => {
        save();
      });
    box.form?.addEventListener("submit", () => {
      save(true);
    });
    for (const a of box.form?.querySelectorAll("[data-keep-cancel]") ?? [])
      a.addEventListener("click", () => {
        Box.drop(store, at);
      });
  };
  const held = new WeakSet<Field>();
  const keepAll = (): void => {
    for (const box of document.querySelectorAll<Field>("[data-keep]")) {
      if (held.has(box)) continue;
      held.add(box);
      keepOne(box);
    }
  };
  keepAll();
  // A box can come later, on a page that keeps up by itself: a merge box's form, once it can merge.
  document.addEventListener(WRITTEN, keepAll);
}

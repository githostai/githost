// A page whose parts each save by themselves, as settings do. Pressing one part's button loads the page again, and
// what somebody had changed in another would be gone without a word (githost#401, #388). So a press that would lose
// changes stops, says so beside each part that has some, and puts focus on the first one's Save. The same press
// again goes on, so nobody is held. Leaving any other way asks only where a text area changed: a login or a tick is
// quick to give again, and a README isn't. Without script nothing stops.

const lines = (text: string): string => text.replaceAll(/\r\n?/g, "\n");

/** Whether `field` holds something other than what's stored. A refused save comes back with what was typed as its
    starting value, and what's stored beside it as `<name>_was`. */
function fieldChanged(field: Element, form: HTMLFormElement): boolean {
  if (field instanceof HTMLSelectElement) {
    const options = [...field.options];
    if (field.name === "" || field.disabled) return false;
    // With none marked, a browser picks the first one that can be picked.
    const was = options.filter((o) => o.defaultSelected);
    const first = options.find((o) => !o.disabled);
    if (was.length === 0 && !field.multiple && first !== undefined)
      return !first.selected;
    return options.some((o) => o.selected !== o.defaultSelected);
  }
  const area = field instanceof HTMLTextAreaElement;
  if (!area && !(field instanceof HTMLInputElement)) return false;
  // A name typed to confirm a deletion, a password and a code aren't changes to keep.
  if (
    field.name === "" ||
    field.disabled ||
    field.matches(
      "[type=hidden], [type=password], [type=submit], [name=verify], [autocomplete=one-time-code]",
    )
  )
    return false;
  if (!area && (field.type === "checkbox" || field.type === "radio"))
    return field.checked !== field.defaultChecked;
  if (lines(field.value) !== lines(field.defaultValue)) return true;
  const was = form.elements.namedItem(`${field.name}_was`);
  return (
    was instanceof HTMLInputElement &&
    was.type === "hidden" &&
    lines(was.value) !== lines(field.value)
  );
}

const parts = (): HTMLFormElement[] =>
  [...document.querySelectorAll<HTMLFormElement>("main form")].filter(
    (form) => form.getAttribute("method")?.toLowerCase() === "post",
  );
const changed = (form: HTMLFormElement): boolean =>
  [...form.elements].some((field) => fieldChanged(field, form));

/** Say in `form` that it isn't saved; its Save, described by that. */
function sayUnsaved(form: HTMLFormElement, at: number): HTMLElement | null {
  const foot = form.querySelector(".set-foot");
  const note = document.createElement("p");
  note.className = "set-unsaved";
  note.id = `set-unsaved-${String(at)}`;
  note.textContent =
    "Your changes here aren't saved. Save them first, or press the other button again to go on without them.";
  if (foot === null) form.append(note);
  else foot.prepend(note);
  const save = (foot ?? form).querySelector<HTMLElement>(
    "button:not([type=button])",
  );
  save?.setAttribute(
    "aria-describedby",
    `${save.getAttribute("aria-describedby") ?? ""} ${note.id}`.trim(),
  );
  return save;
}

function clearNotes(): void {
  for (const note of document.querySelectorAll(".set-unsaved")) {
    const save = document.querySelector(`[aria-describedby~="${note.id}"]`);
    const rest = (save?.getAttribute("aria-describedby") ?? "")
      .replace(note.id, "")
      .trim();
    if (rest === "") save?.removeAttribute("aria-describedby");
    else save?.setAttribute("aria-describedby", rest);
    note.remove();
  }
}

/** On a page of parts that each save by themselves. */
export function stopAtUnsaved(): void {
  /** The form whose press was stopped: pressed again, it goes on. */
  let warned: EventTarget | null = null;
  /** A form is on its way, so the page is leaving as asked. */
  let sending = false;
  document.addEventListener("input", () => (warned = null));
  document.addEventListener(
    "submit",
    (e) => {
      const left = parts().filter((form) => form !== e.target && changed(form));
      clearNotes();
      if (left.length > 0 && warned !== e.target) {
        e.preventDefault();
        e.stopImmediatePropagation();
        warned = e.target;
        left.map(sayUnsaved)[0]?.focus();
        return;
      }
      sending = true;
      // One sent by the page's own script leaves the page where it is.
      setTimeout(() => (sending = !e.defaultPrevented));
    },
    true,
  );
  addEventListener("pageshow", () => (sending = false));
  addEventListener("beforeunload", (e) => {
    const prose = parts()
      .flatMap((form) => [...form.elements].map((field) => ({ field, form })))
      .some(
        ({ field, form }) =>
          field instanceof HTMLTextAreaElement && fieldChanged(field, form),
      );
    if (!sending && prose) e.preventDefault();
  });
}

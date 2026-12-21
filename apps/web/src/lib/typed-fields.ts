// What someone typed in a form, said by the page as it's sent (the server's half: lib/kept-words.ts).
// By its name alone a field can't be told apart: a login is typed on one form and carried unseen by
// another's Remove button. The page knows, and has each field's label, so every form says so here
// with nothing of its own to add. Without script, the fields named as prose are kept as before.
import { TYPED, type TypedField, typedKind } from "./kept-words.ts";

/** A field's label as its reader has it; "" for one with none. */
function labelOf(field: HTMLInputElement | HTMLTextAreaElement): string {
  const by = field.getAttribute("aria-labelledby");
  const words =
    field.labels?.[0]?.textContent ??
    field.getAttribute("aria-label") ??
    (by === null ? null : document.getElementById(by)?.textContent) ??
    "";
  return words.replace(/\s+/g, " ").trim();
}

/**
 * The fields of `form` someone typed in: changed from what the page came with, or, on a page that
 * answered a post (`answered`), anything in them, since that may be what they typed before.
 */
export function typedIn(
  form: HTMLFormElement,
  answered: boolean,
): TypedField[] {
  const typed: TypedField[] = [];
  for (const field of form.elements) {
    const area = field instanceof HTMLTextAreaElement;
    if (!area && !(field instanceof HTMLInputElement)) continue;
    const kind = typedKind(field.type);
    if (
      kind !== undefined &&
      field.name !== "" &&
      !field.matches(":disabled, [autocomplete='one-time-code']") &&
      field.value.trim() !== "" &&
      (answered || field.value !== field.defaultValue)
    )
      typed.push([field.name, labelOf(field), kind]);
  }
  return typed;
}

/** Every form posted from this page says what was typed in it. */
export function sayTyped(answered: boolean): void {
  document.addEventListener("formdata", (e) => {
    const form = e.target;
    if (
      !(form instanceof HTMLFormElement) ||
      form.getAttribute("method")?.toLowerCase() !== "post" ||
      e.formData.has(TYPED)
    )
      return;
    const typed = typedIn(form, answered);
    if (typed.length > 0) e.formData.append(TYPED, JSON.stringify(typed));
  });
}

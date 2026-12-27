// In the browser: a part somebody opened is still open when they come back to its page in this tab. A reader who went from
// a list on Home to each thing in it found the list folded shut each time, and themselves elsewhere on Home (githost#1130).

/** Opens the one `selector` finds where it was left open, and remembers how it's left from now on, under `key`. */
export function keepAsLeft(selector: string, key: string): void {
  const kept = document.querySelector(selector);
  try {
    if (
      kept instanceof HTMLDetailsElement &&
      sessionStorage.getItem(key) === "open"
    )
      kept.open = true;
  } catch {
    // No storage in this browser: it opens as it's written.
  }
  // On the document, since an open page may write the part again. `toggle` doesn't bubble.
  document.addEventListener(
    "toggle",
    ({ target }) => {
      if (!(target instanceof HTMLDetailsElement) || !target.matches(selector))
        return;
      try {
        if (target.open) sessionStorage.setItem(key, "open");
        else sessionStorage.removeItem(key);
      } catch {
        // As above.
      }
    },
    true,
  );
}

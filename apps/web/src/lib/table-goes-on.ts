// A table too wide for a phone says which of its columns are out of sight (githost#1100). Readers took a table that faded at
// the edge for all of it, twice, and what they needed was in the column they couldn't see.

const NAMED = 2;

/** What's said above the table, of the headings past its edge, in order. One with no words is only counted. */
export function goesOn(past: readonly string[]): string | undefined {
  if (past.length === 0) return undefined;
  const words = past.filter((w) => w !== "");
  // The last is never left out: it's often the total.
  const last = words.at(-1);
  if (last === undefined || words.length < past.length)
    return `${String(past.length)} more ${past.length === 1 ? "column" : "columns"} to the right`;
  const shown =
    words.length <= NAMED + 1
      ? words
      : [
          ...words.slice(0, NAMED - 1),
          `${String(words.length - NAMED)} more`,
          last,
        ];
  return `More to the right: ${shown.length === 1 ? last : `${shown.slice(0, -1).join(", ")} and ${last}`}`;
}

/** Puts that line above `table`, kept as the page is resized. Pressed, the table moves to its end. */
export function sayGoesOn(table: HTMLTableElement): void {
  const says = document.createElement("button");
  says.type = "button";
  says.className = "table-goes-on";
  says.hidden = true;
  says.addEventListener("click", () => {
    table.scrollTo({
      left: table.scrollWidth,
      behavior: matchMedia("(prefers-reduced-motion: reduce)").matches
        ? "auto"
        : "smooth",
    });
  });
  const look = (): void => {
    const edge =
      table.getBoundingClientRect().left + table.clientLeft + table.clientWidth;
    const heads = [...(table.rows[0]?.cells ?? [])];
    // Where it stands unscrolled, so the line doesn't change under a finger.
    const past = heads.filter(
      (h) => h.getBoundingClientRect().right + table.scrollLeft > edge + 1,
    );
    const text = goesOn(
      past.map((h) =>
        h.tagName === "TH" ? h.innerText.replace(/\s+/g, " ").trim() : "",
      ),
    );
    says.hidden = text === undefined;
    says.textContent = text ?? "";
  };
  table.before(says);
  look();
  new ResizeObserver(look).observe(table);
}

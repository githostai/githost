// A diff's syntax colors, when some weren't ready as its page was made (githost#796). The page shows the
// lines plain and asks once for the same diff again, which waits for the colors. Each line is colored where
// it is, and only one whose text is the same in both, so nothing that's being read is replaced or moved. A
// line somebody is selecting stays plain, since replacing its text would drop the selection. If nothing
// comes, the diff stays as it is: colors help a reader, and their absence isn't an error to report.

/** The cells that hold a file's lines, in order: every line of a unified diff, or both sides of a split one. */
const cellsOf = (file: Element): HTMLElement[] => [
  ...file.querySelectorAll<HTMLElement>(
    "table.code:not(.split) > tbody > tr:not(.hunk, .note) > td:last-child, table.split td.code",
  ),
];

/** Color the lines under `diff` that aren't yet, from the diff its `data-colors` address answers. */
export async function colorLate(diff: HTMLElement): Promise<void> {
  const from = diff.dataset.colors;
  if (from === undefined) return;
  const html = await fetch(from, { credentials: "same-origin" }).then(
    (res) => (res.ok ? res.text() : null),
    () => null,
  );
  if (html === null) return;
  const colored = new Map(
    [
      ...new DOMParser()
        .parseFromString(html, "text/html")
        .querySelectorAll<HTMLElement>(".file[data-path]"),
    ].map((f) => [f.dataset.path, f]),
  );
  const selected = getSelection();
  for (const file of diff.querySelectorAll<HTMLElement>(".file[data-path]")) {
    const same = colored.get(file.dataset.path);
    if (same === undefined) continue;
    const with_ = cellsOf(same);
    cellsOf(file).forEach((cell, i) => {
      const to = with_[i];
      if (
        to === undefined ||
        to.querySelector("span") === null ||
        cell.querySelector("span") !== null ||
        to.textContent !== cell.textContent ||
        (selected?.isCollapsed === false && selected.containsNode(cell, true))
      )
        return;
      cell.replaceChildren(...document.importNode(to, true).childNodes);
    });
    file.querySelector("table.code")?.classList.add("hl");
  }
}

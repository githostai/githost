// A diff's syntax colors, when some weren't ready as its page was made (githost#796). The page shows the
// lines plain and asks for the same diff again, which waits for the colors, and once more for as long as that
// answer still lacks some, ASKS times at most: a large diff takes longer than one wait. Each line is colored where
// it is, and only one whose text is the same in both, so nothing that's being read is replaced or moved. A
// line somebody is selecting stays plain, since replacing its text would drop the selection. If nothing
// comes, the diff stays as it is: colors help a reader, and their absence isn't an error to report.

/** The cells that hold a file's lines, in order: every line of a unified diff, or both sides of a split one. */
const cellsOf = (file: Element): HTMLElement[] => [
  ...file.querySelectorAll<HTMLElement>(
    "table.code:not(.split) > tbody > tr:not(.hunk, .note) > td:last-child, table.split td.code",
  ),
];

/** How often a page asks for its colors, each time for up to five seconds: past half a minute, what's plain stays so. */
const ASKS = 6;

/**
 * Color the lines of the files `shown` that aren't yet, from the diff that `from` answers: the address in
 * `data-colors`, on a diff that came without all its colors. `shown` is read once the answer is there.
 */
export async function colorLate(
  shown: () => Iterable<HTMLElement>,
  from: string,
): Promise<void> {
  let ask: string | undefined = from;
  for (let n = 0; n < ASKS && ask !== undefined; n++)
    ask = await colorFrom(shown, ask);
}

/** One ask: colors what came, and says where to ask for the rest, when some still isn't ready. */
async function colorFrom(
  shown: () => Iterable<HTMLElement>,
  from: string,
): Promise<string | undefined> {
  const html = await fetch(from, { credentials: "same-origin" }).then(
    (res) => (res.ok ? res.text() : null),
    () => null,
  );
  if (html === null) return undefined;
  const answer = new DOMParser().parseFromString(html, "text/html");
  const colored = new Map(
    [...answer.querySelectorAll<HTMLElement>(".file[data-path]")].map((f) => [
      f.dataset.path,
      f,
    ]),
  );
  const selected = getSelection();
  for (const file of shown()) {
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
  return answer.querySelector<HTMLElement>("[data-colors]")?.dataset.colors;
}

// What whoever merges a pull request has to do themselves (githost#1057), kept in its description as a task list under
// a heading of its own, so a person can edit it and any program on GitHub's API reads it.

export const BEFORE_MERGE = "### Before you merge";
export const AFTER_MERGE = "### After you merge";

/** The most lines each list takes: past a few, nobody reads them before they merge. */
export const MAX_MERGE_LINES = 5;

/** One thing to do on one line: a line break would end the box, and a box of its own would be two. */
const box = (line: string): string =>
  `- [ ] ${line
    .replaceAll(/\s+/g, " ")
    .trim()
    .replace(/^(?:[-*] )?(?:\[[ xX]\] )?/, "")}`;

/** A description with those lists at its end; as it was where there's nothing in them. */
export function withMergeLists(
  body: string | undefined,
  before: readonly string[],
  after: readonly string[],
): string | undefined {
  const lists = (
    [
      [BEFORE_MERGE, before],
      [AFTER_MERGE, after],
    ] as const
  ).flatMap(([heading, lines]) => {
    const said = lines.filter((l) => l.trim() !== "");
    return said.length === 0
      ? []
      : [`${heading}\n\n${said.map(box).join("\n")}`];
  });
  if (lists.length === 0) return body;
  const above = (body ?? "").trimEnd();
  return (above === "" ? lists : [above, ...lists]).join("\n\n");
}

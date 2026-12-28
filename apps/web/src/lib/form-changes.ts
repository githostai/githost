// What a form that holds a whole list, such as an issue's labels, changes of the list it was drawn with (githost#1170). Pure.

/** What a form changes: names it adds to those it was drawn with, and those of them it leaves out. In any case, one name. */
export function changedOf(
  was: readonly string[],
  now: readonly string[],
): { readonly added: readonly string[]; readonly gone: readonly string[] } {
  const lower = (all: readonly string[]) =>
    new Set(all.map((x) => x.toLowerCase()));
  const [before, after] = [lower(was), lower(now)];
  return {
    added: now.filter((x) => !before.has(x.toLowerCase())),
    gone: was.filter((x) => !after.has(x.toLowerCase())),
  };
}

/** What a form's changes did, in a sentence for each kind; `none` where it changed nothing. */
export function changeSaid(
  { added, gone }: ReturnType<typeof changedOf>,
  [put, took]: readonly [string, string],
  none: string,
): string {
  const said = [
    ...(added.length > 0 ? [`${put} ${added.join(", ")}.`] : []),
    ...(gone.length > 0 ? [`${took} ${gone.join(", ")}.`] : []),
  ];
  return said.length === 0 ? none : said.join(" ");
}

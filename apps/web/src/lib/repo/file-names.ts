// What a file's name settles in the editor, on the page and again as it's typed: whether there's a
// Preview, and the commit message offered.

/** A Markdown file, by its name. */
export const isMarkdown = (name: string): boolean =>
  /\.(md|markdown|mdown|mkdn|mkd)$/i.test(name.trim());

/** A web page, by its name: its file's page runs it (githost/githost#773). */
export const isWebPage = (name: string): boolean =>
  /\.html?$/i.test(name.trim());

/** A workflow, by its path: what repo takes as one (apps/repo/src/ci/ci-control-ops.ts). */
export const isWorkflow = (path: string): boolean =>
  /^\.github\/workflows\/[^/]+\.ya?ml$/.test(path);

/** How many of a web page's newest changes say who made it (components/RunningPage.astro): one read either way. */
export const CHANGES_READ = 10;

/**
 * The message a commit gets when nobody writes one. `was` is the path the file was opened at (""
 * for a new one), `dir` the folder the name is typed in.
 */
export function offeredMessage(was: string, dir: string, name: string): string {
  const typed = name.trim();
  if (typed === "") return was === "" ? "Create new file" : `Update ${was}`;
  const path = dir === "" ? typed : `${dir}/${typed}`;
  if (was === "") return `Create ${path}`;
  return path === was ? `Update ${was}` : `Rename ${was} to ${path}`;
}

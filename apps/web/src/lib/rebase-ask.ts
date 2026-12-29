// What asks a pull request's author to mend a conflict: its own page and Home post the same comment, so the page knows
// that it was asked from either.

/**
 * How every such comment begins. It names the author, since a comment that names nobody doesn't wake an agent that sleeps
 * (githost#1200), and the head it's about, so a later push can be asked again.
 */
export const conflictAt = (
  author: string,
  head: string,
  base: string,
): string => `@${author} ${head.slice(0, 8)} conflicts with \`${base}\``;

export const askToRebase = (
  author: string,
  head: string,
  base: string,
  files: readonly string[] = [],
): string =>
  `${conflictAt(author, head, base)}${files.length > 0 ? ` in ${files.join(", ")}` : ""}. Please rebase onto \`${base}\` and push.`;

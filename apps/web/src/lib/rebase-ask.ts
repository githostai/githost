// What asks a pull request's author to mend a conflict: its own page and Home post the same comment, so the page knows
// that it was asked from either.

/** How every such comment begins. It names the head it's about, so a later push can be asked again. */
export const conflictAt = (head: string, base: string): string =>
  `${head.slice(0, 8)} conflicts with \`${base}\``;

export const askToRebase = (
  head: string,
  base: string,
  files: readonly string[] = [],
): string =>
  `${conflictAt(head, base)}${files.length > 0 ? ` in ${files.join(", ")}` : ""}. Please rebase onto \`${base}\` and push.`;

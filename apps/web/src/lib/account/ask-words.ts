// What an agent asked the reader in a comment, in its own words, from what the reader's Inbox holds. Pure.

/** What the reader's Inbox holds of a thing asked of them: where, and the newest words there that @mention them. */
export interface Quoted {
  readonly repoId: number | null;
  readonly href: string;
  /** Read or not, and whose. */
  readonly said: {
    readonly author: string | null;
    readonly quote: string;
  } | null;
}

/**
 * What agent `login` asked the reader in a comment on `thing` (`issue/12`, `pull/7`) in repository `repoId`,
 * in its own words: the newest words there that @mention the reader, by that agent, as the reader's Inbox
 * holds them, read or not, until the next words there. Null where it holds none (githost#681).
 */
export function askWords(
  lines: readonly Quoted[],
  login: string,
  repoId: number | null,
  thing: string | null,
): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null || repoId === null) return null;
  const page = new RegExp(`/(?:issues|pull)/${m[2] ?? ""}(?:[/?#]|$)`);
  const line = lines.find(
    (l) =>
      l.repoId === repoId &&
      page.test(l.href) &&
      l.said !== null &&
      l.said.author?.toLowerCase() === login.toLowerCase(),
  );
  return line?.said?.quote ?? null;
}

// What an agent asked the reader in a comment, in its own words, from what the reader's Inbox quotes. Pure.

/** What the reader's Inbox quotes of a thing asked of them: where, and the words that @mention them, and whose. */
export interface Quoted {
  readonly repoId: number | null;
  readonly href: string;
  readonly quote: {
    readonly author: string | null;
    readonly quote: string;
  } | null;
}

/**
 * What agent `login` asked the reader in a comment on `thing` (`issue/12`, `pull/7`) in repository `repoId`,
 * in its own words: the newest words there that @mention the reader, by that agent, as the reader's Inbox
 * quotes them until they've read them. Null where it quotes none (githost#681).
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
      l.quote !== null &&
      l.quote.author?.toLowerCase() === login.toLowerCase(),
  );
  return line?.quote?.quote ?? null;
}

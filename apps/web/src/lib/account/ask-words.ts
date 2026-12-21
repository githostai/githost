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

/** About how much of a question a row shows: the rest is where it was asked. */
export const ASK_SHOWN = 250;

/**
 * A question as a row shows it, on one line: whole where it fits in `max`; else up to the last sentence's
 * end before `max`, dropping only what follows it; and only where the first sentence is longer than that,
 * up to the last word boundary, with "…" (githost#681).
 */
export function askShown(words: string, max = ASK_SHOWN): string {
  const text = words.replace(/\s+/g, " ").trim();
  if (text.length <= max) return text;
  const head = text.slice(0, max + 1);
  let end = -1;
  for (const m of head.matchAll(/[.?!][)"'\u201d\u2019]*(?=\s)/g))
    end = m.index + m[0].length;
  if (end > 0) return text.slice(0, end);
  const space = head.lastIndexOf(" ", max);
  return (
    (space > 0 ? text.slice(0, space) : text.slice(0, max)).replace(
      /[\s,;:\u2014-]+$/,
      "",
    ) + "…"
  );
}

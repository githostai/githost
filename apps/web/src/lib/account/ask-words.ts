// What an agent asked the reader in a comment, in its own words, from what the reader's Inbox holds. Pure.
import { passageFor } from "@githost/github-shapes/notifications";

/** An issue or pull request an agent asked on, as the Inbox keys it. */
export interface On {
  readonly repoId: number;
  readonly type: "Issue" | "PullRequest";
  readonly number: number;
}

/** What the reader's Inbox holds there that @mentions someone, newest first: who wrote it, and the paragraphs. */
export interface AskedThere extends On {
  readonly mentions: readonly {
    readonly by: number;
    readonly passages: readonly string[];
  }[];
}

/** Where a comment it asked in is: `issue/12` or `pull/7` in a repository; null for anything else. */
export function onOf(repoId: number | null, thing: string | null): On | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  return m === null || repoId === null
    ? null
    : {
        repoId,
        type: m[1] === "pull" ? "PullRequest" : "Issue",
        number: Number(m[2]),
      };
}

/**
 * What the agent with account id `agent` asked `reader`, by login, on `on`: its newest words there that
 * @mention them, read or not. Null where the Inbox holds none (githost#681, #666).
 */
export function askWords(
  asked: readonly AskedThere[],
  agent: number,
  on: On,
  reader: string,
): string | null {
  const there = asked.find(
    (a) =>
      a.repoId === on.repoId && a.type === on.type && a.number === on.number,
  );
  for (const m of there?.mentions ?? []) {
    const words = m.by === agent ? passageFor(m.passages, reader) : undefined;
    if (words !== undefined) return withoutMention(words, reader);
  }
  return null;
}

/**
 * The newest words on `on` that @mention `reader`, whoever wrote them and read or not, as they stand: what a
 * notification still waiting for an answer quotes (githost#793). Undefined where the Inbox holds none.
 */
export function mentionWords(
  asked: readonly AskedThere[],
  on: On,
  reader: string,
): string | undefined {
  for (const a of asked)
    if (a.repoId === on.repoId && a.type === on.type && a.number === on.number)
      for (const m of a.mentions) {
        const words = passageFor(m.passages, reader);
        if (words !== undefined) return words;
      }
  return undefined;
}

/**
 * Words that mention the reader, without the @-mention of them they open with, if they do: what was asked
 * reads as a question, not an address. Words that are only the mention are kept whole.
 */
export function withoutMention(words: string, reader: string): string {
  const at = "@" + reader.toLowerCase();
  const head = words.trimStart();
  const after = head.slice(at.length);
  if (!head.toLowerCase().startsWith(at) || /^[\w-]/.test(after)) return words;
  const rest = after.replace(/^[\s,:;\u2014-]+/, "");
  return rest === "" ? words : rest.charAt(0).toUpperCase() + rest.slice(1);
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

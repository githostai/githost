// What an agent asked the reader in a comment, in its own words, from what the reader's Inbox holds. Pure.
import { anchorOf, passageFor } from "@githost/github-shapes/notifications";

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
    /** Which comment, review comment or review it is, for a link that opens at it. */
    readonly wrote: Wrote | null;
  }[];
  /** Since when nobody waits on the reader there, and whether they wrote there; else the question was put away. Null while somebody does. */
  readonly over: { readonly at: number; readonly answered: boolean } | null;
}

/** What somebody wrote on an issue or pull request, by its kind and id. */
export interface Wrote {
  readonly what: "comment" | "review_comment" | "review";
  readonly id: number;
}

/** `page` opened at what was written there: a question on a long issue is far below its top (githost#388). */
export const atWrote = (page: string, wrote: Wrote | null): string =>
  wrote === null ? page : page + anchorOf(wrote);

const thereOn = (
  asked: readonly AskedThere[],
  on: On,
): AskedThere | undefined =>
  asked.find(
    (a) =>
      a.repoId === on.repoId && a.type === on.type && a.number === on.number,
  );

/**
 * What came of a question the reader was asked on `on` at `since`, by their own Inbox, which knows at once: the agent's
 * account hears only when the agent reads it (githost#388). Null while it's open. One asked again since is open.
 */
export function overOn(
  asked: readonly AskedThere[],
  on: On,
  since: number,
): AskedThere["over"] {
  const over = thereOn(asked, on)?.over ?? null;
  return over !== null && over.at > since ? over : null;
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

/** Where a comment it asked in is: an issue's or a pull request's page, or null for anything else. */
export function askedHref(repo: string, thing: string | null): string | null {
  const m = /^(issue|pull)\/(\d+)$/.exec(thing ?? "");
  if (m === null) return null;
  return `/${repo}/${m[1] === "pull" ? "pull" : "issues"}/${m[2] ?? ""}`;
}

/** A question in its words, and what it was written in. */
export interface AskWords {
  readonly words: string;
  readonly wrote: Wrote | null;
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
): AskWords | null {
  for (const m of thereOn(asked, on)?.mentions ?? []) {
    const words = m.by === agent ? passageFor(m.passages, reader) : undefined;
    if (words !== undefined)
      return { words: withoutMention(words, reader), wrote: m.wrote };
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

/**
 * What a message asks, for a row that quotes it: all of a short one; of a longer one the paragraph that ends in its
 * question, since a message often leads up to that; with no question mark, its first paragraph.
 */
export function askInMessage(text: string): string {
  const whole = text.trim();
  if (whole.length <= ASK_SHOWN) return whole;
  const parts = whole.split(/\n\s*\n/);
  return (
    parts.findLast((p) => /\?["”')*_]*\s*$/.test(p)) ??
    parts.findLast((p) => p.includes("?")) ??
    parts[0] ??
    whole
  );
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

// What an agent asked the reader in a comment, in its own words, from what the reader's Inbox holds. Pure.
import { anchorOf, passageFor } from "@githost/github-shapes/notifications";
import type { Whole } from "../home/whole-question.ts";

import { sentenceAt } from "@githost/lib/question";
export { askInMessage, askShown } from "@githost/lib/question";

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
    readonly wrote: Wrote;
    /** All of a question that waits (Inbox.ReadyMention). */
    readonly whole?: Whole | undefined;
  }[];
  /** When the reader last answered everybody there, or put it all away. One asked since still waits (`overOn`). Null for never. */
  readonly over: { readonly at: number; readonly answered: boolean } | null;
  /** The same of one agent's question alone: another's there still waits (githost#1160). */
  readonly overFor?:
    | { readonly by: number; readonly at: number; readonly answered: boolean }
    | undefined;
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
 * What came of a question `agent` asked the reader on `on` at `since`, by their own Inbox, which knows at once: the agent's
 * account hears only when the agent reads it (githost#388). Null while it's open. One asked again since is open.
 */
export function overOn(
  asked: readonly AskedThere[],
  on: On,
  since: number,
  agent: number,
): AskedThere["over"] {
  const there = thereOn(asked, on);
  const all = there?.over ?? null;
  if (all !== null && all.at > since) return all;
  const its = there?.overFor;
  return its !== undefined && its.by === agent && its.at > since
    ? { at: its.at, answered: its.answered }
    : null;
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
  readonly whole?: Whole | undefined;
  readonly wrote: Wrote;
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
      return {
        words: withoutMention(words, reader),
        ...wholeTo(m.whole, reader),
        wrote: m.wrote,
      };
  }
  return null;
}

/**
 * The words on `on` that @mention `reader`, whoever wrote them and read or not, as they stand and newest first:
 * what a notification still waiting for an answer quotes (githost#793), and whose they are (githost#157).
 */
export function mentionsOf(
  asked: readonly AskedThere[],
  on: On,
  reader: string,
): readonly { readonly by: number; readonly words: string }[] {
  return (thereOn(asked, on)?.mentions ?? []).flatMap((m) => {
    const words = passageFor(m.passages, reader);
    return words === undefined ? [] : [{ by: m.by, words }];
  });
}

/** A question whole, without the mention it opens with. */
export const wholeTo = (
  whole: Whole | undefined,
  reader: string,
): { readonly whole?: Whole } =>
  whole === undefined
    ? {}
    : { whole: { ...whole, text: withoutMention(whole.text, reader) } };

/**
 * Words that mention the reader, from the sentence that does: a line shows only so much, and what comes before may be for
 * somebody else (githost#1197).
 */
export function fromMention(words: string, reader: string): string {
  const at = words
    .toLowerCase()
    .search(new RegExp(`@${reader.toLowerCase()}(?![\\w/-])`));
  return at < 0 ? words : words.slice(sentenceAt(words, at));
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

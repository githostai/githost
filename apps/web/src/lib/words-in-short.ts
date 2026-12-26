// What one page's changes come to, in a line: "1 sentence gone, 30 changed, 2 new" (githost#1095, #1103). Pure.
import { counted } from "./format.ts";
import type { ChangedWords } from "./changed-words.ts";
import {
  type PageWords,
  pagesIn,
  type WordsChanged,
} from "./repo/words-changed.ts";

export function inShort(
  { gone, changed, fresh, alike }: ChangedWords,
  byLine: boolean,
): string {
  const noun = byLine ? "line" : "sentence";
  const n = (many: number): string => many.toLocaleString("en-US");
  const parts = [
    ...(gone.length > 0 ? [`${counted(gone.length, noun)} gone`] : []),
    ...(changed.length > 0
      ? [
          gone.length > 0
            ? `${n(changed.length)} changed`
            : `${counted(changed.length, noun)} changed`,
        ]
      : []),
  ];
  const said =
    parts.length > 0
      ? [...parts, fresh.length === 0 ? "none new" : `${n(fresh.length)} new`]
      : [
          `every ${noun} still there`,
          fresh.length === 0 ? "none new" : `${n(fresh.length)} new`,
        ];
  const more =
    alike === 0
      ? ""
      : `. ${n(alike)} more ${alike === 1 ? "differs" : "differ"} only in punctuation or capitals`;
  return said.join(", ") + more;
}

/** What several pages come to, in the line that opens them: "words gone or changed on 2 of them" (githost#1108). */
export function pagesInShort(pages: readonly PageWords[]): string {
  const many = (is: (p: PageWords) => boolean): number =>
    pages.filter(is).reduce((n, p) => n + pagesIn(p), 0);
  const unread = many((p) => p.is === "unread");
  const hurt = many(
    (p) =>
      p.is === "deleted" ||
      (p.is === "compared" && p.words.gone.length + p.words.changed.length > 0),
  );
  const of = (n: number): string =>
    n === many(() => true)
      ? "each of them"
      : `${n.toLocaleString("en-US")} of them`;
  if (hurt === 0 && unread === 0) return "every sentence still there";
  return [
    ...(hurt > 0 ? [`words gone or changed on ${of(hurt)}`] : []),
    ...(unread > 0 ? [`githost can't compare ${of(unread)}`] : []),
  ].join(", ");
}

/**
 * What's gone, for beside the link to the finished page, which can't show what's missing from it (githost#1114): a sentence
 * lost on several pages is one, and where that's all, `only` is the sentence. Undefined where nothing is known to be gone,
 * which is never said: a page may not have been compared.
 */
export function goneInShort(
  words: WordsChanged | "unread" | undefined,
): { readonly says: string; readonly only: string | undefined } | undefined {
  if (words === undefined || words === "unread") return undefined;
  const lost = words.pages.filter(
    (p) => p.is === "compared" && p.words.gone.length > 0,
  );
  const gone = new Set(
    lost.flatMap((p) => (p.is === "compared" ? p.words.gone : [])),
  );
  const files = words.pages.filter((p) => p.is === "deleted").length;
  const noun = lost.every((p) => p.is === "compared" && p.byLine)
    ? "line"
    : "sentence";
  const all = gone.size + files;
  if (all === 0) return undefined;
  const parts = [
    ...(gone.size > 0 ? [counted(gone.size, noun)] : []),
    ...(files > 0 ? [counted(files, "whole file")] : []),
  ];
  return {
    says: `${parts.join(" and ")} ${all === 1 ? "is" : "are"} gone`,
    only: all === 1 ? [...gone][0] : undefined,
  };
}

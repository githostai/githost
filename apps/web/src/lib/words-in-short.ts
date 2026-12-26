// What one page's changes come to, in a line: "1 sentence gone, 30 changed, 2 new" (githost#1095, #1103). Pure.
import { counted } from "./format.ts";
import type { ChangedWords } from "./changed-words.ts";
import { type PageWords, pagesIn } from "./repo/words-changed.ts";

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

// What one page's changes come to, in a line: "1 sentence gone, 30 changed, 2 new" (githost#1095, #1103). Pure.
import { counted } from "./format.ts";
import type { ChangedWords, Run } from "./changed-words.ts";
import { textKind } from "./gone-and-new.ts";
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

/** What the top of a page says of the words a change touched: a sentence, and the one it's about where there's only one. */
export interface WordsAtTop {
  readonly says: string;
  /** The one sentence that's gone. */
  readonly gone?: string | undefined;
  /** The one that was changed, with what went and what came. */
  readonly changed?: readonly Run[] | undefined;
  /** Files it changed too that hold other things than sentences, such as a script or a style. */
  readonly uncompared: readonly string[];
}

/**
 * For beside the link to the finished page, which can't show what's missing from it (githost#1114). Something gone comes
 * first, then what was changed: a rule turned round by one word is in neither the page's look nor what's gone. A sentence
 * lost or changed on several pages is one.
 *
 * Where nothing is gone or changed it says that too, since a new reader took silence for something still to check
 * (githost#1142). It's what makes people stop looking, so it's said only where all of it was compared, as `whole` has it,
 * and only of the file: a sentence can still be in it and be hidden on the page. Otherwise undefined, and nothing is said.
 */
export function wordsAtTop(
  words: WordsChanged | "unread" | undefined,
  /** The files changed, and whether they're all of the work. */
  work: {
    readonly files: readonly {
      readonly path: string;
      readonly status: string;
    }[];
    readonly whole: boolean;
  },
): WordsAtTop | undefined {
  if (words === undefined || words === "unread") return undefined;
  const pages = words.pages.filter((p) => p.is === "compared");
  const touched = pages.filter(
    (p) => p.words.gone.length + p.words.changed.length > 0,
  );
  const noun =
    pages.length > 0 &&
    (touched.length > 0 ? touched : pages).every((p) => p.byLine)
      ? "line"
      : "sentence";
  const gone = [...new Set(pages.flatMap((p) => p.words.gone))];
  const changed = [
    ...new Map(
      pages
        .flatMap((p) => p.words.changed)
        .map((runs) => [JSON.stringify(runs), runs] as const),
    ).values(),
  ];
  const files = words.pages.filter((p) => p.is === "deleted").length;
  const n = (many: number): string => many.toLocaleString("en-US");
  const were = (many: number): string =>
    `${n(many)} ${many === 1 ? "was" : "were"} changed`;
  const all = gone.length + files;
  const uncompared = work.files
    .filter(
      (f) =>
        f.status !== "added" &&
        f.status !== "copied" &&
        textKind(f.path) === undefined,
    )
    .map((f) => f.path);
  if (all > 0) {
    const parts = [
      ...(gone.length > 0 ? [counted(gone.length, noun)] : []),
      ...(files > 0 ? [counted(files, "whole file")] : []),
    ];
    return {
      says: `${parts.join(" and ")} ${all === 1 ? "is" : "are"} gone${changed.length > 0 ? `, and ${were(changed.length)}` : ""}`,
      gone: all === 1 ? gone[0] : undefined,
      uncompared: [],
    };
  }
  const compared =
    work.whole &&
    words.more === 0 &&
    words.pages.length > 0 &&
    pages.length === words.pages.length &&
    words.numbers.length === 0;
  if (changed.length > 0)
    return {
      says: compared
        ? `No ${noun} is gone, and ${were(changed.length)}`
        : `${counted(changed.length, noun)} ${changed.length === 1 ? "was" : "were"} changed`,
      changed: changed.length === 1 ? changed[0] : undefined,
      uncompared: compared ? uncompared : [],
    };
  if (!compared || pages.some((p) => p.words.alike > 0)) return undefined;
  const fresh = new Set(pages.flatMap((p) => p.words.fresh)).size;
  const one = pages.reduce((sum, p) => sum + pagesIn(p), 0) === 1;
  return {
    says: `Every ${noun} that was in the ${one ? "file" : "files"} is still ${one ? "in it" : "there"}, word for word, and ${fresh === 0 ? "none is" : `${n(fresh)} ${fresh === 1 ? "is" : "are"}`} new`,
    uncompared,
  };
}

// What one page's changes come to, in a line: "1 sentence gone, 30 changed, 2 new" (githost#1095, #1103). Pure.
import type { CodeDiffFile } from "@githost/engine/contract";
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
  /** "No sentence is gone", after what was changed, where that's known. */
  readonly none?: string | undefined;
  /** Something besides the words changed in the pages it speaks of. */
  readonly besides: boolean;
  /** Files of other things than sentences that it deleted, and that it changed, such as a script or a style. */
  readonly deleted: readonly string[];
  /** The paths where files stood that now have another: a page's old address leads nowhere. */
  readonly renamed: readonly string[];
  readonly uncompared: readonly string[];
}

/** "1 sentence is gone, 2 are in fewer places, and 3 were changed" */
const listed = (parts: readonly string[]): string =>
  parts.length < 3
    ? parts.join(", and ")
    : `${parts.slice(0, -1).join(", ")}, and ${parts.at(-1) ?? ""}`;

/**
 * For beside the link to the finished page, which can't show what's missing from it (githost#1114). Something gone comes
 * first, then what was changed: a rule turned round by one word is in neither the page's look nor what's gone. A sentence
 * lost or changed on several pages is one.
 *
 * Where nothing is gone it says that too, since a new reader took silence for something still to check (githost#1142).
 * It's what makes people stop looking, so it comes after what was changed, and is said only where all of it was compared:
 * `whole` has it that these files are all of the work, from where its branch stood before. And it's said only of the
 * file: a sentence can still be in it and be hidden on the page, so `besides` is said with it. Otherwise undefined.
 */
export function wordsAtTop(
  words: WordsChanged | "unread" | undefined,
  /** The files changed, and whether they're all of the work. */
  work: {
    readonly files: readonly Pick<
      CodeDiffFile,
      "path" | "oldPath" | "status" | "additions" | "deletions" | "binary"
    >[];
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
  const gone = [
    ...new Set(
      pages.flatMap((p) => p.words.gone.filter((s) => !p.still.includes(s))),
    ),
  ];
  const fewer = [...new Set(pages.flatMap((p) => p.still))].filter(
    (s) => !gone.includes(s),
  );
  const changed = [
    ...new Map(
      pages
        .flatMap((p) => p.words.changed)
        .map((runs) => [JSON.stringify(runs), runs] as const),
    ).values(),
  ];
  const files = words.pages.filter((p) => p.is === "deleted").length;
  const priced = words.numbers.reduce((sum, list) => sum + list.pages, 0);
  const n = (many: number): string => many.toLocaleString("en-US");
  const be = (many: number): string => (many === 1 ? "is" : "are");
  const were = (many: number): string => (many === 1 ? "was" : "were");
  const others = work.files.filter((f) => textKind(f.path) === undefined);
  const deleted = others
    .filter((f) => f.status === "deleted")
    .map((f) => f.path);
  const renamed = work.files.flatMap((f) =>
    f.status === "renamed" && f.oldPath !== null ? [f.oldPath] : [],
  );
  const besides = words.besides.length > 0;
  const all = gone.length + files;
  const parts: string[] = [];
  if (all > 0)
    parts.push(
      `${[
        ...(gone.length > 0 ? [counted(gone.length, noun)] : []),
        ...(files > 0 ? [counted(files, "whole file")] : []),
      ].join(" and ")} ${be(all)} gone`,
    );
  // The first number of sentences says that it's of sentences.
  let first = gone.length === 0;
  const add = (many: number, does: string): void => {
    if (many === 0) return;
    parts.push(`${first ? counted(many, noun) : n(many)} ${does}`);
    first = false;
  };
  add(fewer.length, `${be(fewer.length)} in fewer places than before`);
  add(changed.length, `${were(changed.length)} changed`);
  if (priced > 0)
    parts.push(
      `${parts.length === 0 ? "Numbers" : "numbers"} were changed on ${counted(priced, "page")}`,
    );
  if (all + fewer.length > 0)
    return {
      says: listed(parts),
      gone: all + fewer.length === 1 ? (gone[0] ?? fewer[0]) : undefined,
      besides: false,
      deleted,
      renamed,
      uncompared: [],
    };
  const compared =
    work.whole && words.more === 0 && pages.length === words.pages.length;
  const uncompared = compared
    ? others
        .filter(
          (f) =>
            !["added", "copied", "deleted"].includes(f.status) &&
            // Only its name is another.
            !(
              f.status === "renamed" &&
              !f.binary &&
              f.additions === 0 &&
              f.deletions === 0
            ),
        )
        .map((f) => f.path)
    : [];
  const rest = { besides, deleted, renamed, uncompared };
  const none = compared ? `No ${noun} is gone` : undefined;
  if (parts.length > 0)
    return {
      says: listed(parts),
      changed: changed.length === 1 && priced === 0 ? changed[0] : undefined,
      none,
      ...rest,
    };
  if (!compared || pages.length === 0) return undefined;
  const alike = pages.reduce((sum, p) => sum + p.words.alike, 0);
  if (alike > 0)
    return {
      says: `${counted(alike, noun)} ${alike === 1 ? "differs" : "differ"} only in punctuation or capitals`,
      none,
      ...rest,
    };
  const fresh = new Set(pages.flatMap((p) => p.words.fresh)).size;
  const one = pages.reduce((sum, p) => sum + pagesIn(p), 0) === 1;
  return {
    says: `Every ${noun} that was in the ${one ? "file" : "files"} is still ${one ? "in it" : "there"}, word for word, and ${fresh === 0 ? "none is" : `${n(fresh)} ${be(fresh)}`} new`,
    ...rest,
  };
}

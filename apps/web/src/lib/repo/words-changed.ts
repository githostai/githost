// What an open pull request does to the words of the pages it changes (githost#1095), for the part above its merge box
// (components/collab/WordsChanged.astro). githost reads both versions itself, so it rests on nobody's account of the work.
//
// Calls: none where its page read knows that it changes no page of words; else the comparison's list of files
// (1) and then the old and the new versions of at most COMPARED of them, all of each at once (2), whatever its size.
import { failureLine } from "@githost/lib/failure-line";
import type { CodeDiffFile } from "@githost/engine/contract";
import { CAP_PATHS } from "@githost/repo/overlaps";
import { type ChangedWords, changedWords } from "../changed-words.ts";
import {
  besidesWords,
  goneAndNew,
  mostLost,
  textKind,
  titlesOf,
} from "../gone-and-new.ts";
import {
  type NumbersAlike,
  type NumbersPage,
  numbersAlike,
} from "../numbers-alike.ts";

/**
 * How many files are compared: the ones that lose the most lines, since what's gone is what nobody sees. A page that
 * lost one rule loses one line and so comes last (githost#1108), which is why it's many more than most changes touch.
 */
const COMPARED = 20;
/** The most text compared in all, in characters: a small page takes under a millisecond, and 256 KB of one about 100. */
const MOST = 2 * 1024 * 1024;
const TURNED = 0.7;
/** The files that `changedFiles` lists: with this many there may be more. */
export const FILES = 100;
/** How many of the rest are named. */
const NAMED = 5;

export type PageWords =
  | {
      readonly is: "compared";
      readonly path: string;
      /** How many different sentences it had. */
      readonly was: number;
      readonly words: ChangedWords;
      /** Those of its gone sentences that still stand somewhere else in it. */
      readonly still: readonly string[];
      /** It's a list of lines, such as prices: its lines are compared and not its sentences. */
      readonly byLine: boolean;
      /** The other pages where the very same words are gone, changed and new. */
      readonly also: readonly string[];
    }
  | { readonly is: "deleted"; readonly path: string }
  /** Too long, or not text: nothing can be said of it. */
  | { readonly is: "unread"; readonly path: string };

export interface WordsChanged {
  /**
   * Those that lost something first, and of them the one whose lost sentence is least like anything new in it. Pages that
   * changed in the very same way are one entry; of entries alike in what they lost, the one with fewer pages is first.
   */
  readonly pages: readonly PageWords[];
  /** Pages where one sentence changed, and only in its numbers: each a list, and none of them is in `pages`. */
  readonly numbers: readonly NumbersAlike[];
  /** Other pages of words it changes that weren't compared. */
  readonly more: number;
  /** The paths of the first few of those: a rule may be lost in one, and nothing else says which they are. */
  readonly others: readonly string[];
  /** The compared pages where something besides the words changed too, such as a link's address or a script. */
  readonly besides: readonly string[];
  /** Whether every file it changes was looked at to find its pages, and the commit they're compared with. */
  readonly listed: boolean;
  readonly from: string;
}

/**
 * How surely a page lost something, for which one stands open: by its sentence least like anything new, or for one whose
 * number, "no" or "only" changed, more surely than a sentence put wholly another way. In a list, numbers just change.
 */
const likelyLost = (p: PageWords & { is: "compared" }): number =>
  Math.max(
    mostLost(p.words) ?? -1,
    p.words.telling > 0 && !p.byLine ? TURNED : -1,
  );

/** Past this many sentences gone, what's said of a page has its own length in it (WordsOfPage's "Mostly rewritten"). */
const ITS_OWN = 8;

/**
 * Pages that changed in the very same way are one, so a new footer on twenty pages doesn't hide the page where something
 * else changed too. Only the same words are the same: "a price changed" on each would hide the one price that's wrong.
 */
function together(pages: readonly PageWords[]): readonly PageWords[] {
  const by = new Map<string, PageWords & { is: "compared" }>();
  const out: PageWords[] = [];
  for (const p of pages) {
    if (p.is !== "compared" || p.words.gone.length > ITS_OWN) {
      out.push(p);
      continue;
    }
    const key = JSON.stringify([p.byLine, p.words, p.still]);
    const first = by.get(key);
    by.set(
      key,
      first === undefined ? p : { ...first, also: [...first.also, p.path] },
    );
  }
  return [...out, ...by.values()];
}

/** How many pages an entry speaks for. */
export const pagesIn = (p: PageWords): number =>
  p.is === "compared" ? 1 + p.also.length : 1;

/** What it asks of the code reads (lib/code/reads.ts). */
export interface Reads {
  readonly changedFiles: (
    repo: string,
    q: { base: string; head: string; pull: number | undefined },
  ) => Promise<{
    files: Pick<
      CodeDiffFile,
      "path" | "oldPath" | "status" | "additions" | "deletions"
    >[];
    mergeBase: string | null;
  }>;
  /** Each file's text at a commit, by its path: none for one that's too long or isn't text. */
  readonly texts: (
    repo: string,
    q: { ref: string; paths: readonly string[]; pull: number | undefined },
  ) => Promise<ReadonlyMap<string, string>>;
}

/**
 * Undefined where it changes no words that were there before: none of its files has any, or all of those are new.
 * "unread" where it changes some, and githost couldn't compare them now.
 */
export async function wordsChanged(
  code: Reads,
  repo: string,
  /** A pull request, or without a number, a commit against its parent. */
  pull: {
    readonly number: number | undefined;
    readonly base: string;
    readonly head: string;
    /**
     * The files it changes, as its page read has them: the first CAP_PATHS by path. Undefined where they aren't worked out
     * yet, as in the first moments after it's opened, so its list of files is asked for before anything is left unsaid.
     */
    readonly paths: readonly string[] | undefined;
  },
): Promise<WordsChanged | "unread" | undefined> {
  const { paths } = pull;
  if (
    paths !== undefined &&
    paths.length < CAP_PATHS &&
    !paths.some((p) => textKind(p) !== undefined)
  )
    return undefined;
  try {
    const { files, mergeBase } = await code.changedFiles(repo, {
      base: pull.base,
      head: pull.head,
      pull: pull.number,
    });
    if (mergeBase === null) return "unread";
    const all = files
      .filter(
        (f) =>
          f.status !== "added" &&
          f.status !== "copied" &&
          textKind(f.path) !== undefined &&
          !(f.status === "renamed" && f.additions === 0 && f.deletions === 0),
      )
      .toSorted(
        (a, b) => (b.deletions ?? Infinity) - (a.deletions ?? Infinity),
      );
    if (all.length === 0) return undefined;
    const asked = all.slice(0, COMPARED);
    const kept = asked.filter((f) => f.status !== "deleted");
    const at = (
      ref: string,
      paths: readonly string[],
    ): Promise<ReadonlyMap<string, string>> =>
      paths.length === 0
        ? Promise.resolve(new Map())
        : code.texts(repo, { ref, paths, pull: pull.number });
    const [old, now] = await Promise.all([
      at(
        mergeBase,
        kept.map((f) => f.oldPath ?? f.path),
      ),
      at(
        pull.head,
        kept.map((f) => f.path),
      ),
    ]);
    const pages: PageWords[] = [];
    const compared: NumbersPage[] = [];
    const left: string[] = [];
    const besides: string[] = [];
    let read = 0;
    for (const { path, oldPath, status } of asked) {
      const before = old.get(oldPath ?? path);
      const after = now.get(path);
      if (status === "deleted") pages.push({ is: "deleted", path });
      else if (before === undefined || after === undefined)
        pages.push({ is: "unread", path });
      else if (read + before.length + after.length > MOST) left.push(path);
      else {
        read += before.length + after.length;
        const kind = textKind(path) ?? "lines";
        const { gone, fresh, still, was } = goneAndNew(before, after, kind);
        const words = changedWords(gone, fresh);
        if (besidesWords(before, after, kind)) besides.push(path);
        if (kind !== "lines")
          compared.push({ path, titles: titlesOf(after, kind), words });
        pages.push({
          is: "compared",
          path,
          words,
          still: words.gone.filter((s) => still.includes(s)),
          was,
          byLine: kind === "lines",
          also: [],
        });
      }
    }
    const lost = (p: PageWords): number =>
      p.is === "deleted" ? 2 : p.is === "compared" ? likelyLost(p) : 0;
    const { lists, listed } = numbersAlike(
      compared.toSorted((a, b) => (a.path < b.path ? -1 : 1)),
    );
    return {
      numbers: lists,
      // Sorting keeps the order of equals, so the fewest pages come first of those alike in what they lost.
      pages: together(pages.filter((p) => !listed.has(p.path)))
        .toSorted((a, b) => pagesIn(a) - pagesIn(b))
        .toSorted((a, b) => lost(b) - lost(a)),
      more: all.length - pages.length,
      others: [...left, ...all.slice(COMPARED).map((f) => f.path)].slice(
        0,
        NAMED,
      ),
      besides,
      listed: files.length < FILES,
      from: mergeBase,
    };
  } catch (e) {
    console.error(
      failureLine(
        `the words ${pull.number === undefined ? `commit ${pull.head}` : `pull request ${String(pull.number)}`} changes couldn't be compared`,
        e,
      ),
    );
    return "unread";
  }
}

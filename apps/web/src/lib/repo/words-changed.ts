// What an open pull request does to the words of the pages it changes (githost#1095), for the part above its merge box
// (components/collab/WordsChanged.astro). githost reads both versions itself, so it rests on nobody's account of the work.
//
// Calls: none where its page read knows that it changes no page of words; else the comparison's list of files
// (1) and both versions of at most COMPARED of them (2 each), whatever its size.
import { failureLine } from "@githost/lib/failure-line";
import type { CodeDiffFile } from "@githost/engine/contract";
import { CAP_PATHS } from "@githost/repo/overlaps";
import { type ChangedWords, changedWords } from "../changed-words.ts";
import {
  type GoneAndNew,
  goneAndNew,
  mostLost,
  textKind,
} from "../gone-and-new.ts";

/** How many files are compared: the ones that lose the most lines, since what's gone is what nobody sees. */
const COMPARED = 3;
const TURNED = 0.7;
/** How many of the rest are named. */
const NAMED = 5;
/** The longest version read. A page of words is far shorter, and what's longer is data. */
const MOST = 512 * 1024;

export type PageWords =
  | {
      readonly is: "compared";
      readonly path: string;
      /** How many different sentences it had. */
      readonly was: number;
      readonly words: ChangedWords;
      /** It's a list of lines, such as prices: its lines are compared and not its sentences. */
      readonly byLine: boolean;
    }
  | { readonly is: "deleted"; readonly path: string }
  /** Too long, or not text: nothing can be said of it. */
  | { readonly is: "unread"; readonly path: string };

export interface WordsChanged {
  /** Those that lost something first, and of them the one whose lost sentence is least like anything new in it. */
  readonly pages: readonly PageWords[];
  /** Other pages of words it changes that weren't compared. */
  readonly more: number;
  /** The paths of the first few of those: a rule may be lost in one, and nothing else says which they are. */
  readonly others: readonly string[];
}

const marked = ({ gone, fresh, was }: GoneAndNew) => ({
  words: changedWords(gone, fresh),
  was,
});

/**
 * How surely a page lost something, for which one stands open: by its sentence least like anything new, or for one whose
 * number, "no" or "only" changed, more surely than a sentence put wholly another way. In a list, numbers just change.
 */
const likelyLost = (p: PageWords & { is: "compared" }): number =>
  Math.max(
    mostLost(p.words) ?? -1,
    p.words.telling > 0 && !p.byLine ? TURNED : -1,
  );

/** What it asks of the code reads (lib/code/reads.ts). */
export interface Reads {
  readonly changedFiles: (
    repo: string,
    q: { base: string; head: string; pull: number },
  ) => Promise<{
    files: Pick<
      CodeDiffFile,
      "path" | "oldPath" | "status" | "additions" | "deletions"
    >[];
    mergeBase: string | null;
  }>;
  readonly text: (
    repo: string,
    q: { ref: string; path: string; pull: number; most: number },
  ) => Promise<string | undefined>;
}

/**
 * Undefined where it changes no words that were there before: none of its files has any, or all of those are new.
 * "unread" where it changes some, and githost couldn't compare them now.
 */
export async function wordsChanged(
  code: Reads,
  repo: string,
  pull: {
    readonly number: number;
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
    const at = (ref: string, path: string) =>
      code.text(repo, { ref, path, pull: pull.number, most: MOST });
    const pages = await Promise.all(
      all.slice(0, COMPARED).map(async (f): Promise<PageWords> => {
        const { path } = f;
        if (f.status === "deleted") return { is: "deleted", path };
        const [before, after] = await Promise.all([
          at(mergeBase, f.oldPath ?? path),
          at(pull.head, path),
        ]);
        const kind = textKind(path) ?? "lines";
        return before === undefined || after === undefined
          ? { is: "unread", path }
          : {
              is: "compared",
              path,
              ...marked(goneAndNew(before, after, kind)),
              byLine: kind === "lines",
            };
      }),
    );
    const lost = (p: PageWords): number =>
      p.is === "deleted" ? 2 : p.is === "compared" ? likelyLost(p) : 0;
    return {
      pages: pages.toSorted((a, b) => lost(b) - lost(a)),
      more: all.length - pages.length,
      others: all.slice(COMPARED, COMPARED + NAMED).map((f) => f.path),
    };
  } catch (e) {
    console.error(
      failureLine(
        `the words pull request ${String(pull.number)} changes couldn't be compared`,
        e,
      ),
    );
    return "unread";
  }
}

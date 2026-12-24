// What leads a repository's front page: its README, or its files where it has none. Nearly always a
// few tenths of a second, but now and then the README takes seconds (githost#796), and the rest of the
// page is ready long before. So the page gives it a moment, then goes out without it, and an island
// puts it in its place when it comes (components/repo/LateFront.astro).
import type { Readme, Tree, TreeCommits } from "../api.ts";
import { ApiError } from "../api-error.ts";
import type { CodeReads } from "../code/reads.ts";

/**
 * How long the page waits for its README, or for how a fork stands, before it goes out without it. The README kept
 * in the repository takes 0.13 s or less on githost.ai. What takes longer than this is mostly an engine starting,
 * which is well over a second, so waiting longer would only add to it.
 */
export const FRONT_WITHIN_MS = 300;

/** Reading it took longer than the page waits, or failed the first time. */
export const LATE = "late";
export type Late = typeof LATE;

/** The README; without one, the files that stand in its place and each one's last commit. */
export type Front =
  | { readonly readme: Readme }
  | {
      readonly readme: null;
      /** Null where no branch has files yet. */
      readonly tree: Tree | null;
      /** Null when it couldn't be read: the list shows sizes instead. */
      readonly commits: TreeCommits | null;
    };

/** What leads `name`'s front page. Calls: the README (1), and without one the files and their commits (2). */
export async function readFront(
  code: Pick<CodeReads, "readme" | "tree" | "treeCommits">,
  name: string,
): Promise<Front> {
  const readme = await code.readme(name, {});
  if (readme !== null) return { readme };
  const [tree, commits] = await Promise.all([
    code.tree(name, {}).catch((e: unknown) => {
      if (e instanceof ApiError && e.status === 404) return null;
      throw e;
    }),
    code.treeCommits(name, {}).catch(() => null),
  ]);
  return { readme, tree, commits };
}

/** `read`, or LATE when it takes longer than `ms`. One that fails in time fails here. */
export async function orLate<T>(
  read: Promise<T>,
  ms: number = FRONT_WITHIN_MS,
): Promise<T | Late> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<Late>((done) => {
    timer = setTimeout(() => done(LATE), ms);
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A README, or LATE when it takes too long or fails: the island asks once more, and says so in the
 * README's place if it can't be read, rather than the whole page failing for it.
 */
export const readmeOrLate = <T>(read: Promise<T>): Promise<T | Late> =>
  orLate(read.catch((): Late => LATE));

/**
 * A README for somebody signed out, or null where not finding one is right: no branch they may see is there. A public
 * repository's saved work isn't told to strangers, though githost knows that the repository isn't empty
 * (githost/githost#954). `branches` says whether they see any.
 */
export async function orNone<T>(
  read: Promise<T>,
  branches: () => Promise<boolean>,
): Promise<T | null> {
  try {
    return await read;
  } catch (e) {
    if (e instanceof ApiError && e.status === 404 && !(await branches()))
      return null;
    throw e;
  }
}

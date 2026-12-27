// A repository larger than the git engine can open (githost#411). The engine keeps a repository's packs on
// its disk, 20 GB at the largest size, beside a merge's output and the indexes. Past that, what needs every
// pack fails: folders, a file's history, comparing, archives, shallow and partial clones, search and
// tidying. What reads by range goes on: whole clones, pushes, files, history and commits. So an import that would
// bring a repository there is refused before a byte is sent, with nothing lost, and a push is taken
// and says so: refused, the work would have nowhere to go.
import { formatBytes } from "@githost/lib/plan-config";

/**
 * The most git data githost promises to open whole (docs/using/repositories.md, "How large a
 * repository can be"; docs/selfhost/deploy.md). Below the largest engine's disk
 * (@githost/engine/contract LARGEST_ENGINE_DISK) by what a merge and the indexes take.
 */
const LARGEST_REPOSITORY = 15e9;

/** A push past this much says how near the limit is, once. */
const NEARLY = 12e9;

/** Why an import of `size` can't come into a repository of `held` bytes; undefined where it can. */
function importRefusal(held: number, size: number): string | undefined {
  if (held + size <= LARGEST_REPOSITORY) return undefined;
  const most = formatBytes(LARGEST_REPOSITORY);
  return (
    (held === 0
      ? `this import is ${formatBytes(size)}, and `
      : `this import is ${formatBytes(size)} and the repository already has ${formatBytes(held)}, and `) +
    `githost opens a repository of at most ${most} of git history. ` +
    "Nothing was uploaded. If large files make up most of it, move them to Git LFS first: they don't count toward this"
  );
}

/** `bytes` for people, rounded up to a tenth of a GB: never "15 GB, more than 15 GB". */
const past = (bytes: number): string =>
  formatBytes(Math.ceil(bytes / 1e8) * 1e8);

/** What a push that took the repository from `before` bytes to `after` is told of its size. */
function sizeLines(before: number, after: number): readonly string[] {
  const most = formatBytes(LARGEST_REPOSITORY);
  if (after > LARGEST_REPOSITORY)
    return [
      `warning: this repository has ${past(after)} of git history, more than the ${most} githost can open.`,
      "Folders, a file's history, comparisons and shallow clones may fail. Pushing, and cloning it whole, still work.",
    ];
  if (before <= NEARLY && after > NEARLY)
    return [
      `This repository has ${formatBytes(after)} of git history. Past ${most}, githost can't open its folders.`,
    ];
  return [];
}

export { importRefusal, LARGEST_REPOSITORY, NEARLY, sizeLines };

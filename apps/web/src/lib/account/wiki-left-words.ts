// What a session's page says of the wiki pages its agent left unpublished (wiki-left.ts reads them, githost#968). Pure.
import type { Compare, DiffFile } from "../api.ts";
import { counted, refName } from "../format.ts";
import type { Kept } from "../sessions.ts";
import { bareName, isPageFile, isWikiRepo, titleOf } from "../wiki.ts";

/** One file the branch changes. */
export interface LeftPage {
  readonly path: string;
  /** Its title; a file that's no page goes by its path. */
  readonly title: string;
  /** What publishing does to it, in a few words: "new", "12 lines added, 3 removed". */
  readonly change: string;
  /** Once published, it's a page to read: neither deleted nor a file that's no page. */
  readonly reads: boolean;
}

export interface WikiLeft {
  /** The wiki's repository, and the repository it's the wiki of, `owner/name`. */
  readonly wiki: string;
  readonly repo: string;
  /** The branch, by its short name, and its tip as read here: what Publish publishes. */
  readonly branch: string;
  readonly tip: string;
  /** The wiki's default branch, by its short name. */
  readonly into: string;
  /** Every page is in the wiki already. */
  readonly published: boolean;
  readonly pages: readonly LeftPage[];
  /** How many files it changes in all, where `pages` is only the first. */
  readonly total: number;
  /** How many of those are no page, such as a picture. */
  readonly others: number;
  /** The agent's commits: publishing makes each of them part of the wiki's history. */
  readonly commits: number;
  /**
   * What a Publish found changed on the wiki since, in the same lines, of the files the branch changes; none where the
   * address names no such file. Null: the address says nothing of one.
   */
  readonly clash: readonly string[] | null;
  readonly mayPublish: boolean;
  readonly mayDiscard: boolean;
}

/** The pages listed; the comparison has the rest. */
const PAGES_SHOWN = 20;
/** The clashing pages an address carries. */
export const CLASHES_SHOWN = 5;

/** A wiki's branch among what a session kept: the first, since a session starts beside one wiki. */
export const wikiKept = (
  kept: readonly Kept[] | null,
): { readonly wiki: string; readonly branch: string } | null => {
  for (const k of kept ?? [])
    if (
      k.result === null &&
      k.ref !== null &&
      k.repository !== null &&
      isWikiRepo(k.repository)
    )
      return { wiki: k.repository, branch: refName(k.ref) };
  return null;
};

/** Whether the wiki's branch is all there was to keep: any other repository had nothing, and no file was left out. */
export const wikiIsAll = (kept: readonly Kept[] | null): boolean => {
  const wiki = wikiKept(kept);
  return (
    wiki !== null &&
    (kept ?? []).every(
      (k) =>
        k.leftOut === 0 &&
        (k.result === "nothing" ||
          (k.repository === wiki.wiki &&
            k.ref !== null &&
            refName(k.ref) === wiki.branch)),
    )
  );
};

const titleOfFile = (path: string): string =>
  isPageFile(path) ? titleOf(bareName(path)) : path;

/** What publishing does to `f`, in a few words. */
export function changeWords(
  f: Pick<DiffFile, "status" | "additions" | "deletions" | "oldPath">,
): string {
  if (f.status === "added" || f.status === "copied") return "new";
  if (f.status === "deleted") return "deleted";
  const added = f.additions ?? 0;
  const removed = f.deletions ?? 0;
  const lines =
    added > 0 && removed > 0
      ? `${counted(added, "line")} added, ${removed.toLocaleString("en-US")} removed`
      : added > 0
        ? `${counted(added, "line")} added`
        : removed > 0
          ? `${counted(removed, "line")} removed`
          : f.status === "renamed"
            ? ""
            : "changed";
  if (f.status !== "renamed") return lines;
  const from = `renamed from ${titleOfFile(f.oldPath ?? "another page")}`;
  return lines === "" ? from : `${from}, ${lines}`;
}

/**
 * What `cmp`, the wiki's default branch against what was left, says there is to publish. `asked` is the files the page's
 * address says clash. Anyone can write an address, and these go into words the viewer sends the agent (askToMerge), so
 * only files the branch really changes are kept. Pure.
 */
export function leftPagesOf(
  cmp: Pick<Compare, "status" | "files" | "totalFiles" | "totalCommits">,
  asked: readonly string[],
): Pick<
  WikiLeft,
  "published" | "pages" | "total" | "others" | "commits" | "clash"
> {
  const files = cmp.files ?? [];
  const changed = new Set(
    files.flatMap((f) => (f.oldPath === null ? [f.path] : [f.path, f.oldPath])),
  );
  return {
    published: cmp.status === "identical" || cmp.status === "behind",
    pages: files.slice(0, PAGES_SHOWN).map((f) => ({
      path: f.path,
      title: titleOfFile(f.path),
      change: changeWords(f),
      reads: f.status !== "deleted" && isPageFile(f.path),
    })),
    total: cmp.totalFiles ?? files.length,
    others: files.filter((f) => !isPageFile(f.path)).length,
    commits: cmp.totalCommits,
    clash:
      asked.length === 0
        ? null
        : [...new Set(asked)]
            .filter((path) => changed.has(path))
            .slice(0, CLASHES_SHOWN),
  };
}

/** How askToMerge begins: what tells it from anything else the viewer wrote the agent. */
const asking = (left: Pick<WikiLeft, "wiki" | "branch">): string =>
  `The wiki pages you left on ${left.branch} in ${left.wiki} can't be published as they are: `;

/** When the viewer last asked the agent to merge what's on this branch (ms), from what they `wrote` it, oldest first; null: not yet. */
export const askedToMergeAt = (
  left: Pick<WikiLeft, "wiki" | "branch">,
  wrote: readonly { readonly text: string; readonly at: number }[],
): number | null =>
  wrote.findLast((m) => m.text.startsWith(asking(left)))?.at ?? null;

/** What's asked of the agent when the wiki has moved on in the same lines: `clash` as leftPagesOf checked it. */
export const askToMerge = (
  left: Pick<WikiLeft, "wiki" | "branch" | "into">,
  clash: readonly string[],
): string =>
  `${asking(left)}${clash.length === 0 ? "some of them" : new Intl.ListFormat("en-US").format(clash)} changed on the wiki since, in the same lines. Please merge ${left.into} into that branch's work, keeping what both changes say, and push the result to ${left.into}, which publishes it.`;

/** The pages named in a sentence; the rest are counted. */
const PAGES_NAMED = 3;

/** What saved work changes in a wiki, in a few words: "1 page: Draft", "5 pages: Home, Setup, Status, and 2 more". */
export function changedWords(
  cmp: Pick<Compare, "files" | "totalFiles">,
): string {
  const files = cmp.files ?? [];
  const total = cmp.totalFiles ?? files.length;
  // More than were read: nobody knows how many of them are pages.
  if (total > files.length) return counted(total, "file");
  const titles = files
    .filter((f) => isPageFile(f.path))
    .map((f) => titleOfFile(f.path));
  const others = total - titles.length;
  const more = titles.length - PAGES_NAMED;
  const named = new Intl.ListFormat("en-US").format(
    more > 1
      ? [...titles.slice(0, PAGES_NAMED), `${String(more)} more`]
      : titles,
  );
  const pages =
    titles.length === 0 ? "" : `${counted(titles.length, "page")}: ${named}`;
  if (others === 0) return pages;
  return pages === ""
    ? counted(others, "file")
    : `${pages}, and ${counted(others, "other file")}`;
}

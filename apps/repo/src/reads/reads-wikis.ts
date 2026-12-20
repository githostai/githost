// A search across wikis, as its answer shows it (githost/githost#385): the public pages found in the
// fact stores and the reader's own from their Tenants, in one order, their marks read into ranges. Pure.
// Who may read a page is settled before it gets here (reads-service.ts searchWikis).
import {
  CUT,
  scoreOf,
  type WikiMatch,
  type WikiStats,
} from "@githost/directory/wiki-pages";
import type * as Directory from "../tenant/directory/directory.ts";
import type * as WikiText from "../tenant/wiki-text/wiki-text.ts";
import { nameOfFile } from "../wiki/wiki-links.ts";
import { linesOf, showing } from "../wiki/wiki-query.ts";
import type * as Reads from "./reads.ts";

/** A page that may be shown, and its place in the order. */
interface Ranked {
  readonly score: number;
  readonly page: Reads.WikiPage;
}

/** The lines of a marked passage that match, each saying where it was cut. */
function passageLines(passage: string): Reads.WikiLine[] {
  const before = passage.startsWith(CUT);
  const after = passage.endsWith(CUT);
  const marked = passage.replaceAll(CUT, "");
  const last = marked.split(/\r?\n/).length;
  return showing(marked).map(({ line, ...l }) => ({
    ...l,
    before: l.before || (before && line === 1),
    after: l.after || (after && line === last),
  }));
}

/** What a page shows but its repository. */
function shown(
  p: Pick<WikiMatch, "path" | "title" | "passage" | "updatedAt" | "updatedBy">,
): Omit<
  Reads.WikiPage,
  "repoId" | "ownerId" | "ownerLogin" | "repoName" | "visibility"
> {
  const [title] = linesOf(p.title);
  return {
    name: nameOfFile(p.path) ?? p.path,
    path: p.path,
    title: title?.text ?? "",
    titleRanges: title?.ranges ?? [],
    lines: passageLines(p.passage),
    updatedAt: p.updatedAt,
    updatedBy: p.updatedBy,
  };
}

/** A public page the store found, in its repository as its Tenant lists it now. */
const publicPage = (m: WikiMatch, repo: Directory.NamedEntry): Ranked => ({
  score: m.score,
  page: {
    repoId: repo.repoId,
    ownerId: repo.ownerId,
    ownerLogin: repo.ownerLogin,
    repoName: repo.name,
    visibility: repo.visibility,
    ...shown(m),
  },
});

/** One of the reader's own, scored as if it were in the store. */
const ownPage = (
  f: WikiText.Found,
  stats: WikiStats,
  terms: readonly string[],
): Ranked => ({
  score: scoreOf(stats, terms, f),
  page: {
    repoId: f.repoId,
    ownerId: f.ownerId,
    ownerLogin: f.ownerLogin,
    repoName: f.repoName,
    visibility: f.visibility,
    ...shown(f),
  },
});

/** The first place where `a` and `b` differ: the better score, then repository and file. */
function order(a: Ranked, b: Ranked): number {
  if (a.score !== b.score) return b.score - a.score;
  if (a.page.repoId !== b.page.repoId) return a.page.repoId - b.page.repoId;
  return a.page.path < b.page.path ? -1 : 1;
}

/** Best first, and the same each time for pages that score the same. */
const inOrder = (found: readonly Ranked[]): Reads.WikiPage[] =>
  found.toSorted(order).map((r) => r.page);

export { inOrder, ownPage, publicPage };

// The wiki pages an agent hadn't pushed when its session ended (githost/githost#968). They're saved on a branch of the
// wiki, `ended/<agent>/<time>`, which the wiki's readers don't see, so the session's page says what each would
// change and offers whoever may write the wiki to publish it, and an administrator to discard it.
//
// Published, the branch is merged into the wiki by the person who pressed, with the agent's own commits under it. Discarded,
// the branch is deleted, and the wiki's Branches page can restore it for 90 days.
//
// Calls: reading 4 (the wiki by name and as the viewer may see it 2, the two branches compared 2). Publishing 2: the
// wiki by name, then the merge. Discarding 2.
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as WikiClient from "@githost/repo/wiki-client";
import type { Compare, DiffFile } from "../api";
import { ApiError } from "../api-error";
import { viewerCan } from "../can";
import { failure } from "../collab-forms";
import { counted, refName } from "../format";
import { deleteBranch } from "../repo/branch-writes";
import { onRepo } from "../repo/collab";
import { readRepo } from "../repo/read";
import type { Services } from "../services/request";
import type { Kept } from "../sessions";
import { bareName, isPageFile, isWikiRepo, titleOf } from "../wiki";

/** One file the branch changes. */
export interface LeftPage {
  readonly path: string;
  /** Its title; a file that's no page goes by its path. */
  readonly title: string;
  /** What publishing does to it, in a few words: "new", "12 lines added, 3 removed". */
  readonly change: string;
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
const CLASHES_SHOWN = 5;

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
): Pick<WikiLeft, "published" | "pages" | "total" | "commits" | "clash"> {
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
    })),
    total: cmp.totalFiles ?? files.length,
    commits: cmp.totalCommits,
    clash:
      asked.length === 0
        ? null
        : [...new Set(asked)]
            .filter((path) => changed.has(path))
            .slice(0, CLASHES_SHOWN),
  };
}

/**
 * What an agent left on its wiki's branch. Null where the viewer can't read it, or it's gone: discarded, or
 * the wiki with it.
 */
export async function readWikiLeft(
  s: Services,
  kept: { readonly wiki: string; readonly branch: string },
  asked: readonly string[],
): Promise<WikiLeft | null> {
  try {
    const found = await readRepo(s, kept.wiki);
    if (found.moved || found.detail.defaultBranch === null) return null;
    const { detail } = found;
    const into = refName(found.detail.defaultBranch);
    const code = await s.code();
    const cmp = await code.compare(kept.wiki, {
      base: into,
      head: kept.branch,
    });
    return {
      wiki: kept.wiki,
      repo: kept.wiki.replace(/\.wiki$/i, ""),
      branch: kept.branch,
      tip: cmp.head,
      into,
      ...leftPagesOf(cmp, asked),
      mayPublish: viewerCan(detail, "contents:write"),
      mayDiscard: viewerCan(detail, "administration:write"),
    };
  } catch (e) {
    if (!(e instanceof HttpError) && !(e instanceof ApiError)) throw e;
    // Worth less than the page it's on, which says where the branch is all the same.
    if (e.status >= 500) console.error("session: wiki left", e);
    return null;
  }
}

/** What came of a press: words for the page's `done` or `failed`, or the files both changed. */
export type WikiPressed =
  | { readonly done: string }
  | { readonly failed: string }
  | { readonly clash: readonly string[] };

/** What publishing `branch` of the wiki `wikiId` at `tip` came to: the session's page and the wiki's compare page. */
export async function publishBranch(
  s: Services,
  wikiId: number,
  ask: { readonly branch: string; readonly tip: string },
): Promise<WikiPressed> {
  try {
    const r = await onRepo(s, "wiki publish", (a) =>
      WikiClient.publish(a, wikiId, {
        branch: ask.branch,
        expected: ask.tip,
      }),
    );
    if (!r.published) return { clash: r.conflicts.slice(0, CLASHES_SHOWN) };
    return {
      done: r.unchanged
        ? "The wiki has these pages already."
        : "Published. The wiki's readers see it now.",
    };
  } catch (e) {
    return { failed: failure(e) };
  }
}

/** Publish or Discard, as the session's page posts it; null for any other form. */
export async function pressWikiLeft(
  s: Services,
  form: FormData,
): Promise<WikiPressed | null> {
  const field = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v : "";
  };
  const action = field("action");
  if (action !== "publish-wiki" && action !== "discard-wiki") return null;
  const wiki = field("wiki");
  const branch = field("branch");
  const [owner, name] = wiki.split("/");
  // Discard deletes only what an agent left; any other branch is deleted from the wiki's Branches page.
  if (
    !isWikiRepo(wiki) ||
    (action === "discard-wiki" && !branch.startsWith("ended/"))
  )
    return { failed: "That isn't a wiki page an agent left." };
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), owner ?? "", name ?? "");
  if (found === undefined) return { failed: "That wiki isn't there." };
  if (action === "publish-wiki")
    return publishBranch(s, found.id, { branch, tip: field("tip") });
  try {
    await deleteBranch(s, found.id, branch);
    return {
      done: "Discarded. For 90 days, the wiki's Branches page can restore it.",
    };
  } catch (e) {
    return { failed: failure(e) };
  }
}

/** What's asked of the agent when the wiki has moved on in the same lines: `clash` as leftPagesOf checked it. */
export const askToMerge = (
  left: Pick<WikiLeft, "wiki" | "branch" | "into">,
  clash: readonly string[],
): string =>
  `The wiki pages you left on ${left.branch} in ${left.wiki} can't be published as they are: ${clash.length === 0 ? "some of them" : new Intl.ListFormat("en-US").format(clash)} changed on the wiki since, in the same lines. Please merge ${left.into} into that branch's work, keeping what both changes say, and push the result to ${left.into}, which publishes it.`;

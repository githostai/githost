// The wiki pages an agent hadn't pushed when its session ended (githost/githost#968). They're saved on a branch of the
// wiki, `ended/<agent>/<time>`, which the wiki's readers don't see, so the session's page says what each would
// change and offers whoever may write the wiki to publish it, and an administrator to discard it.
//
// Published, the branch is merged into the wiki by the person who pressed, with the agent's own commits under it. Discarded,
// the branch is deleted, and the wiki's Branches page can restore it for 90 days.
//
// Calls: reading 4 (the wiki by name and as the viewer may see it 2, the two branches compared 2). Publishing 2: the
// wiki by name, then the merge. Discarding 2.
import { failureLine } from "@githost/lib/failure-line";
import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as WikiClient from "@githost/repo/wiki-client";
import { ApiError } from "../api-error";
import { viewerCan } from "../can";
import { failure } from "../collab-forms";
import { refName } from "../format";
import { deleteBranch } from "../repo/branch-writes";
import { onRepo } from "../repo/collab";
import { readRepo } from "../repo/read";
import type { Services } from "../services/request";
import { isWikiRepo } from "../wiki";
import { CLASHES_SHOWN, leftPagesOf, type WikiLeft } from "./wiki-left-words";

/** The branch isn't on the wiki anymore, as it is once it's discarded. */
export interface LeftGone {
  readonly gone: true;
  /** The repository it was the wiki of. */
  readonly repo: string;
  readonly wiki: string;
}

/**
 * What an agent left on its wiki's branch, or that the branch is gone, for whoever could have read it there. Null where
 * the viewer can't read it.
 */
export async function readWikiLeft(
  s: Services,
  kept: { readonly wiki: string; readonly branch: string },
  asked: readonly string[],
): Promise<WikiLeft | LeftGone | null> {
  const repo = kept.wiki.replace(/\.wiki$/i, "");
  let writes = false;
  try {
    const found = await readRepo(s, kept.wiki);
    if (found.moved || found.detail.defaultBranch === null) return null;
    const { detail } = found;
    writes = viewerCan(detail, "contents:write");
    const into = refName(found.detail.defaultBranch);
    const code = await s.code();
    const cmp = await code.compare(kept.wiki, {
      base: into,
      head: kept.branch,
    });
    return {
      wiki: kept.wiki,
      repo,
      branch: kept.branch,
      tip: cmp.head,
      into,
      ...leftPagesOf(cmp, asked),
      mayPublish: writes,
      mayDiscard: viewerCan(detail, "administration:write"),
    };
  } catch (e) {
    if (!(e instanceof HttpError) && !(e instanceof ApiError)) throw e;
    // Saved work in a public wiki isn't shown to somebody who can't write there: to them it isn't "gone".
    if (e.status === 404 && writes)
      return { gone: true, repo, wiki: kept.wiki };
    // Worth less than the page it's on, which says where the branch is all the same.
    if (e.status >= 500) console.error(failureLine("session: wiki left", e));
    return null;
  }
}

/** Whether `branch`, by its short name, is work githost saved: an agent's, or a person's codespace's. */
export const isLeft = (branch: string): boolean => branch.startsWith("ended/");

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

/** Any other branch is deleted from the wiki's Branches page. */
const NOT_LEFT =
  "githost didn't save this branch. Delete it on the wiki's Branches page.";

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
  if (!isWikiRepo(wiki))
    return { failed: "That isn't a wiki page an agent left." };
  if (action === "discard-wiki" && !isLeft(branch)) return { failed: NOT_LEFT };
  // What the wiki would refuse unread is refused before its name is looked up.
  if (
    action === "publish-wiki" &&
    (branch === "" || !/^[0-9a-f]{40}$/.test(field("tip")))
  )
    return { failed: "That isn't a wiki page an agent left." };
  s.budget.spend("directory repo by name");
  const found = await repoByName(await s.directory(), owner ?? "", name ?? "");
  // In the words of one that refuses them (publishBranch, discardLeft), so a private one's name says nothing.
  if (found === undefined)
    return {
      failed: failure(
        new HttpError({
          status: 404,
          type: "not-found",
          message: "Not Found",
        }),
      ),
    };
  if (action === "publish-wiki")
    return publishBranch(s, found.id, { branch, tip: field("tip") });
  return discardLeft(s, found.id, branch);
}

/** Discards the work saved on `branch` of the wiki `wikiId`: the session's page and the wiki's compare page. */
export async function discardLeft(
  s: Services,
  wikiId: number,
  branch: string,
): Promise<{ readonly done: string } | { readonly failed: string }> {
  if (!isLeft(branch)) return { failed: NOT_LEFT };
  try {
    await deleteBranch(s, wikiId, branch);
    return {
      done: "Discarded. For 90 days, the wiki's Branches page can restore it.",
    };
  } catch (e) {
    return { failed: failure(e) };
  }
}

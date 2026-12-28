// GitHub's addresses that carry a ref and a path: `/<owner>/<repo>/blob/<ref>/<path>` and the same
// with `tree`, `blame` and `commits`. They're the html_url the API answers, and what people paste. Our
// pages read both from the query (blob.astro and its siblings), so the address is sent there. A ref's name can
// hold slashes, so nothing in the address says where it ends: the Repo does, in one call.
import { HttpError } from "@githost/lib/http-error";
import * as RefsClient from "@githost/repo/refs-client";
import type { APIContext } from "astro";
import {
  blamePath,
  blobPath,
  commitsPath,
  linkRef,
  repoParam,
  repoPath,
  treePath,
} from "./format";
import { onRepo } from "./repo/collab";
import { readRepo } from "./repo/read";
import { plainSplit, splitAt } from "./ref-split";

type Kind = "blob" | "tree" | "blame" | "commits";

/** Our page for it. A file's page, or its blame, of no file at all is the folder's. */
function pageOf(kind: Kind, name: string, ref: string, path: string): string {
  if (kind === "commits") return commitsPath(name, { ref, path });
  if (path === "" || kind === "tree") return treePath(name, ref, path);
  return kind === "blob"
    ? blobPath(name, ref, path)
    : blamePath(name, ref, path);
}

/**
 * Answer GitHub's address with ours, keeping the query (`?plain=1`); a browser keeps `#L10-L20`
 * itself. 302, as what a ref's name covers can change. The repository (2) and its refs (1), and none
 * of them for a commit, HEAD or a pull request's head: the page it leads to reads the repository, and refuses as it does.
 */
export async function fromGitHubPath(
  kind: Kind,
  { params, url, locals, rewrite, redirect }: APIContext,
): Promise<Response> {
  const name = repoParam(params);
  const at = url.pathname.split("/").slice(4);
  let rest: string;
  try {
    rest = at
      .map(decodeURIComponent)
      .filter((x) => x !== "")
      .join("/");
  } catch {
    return rewrite("/404");
  }
  if (rest === "") return redirect(pageOf(kind, name, "", ""), 302);
  let split = plainSplit(rest);
  if (split === null) {
    const s = locals.services;
    try {
      const found = await readRepo(s, name);
      // A name it no longer goes by: the same address under the new one.
      if (found.moved)
        return redirect(
          `${repoPath(found.fullName)}/${kind}/${at.join("/")}${url.search}`,
          301,
        );
      const refs = await onRepo(s, "repo refs leading", (a) =>
        RefsClient.leading(a, found.repoId, rest),
      );
      const named = splitAt(
        rest,
        refs.map((r) => r.name),
      );
      split = {
        ref: linkRef(named.ref, found.detail.defaultBranch),
        path: named.path,
      };
    } catch (e) {
      // Not there, or not for this viewer: the two read alike.
      if (e instanceof HttpError && e.status < 500 && e.status !== 429)
        return rewrite("/404");
      throw e;
    }
  }
  const to = new URL(pageOf(kind, name, split.ref, split.path), url.origin);
  for (const [k, v] of url.searchParams)
    if (k !== "ref" && k !== "path") to.searchParams.append(k, v);
  return redirect(to.pathname + to.search, 302);
}

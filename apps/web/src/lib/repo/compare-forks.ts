// A comparison's head in another repository of the fork network, for the compare page: which
// repository and branch the address names, its branches, and the repositories to choose from.
//
// Bounds, in subrequests: headRepo 1 (the directory); headBranches 1; choices 6 (a fork's parent 2,
// the forks the viewer may see 4).

import { repoByName } from "@githost/directory/read";
import { HttpError } from "@githost/lib/http-error";
import * as RefsClient from "@githost/repo/refs-client";
import { headIn } from "@githost/rest/commits";
import type { Services } from "../services/request";
import { ACCEPTANCE, refName } from "../format";
import { onRepo } from "./collab";
import { forkOf, forksOf, opens } from "./forks";
import type { FoundRepo } from "./page";
import { REFS_LISTED } from "./read";

/** `owner/name` as its halves; a bare name is acceptance's (format.ts repoParam). */
function halves(handle: string): {
  readonly owner: string;
  readonly name: string;
} {
  const [owner = "", name = ""] = (
    handle.includes("/") ? handle : `${ACCEPTANCE}/${handle}`
  ).split("/");
  return { owner, name };
}

/** A head as a page's address names it: a ref of `repo`, or of another repository (`elsewhere`). */
export interface Head {
  readonly ref: string;
  /** The other repository's `owner/name`; null: the page's own. */
  readonly elsewhere: string | null;
}

/**
 * The head `spec` names on `repo`'s compare page: `topic`, or GitHub's `owner:topic` and
 * `owner:repo:topic`. `picked` is the form's repository, for a spec that names none.
 */
export function headOf(
  spec: string,
  repo: string,
  picked: string | null,
): Head {
  const at = halves(repo);
  const { ref, repo: other } = headIn(spec, at);
  if (other !== null) return { ref, elsewhere: `${other.owner}/${other.name}` };
  if (picked === null || picked === "" || spec.includes(":"))
    return { ref, elsewhere: null };
  const p = halves(picked);
  const here =
    p.owner.toLowerCase() === at.owner.toLowerCase() &&
    p.name.toLowerCase() === at.name.toLowerCase();
  return { ref, elsewhere: here ? null : `${p.owner}/${p.name}` };
}

/** `head` as `repo`'s compare address writes it: the owner alone where the names agree. */
export function headSpec(head: Head, repo: string): string {
  if (head.elsewhere === null) return head.ref;
  const { owner, name } = halves(head.elsewhere);
  const branch = refName(head.ref);
  return name.toLowerCase() === halves(repo).name.toLowerCase()
    ? `${owner}:${branch}`
    : `${owner}:${name}:${branch}`;
}

/** The id of the repository called `handle`, whoever may read it: for calls that check the viewer. */
export async function headRepo(
  s: Services,
  handle: string,
): Promise<number | null> {
  const { owner, name } = halves(handle);
  s.budget.spend("directory compare head");
  return (await repoByName(await s.directory(), owner, name))?.id ?? null;
}

/**
 * Its branches, the latest pushed leading (short names), or null where the viewer can't read it: the
 * page says so in the comparison's words, the same as for one that doesn't exist.
 */
export async function headBranches(
  s: Services,
  repoId: number,
): Promise<{
  readonly names: readonly string[];
  /** It has more than these, the latest pushed. */
  readonly capped: boolean;
} | null> {
  try {
    const page = await onRepo(s, "repo compare head branches", (a) =>
      RefsClient.recent(a, repoId, {
        prefix: "refs/heads/",
        limit: REFS_LISTED,
      }),
    );
    return {
      names: page.items.map((r) => refName(r.name)),
      capped: page.next !== null,
    };
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return null;
    throw e;
  }
}

/** The repositories a head can be in, besides the page's own, as its picker lists them. */
export interface Choices {
  /** The parent, where the viewer reads it. */
  readonly parent: string | null;
  /** The newest forks the viewer sees. */
  readonly forks: readonly string[];
  /** There are older forks than these: the page takes one by name (forkNamed). */
  readonly capped: boolean;
}

export const NO_CHOICES: Choices = { parent: null, forks: [], capped: false };

/**
 * The fork someone typed, as `owner/name`: an owner alone is their fork of `repo`, under its name.
 * Undefined for nothing typed, or what can't be a repository's name.
 */
export function forkNamed(typed: string, repo: string): string | undefined {
  const [owner = "", name = halves(repo).name, ...rest] = typed
    .trim()
    .replace(/^@/, "")
    .split("/");
  return rest.length === 0 &&
    /^[\w-]{1,100}$/.test(owner) &&
    /^[\w.-]{1,100}$/.test(name)
    ? `${owner}/${name}`
    : undefined;
}

/** What `found`'s picker lists: its parent, then the forks the viewer sees. */
export async function choices(
  s: Services,
  found: FoundRepo,
  handle: string,
): Promise<Choices> {
  const [parent, forks] = await Promise.all([
    forkOf(s, found, null),
    forksOf(s, handle, null),
  ]);
  return {
    parent: parent?.parent ?? null,
    // One the viewer is only told of has nothing they could compare.
    forks: forks.items.filter(opens).map((f) => f.full_name),
    capped: forks.next !== null,
  };
}

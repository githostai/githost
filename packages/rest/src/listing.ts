// A Tenant's listing of an owner's repositories, shaped: shared by users' and orgs' lists.

import type { DirectoryAccount } from "@githost/directory/read";
import { repoListShape } from "@githost/github-shapes/repos";
import { listRepos, type Directory } from "@githost/repo/tenant";
import type { Deps } from "./deps.ts";
import { cloneUrl, shapeAccount } from "./names.ts";
import { cursorOf, type Page } from "./page.ts";

/**
 * The order GitHub's `sort` and `direction` ask of an owner's repositories: `full_name` is the
 * Tenant's `name`, as one owner's full names differ only by name. Null direction: the sort's own
 * default (name ascending, the times descending), as GitHub's.
 */
export interface RepoOrder {
  readonly sort: Directory.RepoSort;
  readonly direction: Directory.Direction | null;
}

/** Which of one owner's repositories: GitHub's `type`. */
export interface RepoKinds {
  readonly privacy?: "public" | "private" | undefined;
  readonly fork?: boolean | undefined;
}

/** GitHub's default order: by full name, ascending. */
export const BY_NAME: RepoOrder = { sort: "name", direction: null };

/**
 * A Tenant directory page of `owner`'s repositories in `order`, shaped. The Tenant pages each order
 * by a keyset over its own index. `after` is the Tenant's own cursor, bound to the order it was
 * given for, wrapped as a name cursor. 1 call.
 */
export async function tenantRepoPage(
  deps: Deps,
  owner: DirectoryAccount,
  after: string | undefined,
  order: RepoOrder,
  { limit, skip }: { readonly limit: number; readonly skip: number },
  kinds: RepoKinds = {},
): Promise<Page<ReturnType<typeof repoListShape>>> {
  const answer = await listRepos(
    deps.tenant,
    { tenantId: owner.id },
    {
      // A Tenant holds only its own account's repositories (an agent owns none), so this names
      // the account the list was asked of.
      ownerId: owner.id,
      sort: order.sort,
      direction: order.direction,
      cursor: after ?? null,
      limit,
      skip,
      ...kinds,
    },
  );
  const account = shapeAccount(owner);
  return {
    items: answer.repos.map((r) =>
      repoListShape(r, {
        origin: deps.origin,
        owner: account,
        cloneUrl: cloneUrl(deps.origin, owner.login, r.name),
      }),
    ),
    next: answer.next === null ? null : cursorOf("name", answer.next),
  };
}

// The repositories somebody else owns that the viewer holds a role on (Settings › Repositories): the newest
// page of theirs (lib/account/repos.ts), less their own and their organizations', whose roles come with
// being a member.
//
// Bounds, in subrequests: 4 (the merged reads and who pushed last, the viewer's organizations and their names).

import type * as Tenant from "@githost/repo/tenant";
import type { Services } from "../services/request";
import { myOrgs } from "./orgs";
import { myRepos } from "./repos";

export interface Shared {
  readonly repos: readonly {
    readonly name: string;
    readonly role: Tenant.Reach.Role;
  }[];
  /** There are repositories past the page this looked at. */
  readonly more: boolean;
}

/** Those shared with `login`, by name, without `left`, which they've just left and a listing may still hold. */
export async function sharedWith(
  s: Services,
  login: string,
  left: string | null,
): Promise<Shared> {
  const [page, orgs] = await Promise.all([myRepos(s, null), myOrgs(s)]);
  const theirs = new Set([login, ...orgs.map((o) => o.org)]);
  return {
    repos: page.items
      .flatMap((r) =>
        r.role === null ||
        r.name === left ||
        theirs.has(r.name.slice(0, r.name.indexOf("/")))
          ? []
          : [{ name: r.name, role: r.role }],
      )
      .sort((a, b) => a.name.localeCompare(b.name)),
    more: page.next !== null,
  };
}

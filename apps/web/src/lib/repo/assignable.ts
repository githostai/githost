// Who an issue or pull request in a repository may be assigned to, on repo's merged reads
// (GET /reads/assignable): anyone its Tenant ranks write or above, and the owning org's members who
// read it, named by the directory, by login. People as their login; an owned agent as a Bot named
// `owner/name`, acting for its owner. A stranger assigns no one, so asks nothing. A pull request asks in
// the same call who can be asked to review it: they, and whoever else has a role, who only reads included.
//
// Bounds, in subrequests: 1 (the merged reads' root; the directory and the Tenant are its own), or
// 0 for a stranger.

import { HttpError } from "@githost/lib/http-error";
import * as ReadsClient from "@githost/repo/reads";
import type { Assignable } from "@githost/directory/read";
import type { AskedTeam, User } from "../collab";
import type { Services } from "../services/request";

/** The most a picker lists: repo's own limit. */
export const ASSIGNABLE_LISTED = 100;

/** Who may be assigned, and whether the Tenant stopped at its bound with some left out. */
export interface AssignablePeople {
  readonly items: User[];
  /** Who can be asked to review, where that was asked (`reviewersQ`). */
  readonly reviewers: User[];
  /** The organization's teams that can be, for somebody inside it. */
  readonly teams: AskedTeam[];
  readonly more: boolean;
}

/** An assignable account as the pages' User. */
export function assigneeOf(a: Assignable): User {
  if (a.type !== "Bot") return { login: a.login, type: a.type };
  const owner = a.login.split("/")[0] ?? a.login;
  return {
    login: a.login,
    type: "Bot",
    agent_owner: { login: owner, type: null },
  };
}

/**
 * Who may be assigned in `fullName` (`owner/name`) whose login starts with `q`; none for a stranger.
 * A refusal (403, 404: the reads didn't find the repository for this viewer) is no one to offer,
 * never the page's own not-found: the page has already read the repository.
 */
export async function assignable(
  s: Services,
  signedIn: boolean,
  fullName: string,
  q: string,
  /** List who can be asked to review too, whose login starts with this. */
  reviewersQ?: string,
): Promise<AssignablePeople> {
  const [owner, name] = fullName.split("/");
  if (!signedIn || owner === undefined || name === undefined)
    return { items: [], reviewers: [], teams: [], more: false };
  const answer = await s
    .withSeal(async (on) => {
      const { reads } = await s.rest(on);
      s.budget.spend("repo reads assignable");
      return ReadsClient.assignable(reads, {
        owner,
        name,
        q,
        reviewersQ,
        limit: ASSIGNABLE_LISTED,
      });
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return { assignees: [], reviewers: [], teams: [], more: false };
      throw e;
    });
  return {
    items: answer.assignees.map(assigneeOf),
    reviewers: (answer.reviewers ?? []).map(assigneeOf),
    teams: (answer.teams ?? []).map((t) => ({
      id: t.teamId,
      named: { org: owner, slug: t.slug, name: t.name },
    })),
    more: answer.more,
  };
}

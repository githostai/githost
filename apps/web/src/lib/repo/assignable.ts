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
import { namedAgent, typedLogin } from "../people-box/login-text";
import type { Assignable } from "@githost/directory/read";
import type { AskedTeam, User } from "../collab";
import type { Services } from "../services/request";

/** The most a picker lists: repo's own limit. */
export const ASSIGNABLE_LISTED = 100;

/** Who may be assigned, and whether some may be left out: the Tenant stopped at its bound, or a hundred were listed. */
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
 * Who may be assigned in `fullName` (`owner/name`) whose login starts with `q`, as the reads answer; none for a
 * stranger. A refusal (403, 404: the reads didn't find the repository for this viewer) is no one to offer,
 * never the page's own not-found: the page has already read the repository.
 */
async function read(
  s: Services,
  signedIn: boolean,
  fullName: string,
  q: string,
  reviewersQ: string | undefined,
  first?: readonly number[],
): Promise<Awaited<ReturnType<typeof ReadsClient.assignable>>> {
  const nobody = { assignees: [], reviewers: [], teams: [], more: false };
  const [owner, name] = fullName.split("/");
  if (!signedIn || owner === undefined || name === undefined) return nobody;
  return s
    .withSeal(async (on) => {
      const { reads } = await s.rest(on);
      s.budget.spend("repo reads assignable");
      return ReadsClient.assignable(reads, {
        owner,
        name,
        q,
        reviewersQ,
        first,
        limit: ASSIGNABLE_LISTED,
      });
    })
    .catch((e: unknown) => {
      if (e instanceof HttpError && (e.status === 403 || e.status === 404))
        return nobody;
      throw e;
    });
}

/** Who may be assigned in `fullName`, whose login starts with `q`: `read`, as the pages' people. */
export async function assignable(
  s: Services,
  signedIn: boolean,
  fullName: string,
  q: string,
  /** List who can be asked to review too, whose login starts with this. */
  reviewersQ?: string,
): Promise<AssignablePeople> {
  const owner = fullName.split("/")[0] ?? "";
  const answer = await read(s, signedIn, fullName, q, reviewersQ);
  return {
    items: answer.assignees.map(assigneeOf),
    reviewers: (answer.reviewers ?? []).map(assigneeOf),
    teams: (answer.teams ?? []).map((t) => ({
      id: t.teamId,
      named: { org: owner, slug: t.slug, name: t.name },
    })),
    // A list as long as it can be may have left some out, and doesn't say.
    more: answer.more || answer.assignees.length >= ASSIGNABLE_LISTED,
  };
}

/**
 * Whoever has a role in `fullName`, people and agents, whose login starts with `q` or, an agent's, whose own name has
 * it: whom a comment there can be for.
 */
export async function withRole(
  s: Services,
  fullName: string,
  q: string,
  first?: readonly number[],
): Promise<readonly Assignable[]> {
  const { assignees, reviewers } = await read(s, true, fullName, q, q, first);
  return reviewers ?? assignees;
}

/**
 * The agents who can work in `fullName` whose login starts with `q` or whose own name has it, by login; with
 * `readers`, those who only read there too.
 */
export async function assignableAgents(
  s: Services,
  fullName: string,
  q: string,
  readers = false,
  /** Those that come before the rest, by id, in their order. */
  first?: readonly number[],
): Promise<{
  readonly agents: readonly Assignable[];
  /** The list stopped at its limit, so one that isn't in it may still be able to. */
  readonly more: boolean;
}> {
  const { assignees, reviewers, more } = await read(
    s,
    true,
    fullName,
    q,
    readers ? q : undefined,
    first,
  );
  const listed = readers ? (reviewers ?? assignees) : assignees;
  return {
    agents: listed.filter((a) => a.type === "Bot"),
    more: more || listed.length >= ASSIGNABLE_LISTED,
  };
}

/**
 * Who a list of assignees, or with `readers` of reviewers, in `fullName` may hold: people and agents, whose login starts
 * with `q` or, an agent's, whose own name has it, those `first` before the rest.
 */
export async function listable(
  s: Services,
  fullName: string,
  q: string,
  readers: boolean,
  first?: readonly number[],
): Promise<readonly Assignable[]> {
  const { assignees, reviewers } = await read(
    s,
    true,
    fullName,
    q,
    readers ? q : undefined,
    first,
  );
  return readers ? (reviewers ?? assignees) : assignees;
}

/** The agent `typed` names among those who can work in `fullName`: its login, or its own name alone. */
export const agentWhoCan = async (
  s: Services,
  fullName: string,
  typed: string,
): Promise<string | undefined> => {
  const q = typedLogin(typed);
  return q === undefined
    ? undefined
    : namedAgent((await assignableAgents(s, fullName, q)).agents, q)?.login;
};

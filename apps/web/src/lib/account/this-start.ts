// What a program's start gives its lead, and whether something that holds a name is what an earlier press of the same
// start made (lib/account/start-program.ts). Pure: whoever loosens one of these hands a start somebody else's repository or
// agent, so test/start-program.test.ts holds each part.
import type * as Agents from "@githost/auth/agents";

/** What a lead may do: read and write that one repository's code, issues and pull requests, and nothing else. */
export const leadGrant = (repoId: number): Agents.Grant => ({
  scopes: { contents: "write", issues: "write", pull_requests: "write" },
  repos: [repoId],
  refs: null,
  paths: null,
  expiresAt: null,
  makesRepos: false,
});

/** Whether an agent's grant is the one this start gives. */
export function isLeadGrant(g: Agents.Grant | null, repoId: number): boolean {
  if (g === null || g.repos === "all") return false;
  const want = leadGrant(repoId);
  const scopes = Object.entries(g.scopes);
  return (
    g.repos.length === 1 &&
    g.repos[0] === repoId &&
    scopes.length === Object.keys(want.scopes).length &&
    scopes.every(([k, v]) => want.scopes[k] === v) &&
    g.refs === null &&
    g.paths === null &&
    g.expiresAt === null &&
    !g.makesRepos
  );
}

/**
 * Whether the repository holding the name can only be the one an earlier press of this start made: made since that
 * press, nothing in it, and open to whom the page said.
 */
export const repositoryIsThisStart = (
  held: {
    readonly empty: boolean;
    readonly repo: { readonly createdAt: number; readonly visibility: string };
  },
  visibility: string,
  since: number,
): boolean =>
  held.empty &&
  held.repo.createdAt >= since &&
  held.repo.visibility === visibility;

/**
 * Whether the agent holding the name can only be the lead an earlier press made: made since that press, by the same
 * person, with exactly this access and budget, and never started.
 */
export const leadIsThisStart = (
  held: {
    readonly createdAt: number;
    readonly creatorId: number | null;
    readonly grant: Agents.Grant | null;
    readonly budget: number | null;
    readonly sessions: number;
  },
  start: {
    readonly since: number;
    readonly makerId: number;
    readonly repoId: number;
    readonly budget: number;
  },
): boolean =>
  held.createdAt >= start.since &&
  held.creatorId === start.makerId &&
  isLeadGrant(held.grant, start.repoId) &&
  held.budget === start.budget &&
  held.sessions === 0;

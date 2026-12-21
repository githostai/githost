// What a program's start gives its lead, and whether something that holds a name is what an earlier press of the same
// start made (lib/account/start-program.ts). Pure: whoever loosens one of these hands a start somebody else's repository or
// agent, so test/start-program.test.ts holds each part.
import type { Given } from "@githost/lib/agent-roles";

/** What a lead is given: write on that one repository, and nothing else. */
export const leadGiven = (repoId: number): Given => ({
  role: "write",
  repos: [repoId],
});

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
 * person, with exactly this budget, starting agents on any model, and never started.
 */
export const leadIsThisStart = (
  held: {
    readonly createdAt: number;
    readonly creatorId: number | null;
    readonly limited: boolean;
    readonly budget: number | null;
    readonly sessions: number;
  },
  start: {
    readonly since: number;
    readonly makerId: number;
    readonly budget: number;
  },
): boolean =>
  held.createdAt >= start.since &&
  held.creatorId === start.makerId &&
  !held.limited &&
  held.budget === start.budget &&
  held.sessions === 0;

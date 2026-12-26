// A team's Projects, for its page (pages/orgs/[org]/teams/[slug].astro): those of its organization
// that give the team a role, with the role, from the directory's copy each Project keeps as it
// changes its teams (projects-ops.ts updateTeamCollaborators). The Project itself decides access;
// this only lists, and only those a list may show the viewer. Two subrequests: the viewer's standing in the
// organization, then the directory, a page of at most TEAM_PROJECTS.

import {
  teamProjects,
  type TeamProject,
} from "@githost/directory/project-reads";
import type { Services } from "../services/request";
import { seenBy } from "./seen";

/** How many of a team's Projects its page lists. */
export const TEAM_PROJECTS = 50;

/** The first page of the team's Projects, and whether there are more. */
export async function teamProjectPage(
  s: Services,
  orgId: number,
  teamId: number,
): Promise<{ readonly items: readonly TeamProject[]; readonly more: boolean }> {
  const seen = await seenBy(s, orgId);
  s.budget.spend("directory team projects");
  const { rows, more } = await teamProjects(
    await s.directory(),
    orgId,
    teamId,
    seen,
    {
      after: 0,
      limit: TEAM_PROJECTS,
    },
  );
  return { items: rows, more };
}

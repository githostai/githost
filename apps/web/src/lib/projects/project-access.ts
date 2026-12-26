// Who can reach a Project (GitHub's Manage access), read and written for
// /orgs|/users/:x/projects/:n/settings/access: the base role every member of its organization has,
// the people and agents given a role on the Project itself, and its organization's teams given one.
// An admin's, as the Project decides (projects-ops.ts); anyone else who sees the Project is told so.
//
// Bounds, in subrequests, beside the shell's: the directory's number (1), the Project's access (1),
// and for an organization's Project, from the organization, its teams' names (1, ≤ 100 ids), which of
// the people listed are its members (1, ≤ 100 ids), and the teams there are to add (1, its first 100).
// A write: the Project (2, `opened`), the account by login or the team by slug (1), one PUT (1),
// then a redirect.

import { HttpError } from "@githost/lib/http-error";
import { accountByLogin, agentsByLogins } from "@githost/directory/read";
import * as ProjectsClient from "@githost/repo/projects-client";
import * as Tenant from "@githost/repo/tenant";
import type {
  FramedAccess,
  ProjectPerson,
  ProjectRole,
} from "@githost/repo/projects";
import type { Services } from "../services/request";
import { onProject } from "./on-project";
import { located, opened, type ProjectRoute } from "./project-page";
import { projectBase } from "./project-settings";
import { moreByBase, type Inside } from "./role-held";

/** One of the organization's teams with a role here, as the page names it. */
export interface AccessTeam {
  readonly teamId: number;
  readonly slug: string;
  readonly name: string;
  readonly role: ProjectRole;
}

/** The organization's teams with no role here, for the page to offer. */
export interface TeamsToAdd {
  readonly teams: readonly { readonly slug: string; readonly name: string }[];
  /** It has more than were read: another is added by its name in URLs. */
  readonly more: boolean;
}

/** The most of an organization's teams the page reads to offer: the Tenant's own limit. */
export const TEAMS_OFFERED = 100;

export interface AccessPage {
  /** Null for a viewer who isn't one of its admins. */
  readonly read: FramedAccess | null;
  /**
   * Its teams that still exist, named; undefined when the organization wouldn't name them (an admin
   * from outside it). A deleted team's grant gives nothing and isn't listed.
   */
  readonly teams: readonly AccessTeam[] | undefined;
  /** Which of the people listed are in its organization; undefined when it wouldn't say, or it's a person's Project. */
  readonly inside: Inside | undefined;
  /** Undefined where the organization won't list them, or it's a person's Project. */
  readonly toAdd: TeamsToAdd | undefined;
  readonly base: string;
  readonly here: string;
}

/** GitHub's Project roles, as the page says them. */
export const ROLES: readonly {
  readonly key: ProjectRole;
  readonly label: string;
  readonly hint: string;
}[] = [
  { key: "read", label: "Read", hint: "Can see the Project." },
  {
    key: "write",
    label: "Write",
    hint: "Can also change its items, fields and views.",
  },
  {
    key: "admin",
    label: "Admin",
    hint: "Can also change its settings, and who can use it.",
  },
];

const roleOf = (v: string): ProjectRole | undefined =>
  ROLES.find((r) => r.key === v)?.key;

const labelOf = (role: ProjectRole): string =>
  ROLES.find((r) => r.key === role)?.label ?? role;

export async function accessPage(
  s: Services,
  route: ProjectRoute,
): Promise<AccessPage | undefined> {
  const found = await located(s, route);
  if (found === undefined) return undefined;
  const base = projectBase(route, found.number);
  const here = `${base}/settings/access`;
  try {
    const read = await onProject(s, "project access", (a) =>
      ProjectsClient.access(a, found.id),
    );
    const org = read.project.ownerType === "Organization";
    const people = read.collaborators
      .filter((c) => c.person.type === "User")
      .map((c) => c.person.id);
    const [inside, teams, toAdd] = await Promise.all([
      org && people.length > 0
        ? membersAmong(s, read.project.ownerId, people)
        : undefined,
      org && read.teams.length > 0 ? teamsHere(s, read) : [],
      org ? teamsToAdd(s, read) : undefined,
    ]);
    return { read, teams, inside, toAdd, base, here };
  } catch (e) {
    if (!(e instanceof HttpError)) throw e;
    if (e.status === 404) return undefined;
    if (e.status === 403)
      return {
        read: null,
        teams: [],
        inside: undefined,
        toAdd: undefined,
        base,
        here,
      };
    throw e;
  }
}

/** The teams with a role here that still exist, named; undefined where the organization won't name them. */
async function teamsHere(
  s: Services,
  read: FramedAccess,
): Promise<readonly AccessTeam[] | undefined> {
  try {
    const named = await teamsNamed(s, read.project.ownerId, {
      ids: read.teams.map((t) => t.teamId),
    });
    return named.flatMap((n) => {
      const role = read.teams.find((t) => t.teamId === n.teamId)?.role;
      return role === undefined ? [] : [{ ...n, role }];
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500) return undefined;
    throw e;
  }
}

/** The organization's teams with no role here; undefined where it won't list them. One subrequest. */
async function teamsToAdd(
  s: Services,
  read: FramedAccess,
): Promise<TeamsToAdd | undefined> {
  const e = await s.env();
  const given = new Set(read.teams.map((t) => t.teamId));
  try {
    const all = await s.withSeal((on) => {
      s.budget.spend("tenant teams");
      return Tenant.teams(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: read.project.ownerId },
        { after: 0, limit: TEAMS_OFFERED },
      );
    });
    return {
      teams: all.teams
        .filter((t) => !given.has(t.teamId))
        .map((t) => ({ slug: t.slug, name: t.name })),
      more: all.next !== null,
    };
  } catch (x) {
    if (x instanceof HttpError && x.status < 500) return undefined;
    throw x;
  }
}

/** Which of `ids` (≤ 100) are the organization's members and owners; undefined where it won't say. One subrequest. */
async function membersAmong(
  s: Services,
  orgId: number,
  ids: readonly number[],
): Promise<Inside | undefined> {
  const e = await s.env();
  try {
    return await s.withSeal((on) => {
      s.budget.spend("tenant members which");
      return Tenant.membersWhich(
        { TenantDomain: e.TenantDomain, token: on ?? undefined },
        { tenantId: orgId },
        { ids },
      );
    });
  } catch (x) {
    if (x instanceof HttpError && x.status < 500) return undefined;
    throw x;
  }
}

/** The organization's teams by id or slug (≤ 100), those that exist, by name. One subrequest. */
async function teamsNamed(
  s: Services,
  orgId: number,
  asked:
    | { readonly ids: readonly number[] }
    | { readonly slugs: readonly string[] },
): Promise<
  { readonly teamId: number; readonly slug: string; readonly name: string }[]
> {
  const e = await s.env();
  const answer = await s.withSeal((on) => {
    s.budget.spend("tenant teams which");
    return Tenant.teamsWhich(
      { TenantDomain: e.TenantDomain, token: on ?? undefined },
      { tenantId: orgId },
      asked,
    );
  });
  return [...answer.teams].sort((a, b) =>
    a.name.toLowerCase() < b.name.toLowerCase()
      ? -1
      : a.name.toLowerCase() > b.name.toLowerCase()
        ? 1
        : 0,
  );
}

/** The person or agent a login names; an agent's is `owner/name`. */
async function named(
  s: Services,
  login: string,
): Promise<ProjectPerson | undefined> {
  s.budget.spend("directory account by login");
  const directory = await s.directory();
  if (login.includes("/")) {
    const agent = (await agentsByLogins(directory, [login])).get(
      login.toLowerCase(),
    );
    return agent === undefined
      ? undefined
      : { id: agent.id, login: agent.login, type: "Bot" };
  }
  const a = await accountByLogin(directory, login);
  return a === undefined || a.type === "Organization"
    ? undefined
    : { id: a.id, login: a.login, type: "User" };
}

/** One access form done; then the page again with what happened. */
export async function accessWrite(
  s: Services,
  route: ProjectRoute,
  request: Request,
): Promise<string | undefined> {
  const found = await opened(s, route);
  if (found === undefined) return undefined;
  const here = `${projectBase(route, found.number)}/settings/access`;
  const form = await request.formData();
  const str = (k: string): string => {
    const v = form.get(k);
    return typeof v === "string" ? v.trim() : "";
  };
  const back = (kind: "done" | "failed", text: string): string =>
    `${here}?${new URLSearchParams({ [kind]: text }).toString()}`;
  const action = str("action");
  const role = roleOf(str("role"));
  try {
    if (action === "base") {
      if (role === undefined && str("role") !== "none")
        return back("failed", "Nothing was changed.");
      const now = await onProject(s, "project base role", (a) =>
        ProjectsClient.setBaseRole(a, found.id, role ?? "none"),
      );
      const org = now.project.ownerLogin;
      return back(
        "done",
        role === undefined
          ? `Being a member of ${org} no longer gives anyone a role here.${now.listed ? "" : " Its name and description may still show in members' lists for a few minutes. githost keeps trying until they're gone, so there's nothing you need to do."}`
          : `Every member of ${org} ${role === "read" ? "can read it" : role === "write" ? "can write to it" : "is an admin of it"}.`,
      );
    }
    if (action === "team-add" || action === "team-remove") {
      const slug = str("team")
        .replace(/^@/, "")
        .replace(/^[^/]*\//, "")
        .toLowerCase();
      if (slug === "") return back("failed", "Name the team.");
      if (action === "team-add" && role === undefined)
        return back("failed", "Nothing was changed.");
      const team = (await teamsNamed(s, found.ownerId, { slugs: [slug] }))[0];
      if (team === undefined)
        return back("failed", `There's no team ${slug}. Nothing was changed.`);
      const { project } = await onProject(s, "project teams", (a) =>
        ProjectsClient.updateTeamCollaborators(a, found.id, [
          {
            teamId: team.teamId,
            role:
              action === "team-remove" || role === undefined ? "none" : role,
          },
        ]),
      );
      const more =
        role === undefined
          ? undefined
          : moreByBase(role, project.baseRole, project.ownerLogin);
      return back(
        "done",
        action === "team-remove" || role === undefined
          ? `The ${team.name} team no longer has a role here.`
          : `Members of the ${team.name} team have the ${labelOf(role)} role here.${more === undefined ? "" : ` It holds nobody back: ${more}.`}`,
      );
    }
    const login = str("login").replace(/^@/, "");
    if (login === "") return back("failed", "Name the user or agent.");
    if (action !== "remove" && (action !== "add" || role === undefined))
      return back("failed", "Nothing was changed.");
    const person = await named(s, login);
    if (person === undefined)
      return back(
        "failed",
        `There's no user or agent ${login}. Nothing was changed.`,
      );
    await onProject(s, "project collaborators", (a) =>
      ProjectsClient.updateCollaborators(a, found.id, [
        {
          person,
          role: action === "remove" || role === undefined ? "none" : role,
        },
      ]),
    );
    return back(
      "done",
      action === "remove" || role === undefined
        ? `${person.login} has no role of their own here anymore.`
        : `${person.login} has the ${labelOf(role)} role here.`,
    );
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    if (e.status === 404) return undefined;
    return back(
      "failed",
      e.status === 403
        ? "Only the Project's admins change who can use it."
        : `That didn't work: ${e.message}.`,
    );
  }
}

// What a role given on an organization's Project really leaves somebody able to do: the organization's base role counts
// too, and its owners are always admins, so a role below those holds nobody back.
import type { ProjectRole } from "@githost/repo/projects";

const RANK: Record<ProjectRole | "none", number> = {
  none: 0,
  read: 1,
  write: 2,
  admin: 3,
};

/** Of the people with a role here, those who are members of the organization, and which of them own it. */
export interface Inside {
  readonly members: readonly number[];
  readonly owners: readonly number[];
}

/** What every member may do, "can write to it" or "is an admin of it", when that's more than `role`; else undefined. */
export function moreByBase(
  role: ProjectRole,
  base: ProjectRole | "none",
  org: string,
): string | undefined {
  if (RANK[base] <= RANK[role]) return undefined;
  return base === "admin"
    ? `every member of ${org} is an admin of it`
    : `every member of ${org} can write to it`;
}

/** What a person's row adds when the organization gives them more than `role`; undefined when it doesn't. */
export function moreThanGiven(
  person: { readonly id: number; readonly login: string },
  role: ProjectRole,
  base: ProjectRole | "none",
  org: string,
  inside: Inside | undefined,
): string | undefined {
  if (inside === undefined || role === "admin") return undefined;
  if (inside.owners.includes(person.id))
    return `Still an admin here: ${person.login} is an owner of ${org}.`;
  const more = inside.members.includes(person.id)
    ? moreByBase(role, base, org)
    : undefined;
  return more === undefined ? undefined : `Can do more here: ${more}.`;
}

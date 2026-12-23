// A repository's People (pages/[owner]/[repo]/people.astro): everyone who holds a role on it, from
// every source, as GET /api/v3/repos/:o/:r/collaborators?affiliation=all answers (docs/API.md), in
// a group a role, in GitHub's order: Admin, Maintain, Write, Triage, Read, and within each people before
// agents, each by login, every group paged on its own (the Tenant's GET /reach/people/by-role).
// One row a principal, people and agents mixed; the row says where its highest role comes from.
// The types and grouping lib/repo/people.ts reads the Tenant into.

import { plural } from "./format.ts";

export type ExactRole = "admin" | "maintain" | "write" | "triage" | "read";
export type SourceKind =
  | "owner"
  | "org"
  | "team"
  | "direct"
  /** An agent given a role on all of its owner's repositories. */
  | "all";
export interface PersonSource {
  kind: SourceKind;
  /** A team's slug (kind "team"). */
  team?: string;
  /** They own the organization (kind "org"): a member's base role can be Admin too. */
  owns?: boolean;
  /** The role this source gives; absent from servers that send only the highest. */
  role?: ExactRole;
}
export interface Person {
  login: string;
  type: "User" | "Bot";
  /** An agent's owner: "builder-7 for ines"; undefined for a person or an ownerless agent. */
  owner: string | undefined;
  /** What it may do here: for an agent, at most what `cappedBy` leaves it (null: nothing). */
  role: ExactRole | null;
  /** For an agent: who above it holds less here, and so caps its role. */
  cappedBy?: string | undefined;
  /** An agent that has retired, and keeps its role until its work is saved. */
  saving?: boolean | undefined;
  /** An agent that can't use its role now: stopped, until it's started again, or revoked, until it's restored. */
  held?: "stopped" | "revoked" | undefined;
  /** For an agent: the login of the person or agent that made it. */
  maker?: string | undefined;
  /** An agent that made this repository. */
  madeIt?: boolean | undefined;
  /** Highest role first. */
  sources: PersonSource[];
  /** A direct grant's ref patterns; undefined for every ref. */
  refs: string[] | undefined;
  /** A direct grant's folders and files; undefined for every path. */
  paths?: string[] | undefined;
  /** An organization's agent's team whose role is above its own, which doesn't reach an organization's own agents. */
  teamAbove?: { team: string; role: ExactRole } | undefined;
}
export type GroupKey = ExactRole | "none";
export interface PeopleGroup {
  key: GroupKey;
  title: string;
  people: Person[];
  /** The cursor for more of this group, as `after` with `role` (its key); undefined: no more. */
  next?: string | undefined;
  /** How many hold this role; undefined where they weren't all read, or the viewer sees a part. */
  total?: number | undefined;
}
export interface PeoplePage {
  groups: PeopleGroup[];
  /** The rows on this page. */
  shown: number;
  /** `after` for the next page of the one group asked for; undefined on the last, or for every group. */
  next: string | undefined;
  /** The viewer isn't a member of the owning org (nor a writer): its members and teams aren't listed. */
  trimmed: boolean;
  /** Where the viewer's own role comes from, highest first; empty with none. */
  you: PersonSource[];
  /** The viewer reads only because the repository is public: the API refuses the list (403), and
   *  the page shows the owner alone. */
  hidden: boolean;
}

const GROUPS: readonly {
  key: GroupKey;
  title: string;
  roles: readonly (ExactRole | null)[];
}[] = [
  { key: "admin", title: "Admin", roles: ["admin"] },
  { key: "maintain", title: "Maintain", roles: ["maintain"] },
  { key: "write", title: "Write", roles: ["write"] },
  { key: "triage", title: "Triage", roles: ["triage"] },
  { key: "read", title: "Read", roles: ["read"] },
  // An agent granted here whom someone above caps to nothing: listed, so the cap is said.
  { key: "none", title: "No role", roles: [null] },
];

/** A group's heading, by its key. */
export const GROUP_TITLE: Record<GroupKey, string> = Object.fromEntries(
  GROUPS.map((g) => [g.key, g.title]),
) as Record<GroupKey, string>;

/** A role as the groups' headings spell it. */
export const ROLE_NAME: Record<ExactRole, string> = {
  admin: "Admin",
  maintain: "Maintain",
  write: "Write",
  triage: "Triage",
  read: "Read",
};

/** People in their groups, each by login; empty groups left out. */
export function groupPeople(people: readonly Person[]): PeopleGroup[] {
  return GROUPS.map((g) => ({
    key: g.key,
    title: g.title,
    people: people
      .filter((p) => g.roles.includes(p.role))
      .sort((a, b) => a.login.localeCompare(b.login)),
  })).filter((g) => g.people.length > 0);
}

/**
 * What the page says it lists: how many have a role, and apart from them how many were given one that comes to
 * nothing (an agent whose person has none, githost#825). Without the numbers where a group's total isn't known.
 */
export function listedHere(
  groups: readonly Pick<PeopleGroup, "key" | "total">[],
  only: GroupKey | undefined,
): string {
  if (only === "none")
    return "Agents given access here whose role comes to nothing, and why.";
  const count = (of: typeof groups): number | undefined =>
    of.reduce<number | undefined>(
      (n, g) =>
        n === undefined || g.total === undefined ? undefined : n + g.total,
      0,
    );
  const having = count(groups.filter((g) => g.key !== "none"));
  const without = count(groups.filter((g) => g.key === "none"));
  if (
    only !== undefined ||
    groups.length === 0 ||
    having === undefined ||
    without === undefined
  )
    return "Users and agents with a role here, and where it comes from.";
  return `${plural(having, "user or agent", "users and agents")} with a role here, and where it comes from.${without === 0 ? "" : ` ${plural(without, "agent")} without one.`}`;
}

/**
 * What lets someone into a repository, for the card that lists only who's added directly: their highest source, when
 * that's a team or being a member of its organization. Undefined for someone listed there, and for an owner, who knows.
 */
export function throughOther(
  sources: readonly PersonSource[],
): PersonSource | undefined {
  const top = sources[0];
  if (top === undefined || sources.some((s) => s.kind === "direct"))
    return undefined;
  return top.kind === "team" || (top.kind === "org" && top.role !== "admin")
    ? top
    : undefined;
}

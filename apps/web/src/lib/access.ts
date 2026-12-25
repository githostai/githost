// Who may reach a repository, as the Access page and People name it: GitHub's five roles, a
// direct collaborator with the refs its writes are limited to (the agent scoping), a team's
// grant, and their words. lib/repo/access.ts reads and changes them on the Tenant.

import type { PersonSource } from "./people";

/** GitHub's five repository roles, as the API's `permission` takes them. */
export const PERMISSIONS = [
  { key: "pull", label: "Read", hint: "clone, fetch, comment" },
  {
    key: "triage",
    label: "Triage",
    hint: "and manage issues and pull requests",
  },
  { key: "push", label: "Write", hint: "and push" },
  {
    key: "maintain",
    label: "Maintain",
    hint: "and manage settings, short of access",
  },
  { key: "admin", label: "Admin", hint: "everything, access included" },
] as const;
export type Permission = (typeof PERMISSIONS)[number]["key"];

export interface Collaborator {
  login: string;
  type: "User" | "Bot";
  /** What they were given here themselves, which Change… starts from; for anyone else, what they have some other way. */
  permission: Permission;
  /** What they can do here, all of it counted, and for an agent at most what its person can: null for nothing. */
  acts: Permission | null;
  /** Whether they were given a role here themselves. */
  given: boolean;
  /** Every way they have a role here, highest first. */
  sources: PersonSource[];
  /** Writes limited to refs matching these; null: every ref. */
  refPatterns: string[] | null;
  /** Writes limited to these folders ("docs/") and files ("AGENTS.md"); null: every path. */
  paths: string[] | null;
  /** What else lets them write here, so the limits above do nothing; undefined: nothing does. */
  lifted: PersonSource | undefined;
  /** An agent's chain caps what it does here (V2): who, and their role (null: no access). */
  limitedBy: {
    login: string;
    type: "User" | "Bot";
    permission: Permission | null;
  } | null;
  /** For an agent: the person or agent that made it. */
  maker: { login: string; type: "User" | "Bot" } | null;
  /** For an agent: the person it acts for, at the top of its chain. */
  person: { login: string; type: "User" | "Bot" } | null;
  /** For an agent its person brought here, writing and not administering: that person's login; else null. */
  broughtBy: string | null;
}
export interface RepoTeam {
  slug: string;
  name: string;
  permission: Permission;
}

/**
 * A ref pattern a writer is limited to, in words: `refs/heads/agents/builder-7/**` is "branches
 * under agents/builder-7/", `refs/heads/main` is "the main branch", tags likewise. A pattern of
 * another shape is shown as written.
 */
export function refLimitWords(p: string): string {
  const m = /^refs\/(heads|tags)\/(.*)$/.exec(p);
  if (m === null) return p;
  const kind = m[1] === "heads" ? "branch" : "tag";
  const rest = m[2] ?? "";
  const under = /^(.*\/)\*{1,2}$/.exec(rest);
  if (under !== null)
    return `${kind === "branch" ? "branches" : "tags"} under ${under[1]}`;
  if (rest === "*" || rest === "**") return `any ${kind}`;
  return `the ${rest} ${kind}`;
}

/**
 * What else lets someone write here, beside being added directly: a team, or the organization's base permission.
 * Roles add up, so their direct grant's limits do nothing while one does (the Tenant's `narrowing`).
 */
export const liftedBy = (
  sources: readonly PersonSource[],
): PersonSource | undefined =>
  sources.find(
    (s) =>
      s.kind !== "direct" &&
      (s.role === "write" || s.role === "maintain" || s.role === "admin"),
  );

/** The teams a person's row names beside its first: past this many, the rest are counted. */
const ALSO_NAMED = 3;

/**
 * What else lets somebody in, beside the highest of `sources` (highest first) and what they were given here: whoever
 * takes that away has to know of the rest. Nothing for an owner, whom none of it holds. The base permission isn't here,
 * since it's every member's: the page says it once (everyMembers).
 */
export function alsoThrough(sources: readonly PersonSource[]): {
  readonly teams: readonly PersonSource[];
  readonly more: number;
} {
  const top = sources[0];
  if (top === undefined || top.kind === "owner" || top.owns === true)
    return { teams: [], more: 0 };
  const teams = sources.slice(1).filter((s) => s.kind === "team");
  return {
    teams: teams.slice(0, ALSO_NAMED),
    more: Math.max(0, teams.length - ALSO_NAMED),
  };
}

/** The base permission, as the row of any member among these has it: what every member may do at least. */
export const everyMembers = (
  rows: readonly { readonly sources: readonly PersonSource[] }[],
): PersonSource | undefined =>
  rows
    .flatMap((r) => r.sources)
    .find((s) => s.kind === "org" && s.owns !== true);

/** The API's `owner/name` for a page's repository handle (acceptance's are bare names). */
export const fullName = (repo: string) =>
  repo.includes("/") ? repo : `acceptance/${repo}`;

const ROLE: Record<string, Permission> = {
  read: "pull",
  reader: "pull",
  pull: "pull",
  triage: "triage",
  write: "push",
  writer: "push",
  push: "push",
  maintain: "maintain",
  admin: "admin",
};
/** A role or permission name, from either API, as a Permission. */
export const toPermission = (role: string | null | undefined): Permission =>
  ROLE[role ?? ""] ?? "pull";
export const permissionLabel = (p: Permission) =>
  PERMISSIONS.find((x) => x.key === p)?.label ?? p;

/** Folders and files, one per line (a path may hold a space or a comma); empty → null (every path). */
export function parsePaths(text: string): string[] | null {
  const list = text
    .split("\n")
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

/** "refs/heads/agent/*, refs/tags/v*" or one per line → patterns; empty → null (every ref). */
export function parsePatterns(text: string): string[] | null {
  const list = text
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length > 0 ? list : null;
}

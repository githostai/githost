// Organizations, their members and teams as the pages hold them (lib/account/orgs.ts reads them).

export interface Org {
  login: string;
  name: string | null;
  description: string | null;
  createdAt: number | null;
  publicRepos: number | null;
  /** The viewer's membership: null when not a member (members only learn the next two). */
  viewerRole: "owner" | "member" | null;
  /** The role every member gets on every org repository. */
  baseRole: "none" | "read" | "write" | "admin" | null;
}
export interface OrgMember {
  login: string;
  type: "User" | "Bot";
  role: "member" | "owner" | null;
  /** Their account is revoked: they keep their place here, and can't sign in to use it. */
  revoked?: boolean;
}
export interface OrgTeam {
  slug: string;
  name: string;
  description: string | null;
  members: number | null;
  repos: number | null;
}

/** The role every member gets on every org repository, as the org pages offer it. */
export type BaseRole = "none" | "read" | "write" | "admin";

/** The base roles as a new organization's form offers them, read first (the API's default). */
export const BASE_ROLES: readonly {
  value: BaseRole;
  label: string;
  description: string;
}[] = [
  {
    value: "read",
    label: "Read",
    description: "Every member can read every repository and comment (clone).",
  },
  {
    value: "write",
    label: "Write",
    description: "Every member can change what's in every repository (push).",
  },
  {
    value: "admin",
    label: "Admin",
    description: "Every member administers every repository.",
  },
  {
    value: "none",
    label: "No access",
    description: "Only what teams and direct access give.",
  },
];

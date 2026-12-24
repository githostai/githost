// An agent's row as the lists of agents show it (lib/account/agents.ts reads them).
import { ROLES, type Role } from "@githost/lib/agent-roles";
import { ROLE_NAME } from "./people.ts";

export interface OwnedAgent {
  login: string;
  name: string | null;
  owner: string | null;
  createdAt: number | null;
  revoked: boolean;
  /** Repositories it holds a grant on, when the API says: counted to Feed.REPOS_COUNTED, which reads "at least". */
  reposCount: number | null;
  /** The most it may do (Feed.AgentStats `roles`); null where that isn't known, or isn't the viewer's to know. */
  roles: { readonly every: Role | null; readonly highest: Role | null } | null;
  /** Its last ref update anywhere, when the API says. */
  pushedAt: number | null;
  /** When it last did something, as this reader may know it (REST's last_active_at); null when nothing is known. */
  activeAt: number | null;
}

/**
 * The most an agent may do and where, the role first, so that a list of many can be scanned for those that can do
 * the most: "Admin in every repository", "Up to Write in 3 repositories". `most`: the count stops at that many, which
 * reads as "at least". Null where it isn't known.
 */
export function roleWords(
  a: Pick<OwnedAgent, "reposCount" | "roles">,
  most: number,
): string | null {
  const { reposCount: n, roles } = a;
  if (roles === null || n === null) return null;
  const { every, highest } = roles;
  if (every !== null)
    return (
      `${ROLE_NAME[every]} in every repository` +
      (highest !== null && ROLES.indexOf(highest) > ROLES.indexOf(every)
        ? `, up to ${ROLE_NAME[highest]} in some`
        : "")
    );
  if (n === 0) return "None in any repository";
  if (highest === null) return null;
  const where =
    n === 1
      ? "1 repository"
      : `${String(n)}${n >= most ? "+" : ""} repositories`;
  return n === 1 || highest === "read"
    ? `${ROLE_NAME[highest]} in ${where}`
    : `Up to ${ROLE_NAME[highest]} in ${where}`;
}

// Beside lib/reach.ts, which is in the comment box's script: this is for the server alone.
import { isGone } from "./cant-act.ts";
import { ownersOf, type Pull, type User } from "./collab.ts";

/**
 * The agent a comment on an issue or pull request wakes though it names nobody, as the repository decides it
 * (githost#1062, #1074): the one that opened it, for its own person, or in an organization's own repository, for a
 * person who can write there where the agent is that organization's. `assigned` is an issue's: where it's somebody else's
 * to do, its comments are for them.
 */
export function hearsUnnamed(
  item: Pick<Pull, "user"> & Partial<Pick<Pull, "provenance">>,
  me: { readonly name: string; readonly kind: string } | null,
  /** Its `owner/name`, and whether `me` can write there. */
  repo: { readonly name: string; readonly writes: boolean },
  assigned: readonly Pick<User, "login">[] = [],
): string | undefined {
  const { user } = item;
  if (
    me === null ||
    me.kind !== "user" ||
    user.type !== "Bot" ||
    isGone(user.waits?.why)
  )
    return undefined;
  const logins = assigned.map((a) => a.login.toLowerCase());
  if (
    !logins.includes(user.login.toLowerCase()) &&
    logins.some((login) => login !== me.name.toLowerCase())
  )
    return undefined;
  const own =
    ownersOf(item.provenance, [user]).get(user.login)?.toLowerCase() ===
    me.name.toLowerCase();
  const ofOrg =
    user.agent_owner?.type === "Organization" &&
    user.agent_owner.login.toLowerCase() ===
      repo.name.split("/")[0]?.toLowerCase();
  return own || (ofOrg && repo.writes) ? user.login : undefined;
}

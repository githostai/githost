// Where "Block …" leads from a comment's menu and a person's profile (githost#740): the Blocked users page that's the
// viewer's to change, with the login filled in.
import type { Me, RepoDetail } from "../api.ts";
import { orgSettingsPath, settingsPath } from "../format.ts";

/** A Blocked users page with `login` ready to block. */
const blockPath = (page: string, login: string): string =>
  `${page}?${new URLSearchParams({ login }).toString()}#bl-new-h`;

/** Whether the viewer could block `login` at all: a person, about anyone but themselves and their own agents. */
const mayBlock = (
  me: Pick<Me, "name" | "kind"> | null,
  login: string,
): me is Me => {
  if (me === null || me.kind === "agent") return false;
  const mine = me.name.toLowerCase();
  const them = login.toLowerCase();
  return them !== mine && !them.startsWith(`${mine}/`);
};

/** Where the viewer blocks `login` from their own repositories; undefined where they can't. */
export const blockMine = (me: Me | null, login: string): string | undefined =>
  mayBlock(me, login)
    ? blockPath(settingsPath("blocked_users"), login)
    : undefined;

/**
 * Where the viewer blocks `login` from a repository's page: their own list, or its organization's for an
 * administrator of the repository (the page there says so to one who isn't its owner). Undefined where they can't.
 */
export function blockFrom(
  me: Me | null,
  repo: Pick<RepoDetail, "owner" | "ownerIsOrg" | "permissions">,
  login: string,
): string | undefined {
  if (!mayBlock(me, login) || repo.owner === undefined) return undefined;
  if (repo.owner.toLowerCase() === me.name.toLowerCase())
    return blockMine(me, login);
  // An organization's own agents are its to suspend or remove, not to block.
  const its = login.toLowerCase().startsWith(`${repo.owner.toLowerCase()}/`);
  return repo.ownerIsOrg === true && repo.permissions.admin && !its
    ? blockPath(`${orgSettingsPath(repo.owner)}/blocked_users`, login)
    : undefined;
}

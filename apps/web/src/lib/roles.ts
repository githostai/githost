// A program's roles as the start form offers them: the files in a repository's roles folder
// (docs/api/runners.md "Roles"), each with the model and effort its file gives. Pure, so the form's
// script reads it as the server does; the reads are lib/account/roles.ts.
import type { ModelChoice } from "@githost/lib/agent-model";

/** A role the form offers: its file's name without `.md`. */
export interface RoleChoice extends ModelChoice {
  readonly role: string;
  /** Why a start in it would be refused; null when its file reads. */
  readonly wrong: string | null;
}

/** One repository's roles, as the viewer may read them. */
export interface RolesHere {
  /** `owner/name`. */
  readonly repo: string;
  /** Its roles folder; "" where that couldn't be read. */
  readonly folder: string;
  readonly roles: readonly RoleChoice[];
  /** It has more than the form lists. */
  readonly more: boolean;
  /** Why they couldn't be read; null when they were. */
  readonly wrong: string | null;
}

const REPO = /^[^/\s#:]+\/[^/\s#:]+$/;

/** A repository as typed in the form, `owner/name`; null for anything else. */
export const repoTyped = (v: string): string | null =>
  REPO.test(v.trim()) ? v.trim() : null;

/** The repository a goal as typed is in, where it's an issue: whose roles the form offers. */
export function goalRepo(typed: string): string | null {
  return (
    /^([^/\s#:]+\/[^/\s#:]+)#\d+(?=$|[\s:])/.exec(typed.trim())?.[1] ?? null
  );
}

/** A repository whose roles can't be read, as it was named: the form still shows it, with why. */
export const rolesUnread = (repo: string, wrong: string): RolesHere => ({
  repo,
  folder: "",
  roles: [],
  more: false,
  wrong,
});

/** Why `role` can't be started from `here`, in words for the person; null when it can. */
export function roleWrong(here: RolesHere, role: string): string | null {
  if (here.wrong !== null) return here.wrong;
  const found = here.roles.find((r) => r.role === role);
  if (found !== undefined)
    return found.wrong === null ? null : `${found.wrong}.`;
  // Past what's listed, only the start can tell.
  if (here.more) return null;
  return here.roles.length === 0
    ? `${here.repo} has no roles: it keeps none in ${here.folder}/ on its default branch.`
    : `There’s no ${role}.md in ${here.repo}’s ${here.folder} folder now. Choose another, or no role.`;
}

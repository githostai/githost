// What the signed-in viewer may do in a repository, for deciding which controls to show. The
// Repo enforces every action again (can() in apps/repo/src/repo/can.ts); this only keeps the UI
// from offering what will be refused. Pages never compare roles themselves: they ask here.
//
// Reads the repository's `permissions` ({admin, maintain, push, triage, pull}, GitHub's shape).
//
// Repository-level abilities only. Whether the viewer may act on one issue or pull request
// (edit it, close it as its author, merge despite a check) is the API's answer on the object:
// collab sends `viewer: { can_*, reasons }` on issues and PRs. Use that, not this, for those.
import type { RepoPermissions } from "./api";

/** The Repo's actions, the ones the UI gates. */
export type RepoAction =
  | "metadata:read"
  | "contents:read"
  | "contents:write"
  | "issues:write"
  | "issues:triage"
  | "pulls:write"
  | "pulls:triage"
  | "pulls:judge"
  | "pulls:review"
  | "pulls:merge"
  | "actions:write"
  | "secrets:write"
  | "codespaces-secrets:admin"
  | "mods-secrets:admin"
  | "settings:write"
  | "rules:admin"
  | "members:admin"
  /** A repository's webhooks and their deliveries, as the Repo's hooks:admin. */
  | "hooks:admin"
  /** Rename, transfer or delete the repository, or change its visibility. */
  | "administration:write";

type Level = keyof RepoPermissions;
const NEEDS: Record<RepoAction, Level> = {
  "metadata:read": "pull",
  "contents:read": "pull",
  "contents:write": "push",
  "issues:write": "pull",
  "issues:triage": "triage",
  "pulls:write": "pull",
  "pulls:triage": "triage",
  "pulls:judge": "pull",
  "pulls:review": "push",
  "pulls:merge": "push",
  "actions:write": "push",
  "secrets:write": "push",
  "codespaces-secrets:admin": "admin",
  "mods-secrets:admin": "admin",
  "settings:write": "maintain",
  "rules:admin": "admin",
  "members:admin": "admin",
  "hooks:admin": "admin",
  "administration:write": "admin",
};

/**
 * What an archived repository refuses everyone, as the Repo's can() does (READ_ONLY_WHEN_ARCHIVED in
 * apps/repo/src/repo/can.ts): its administrators still reach Settings, to unarchive or delete it.
 */
const READ_ONLY_WHEN_ARCHIVED: ReadonlySet<RepoAction> = new Set<RepoAction>([
  "contents:write",
  "issues:write",
  "issues:triage",
  "pulls:write",
  "pulls:triage",
  "pulls:judge",
  "pulls:review",
  "pulls:merge",
  "actions:write",
  "secrets:write",
]);

/**
 * Whether to offer `action` to the viewer in `repo` (a RepoDetail, or the repository header's
 * context, whose permissions are undefined where the repository wasn't read: nothing is offered).
 *
 * @example {viewerCan(repo, "pulls:merge") && <Button variant="primary">Merge</Button>}
 */
export function viewerCan(
  repo: {
    permissions?: RepoPermissions | undefined;
    archived?: boolean | undefined;
    blocked?: boolean | undefined;
  },
  action: RepoAction,
): boolean {
  if (repo.blocked === true && !action.endsWith(":read")) return false;
  if (repo.archived === true && READ_ONLY_WHEN_ARCHIVED.has(action))
    return false;
  return repo.permissions?.[NEEDS[action]] === true;
}

/** Whether to offer the viewer a push straight to a branch: never to a protected one. */
export function viewerCanPushRef(
  repo: Parameters<typeof viewerCan>[0],
  ref: { protected: boolean },
): boolean {
  return !ref.protected && viewerCan(repo, "contents:write");
}

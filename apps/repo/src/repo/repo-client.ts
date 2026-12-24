// The repo aspect's typed client (backend-client): the repository object `r<repoId>` itself. The
// caller passes the seal it acts with, or none for an anonymous read; whether the caller may read
// the repository is the object's to decide (not-found for one who can't).
import type { Older } from "@githost/lib/older";
import type { PitrTarget } from "@githost/lib/pitr";
import type * as AgentWork from "../agent-work/agent-work.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Members from "./members.ts";
import type * as Pitr from "./pitr.ts";
import type * as Repo from "./repo.ts";

/** A repository as one still on release 62 answers it: it says no size, and reads as 0, as it did. */
type OlderVal = Older<Repo.Val, "gitBytes">;
const valFrom = (v: OlderVal): Repo.Val => ({
  ...v,
  gitBytes: v.gitBytes ?? 0,
});

/** `GET /`: the repository, the caller's permission, its protected patterns and open pulls. One subrequest. */
async function getRepo(
  access: CollabAccess,
  repoId: number,
): Promise<Repo.View> {
  const view = await (
    await callRepo(access, repoId, "GET", "/")
  ).json<
    Omit<Older<Repo.View, "protects">, "repo"> & { readonly repo: OlderVal }
  >();
  return {
    ...view,
    repo: valFrom(view.repo),
    // The release before says no rule leaves anything out: none could.
    protects:
      view.protects ??
      view.protectedRefs.map((pattern) => ({ pattern, exclude: [] })),
  };
}

/**
 * `PATCH /`: edit the name, description, homepage, default branch, visibility or settings (admin).
 * A rename is 422 when the owner already has a repository by that name. At most 2 subrequests.
 */
async function editRepo(
  access: CollabAccess,
  repoId: number,
  edit: Repo.Edit,
): Promise<Repo.Val> {
  return valFrom(
    await (await callRepo(access, repoId, "PATCH", "/", edit)).json<OlderVal>(),
  );
}

/**
 * `DELETE /`: delete (admin). 204 at once; restorable for 90 days with `restoreRepo`, then purged.
 * The name stays held meanwhile. The agent that made it may too while it's its own; `own`: only then
 * (`DELETE /own`).
 */
async function deleteRepo(
  access: CollabAccess,
  repoId: number,
  own = false,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", own ? "/own" : "/");
}

/**
 * `POST /restore`: a deleted repository live again within its window (admin). 409 while the delete
 * is still settling, 404 once purged, 403 over-limit when the payer has no room.
 */
async function restoreRepo(
  access: CollabAccess,
  repoId: number,
): Promise<Repo.Val> {
  return valFrom(
    await (await callRepo(access, repoId, "POST", "/restore")).json<OlderVal>(),
  );
}

/**
 * `POST /purge`: a deleted repository gone for good before its window ends. Its owner or an owner of
 * its organization only, themselves (signed in or on a full-access token): 403 `sign-in-required` for
 * an agent or a fine-grained token. 409 for one that
 * isn't deleted, and for one not named `name` when that's given (what its caller confirmed). 202; its
 * name and its storage are freed when the purge's parts finish.
 */
async function purgeRepo(
  access: CollabAccess,
  repoId: number,
  name?: string,
): Promise<void> {
  await callRepo(
    access,
    repoId,
    "POST",
    "/purge",
    name === undefined ? undefined : { name },
  );
}

/**
 * `POST /org-removed` (S(auth, org-removed)): the organization that pays for it is removed for good, so it goes
 * too, whatever its state, once its own Tenant says so. 404 for one that's gone, or was never made. One subrequest.
 */
async function goWithOrg(
  access: CollabAccess,
  repoId: number,
  removed: { readonly org: number; readonly at: number },
): Promise<Repo.OrgRemovedAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/org-removed", removed)
  ).json<Repo.OrgRemovedAnswer>();
}

/** `GET /transfer`: what a person's move would leave behind here, for its confirmation. One subrequest. */
async function leftBehind(
  access: CollabAccess,
  repoId: number,
): Promise<Repo.LeftBehind> {
  return (
    await callRepo(access, repoId, "GET", "/transfer")
  ).json<Repo.LeftBehind>();
}

/**
 * `POST /transfer`: a new owner (a person's move, or auth's `retire` hand-back to an agent's owner).
 * Applied only while the owner is still `from`, so a repeat is a no-op answered with the row as it
 * stands. One subrequest.
 */
async function transferRepo(
  access: CollabAccess,
  repoId: number,
  transfer: Repo.Transfer,
): Promise<Repo.Val> {
  return valFrom(
    await (
      await callRepo(access, repoId, "POST", "/transfer", transfer)
    ).json<OlderVal>(),
  );
}

/**
 * `POST /hand-back` (S(auth, retire)): a retired agent's work in this repository goes to its creator,
 * a bounded visit; again while `more`. One subrequest.
 */
async function handBackRepo(
  access: CollabAccess,
  repoId: number,
  body: AgentWork.HandBackBody,
): Promise<AgentWork.HandBackAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/hand-back", body)
  ).json<AgentWork.HandBackAnswer>();
}

/**
 * `POST /pitr` (S(api, admin)): the repository's next session starts at the moment asked. 422 when
 * the storage refuses it. One subrequest.
 */
async function pitrRepo(
  access: CollabAccess,
  repoId: number,
  to: PitrTarget,
): Promise<Pitr.Set> {
  return (await callRepo(access, repoId, "POST", "/pitr", to)).json<Pitr.Set>();
}

/** `POST /pitr/restart` (S(api, admin)): the object ends its session; the call always fails. */
async function restartRepo(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/pitr/restart");
}

/**
 * `POST /pitr/ended` (S(api, admin)), after the restart: its streams start over, so whoever it told
 * takes what it is now. Safe twice with the same `at`. 422 or 404 where it can't stay recovered.
 */
async function endRepoPitr(
  access: CollabAccess,
  repoId: number,
  ended: Pitr.Ended,
): Promise<Pitr.EndedAnswer> {
  return (
    await callRepo(access, repoId, "POST", "/pitr/ended", ended)
  ).json<Pitr.EndedAnswer>();
}

/** `POST /roles/forget` (S(repo, roles)): the owner's Tenant's answers it holds go. No subrequest. */
async function forgetRoles(
  access: CollabAccess,
  repoId: number,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/roles/forget");
}

/** `POST /roles/changed` (S(repo, roles)): a collaborator was added, changed or removed. No subrequest. */
async function roleChanged(
  access: CollabAccess,
  repoId: number,
  change: Members.Change,
): Promise<void> {
  await callRepo(access, repoId, "POST", "/roles/changed", change);
}

/** `GET /agent-work/:agentId` (S(repo, agent-work)): the merges it set to happen by themselves there, and its unfinished runs. */
async function agentWorkOf(
  access: CollabAccess,
  repoId: number,
  agentId: number,
): Promise<AgentWork.Answer> {
  return (
    await callRepo(access, repoId, "GET", "/agent-work/" + String(agentId))
  ).json<AgentWork.Answer>();
}

export {
  endRepoPitr as endPitr,
  agentWorkOf as agentWork,
  forgetRoles,
  roleChanged,
  getRepo as get,
  pitrRepo as pitr,
  restartRepo as restart,
  transferRepo as transfer,
  leftBehind,
  handBackRepo as handBack,
  editRepo as edit,
  deleteRepo as remove,
  restoreRepo as restore,
  purgeRepo as purge,
  goWithOrg,
};

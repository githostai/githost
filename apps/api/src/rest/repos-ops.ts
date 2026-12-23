// REST v3's repository writes (docs/api/v3.md): a repository under the caller's account, its
// collaborators, the caller's profile and (GitHub Enterprise's) site administrators. Each is one
// @githost/rest function on the caller's seal; repo's service, the owner's Tenant and auth decide.
// api adds GitHub's status codes, and the one claim only a front can sign: S(api, create) for
// repo's POST /repos.
//
// Subrequests: the caller (CALLER_CALLS), then the rest function's own bound, each route's sum in
// routes.ts.
import { HttpError } from "@githost/lib/http-error";
import { createFork } from "@githost/repo/forks-client";
import { createRepo } from "@githost/repo/repo-service-client";
import * as Activity from "@githost/rest/activity";
import * as Archived from "@githost/rest/archived";
import * as Collaborators from "@githost/rest/collaborators";
import * as Events from "@githost/rest/events";
import * as Forks from "@githost/rest/forks";
import * as Invitations from "@githost/rest/invitations";
import type { Deps } from "@githost/rest/deps";
import * as Repos from "@githost/rest/repos";
import * as Starters from "@githost/rest/starters";
import * as Users from "@githost/rest/users";
import { reasonOfBody } from "../admin/admin-ops.ts";
import { serviceClaim } from "../claims/service-claims.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";
import {
  READ_METER,
  WRITE_METER,
  bodyOf,
  callerOf,
  depsFor,
  depsOf,
  type RestCall,
} from "./rest-ops.ts";

const unauthenticated = (): HttpError =>
  new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "Requires authentication",
  });

/** A write's deps: 401 for a stranger, before anything else. */
async function writer(call: RestCall): Promise<Deps> {
  const caller = await callerOf(call, WRITE_METER);
  if (caller.seal === undefined) throw unauthenticated();
  return await depsFor(call, caller);
}

/** @route POST /api/v3/user/repos */
async function postUserRepo(call: RestCall): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const seal = caller.seal;
  if (seal === undefined) throw unauthenticated();
  const body = await bodyOf(call.request);
  const deps = await depsFor(call, caller);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "create",
      acting: { kind: "on", seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const made = await Repos.createUserRepo(
    deps,
    async (create) =>
      await createRepo({ RepoService: call.env.RepoService, token }, create),
    body,
  );
  return json(made.repository, 201, { Location: made.repository.url });
}

/**
 * @route POST /api/v3/repos/:owner/:repo/forks
 *
 * 202 with the fork, as GitHub answers: its refs past the first page may still be copying.
 */
async function postFork(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const seal = caller.seal;
  if (seal === undefined) throw unauthenticated();
  const body = await bodyOf(call.request);
  const deps = await depsFor(call, caller);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "create",
      acting: { kind: "on", seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const made = await Forks.createFork(
    deps,
    async (fork) =>
      await createFork({ RepoService: call.env.RepoService, token }, fork),
    owner,
    name,
    body,
  );
  return json(made.repository, 202);
}

/**
 * @route POST /api/v3/repos/:owner/:repo/generate
 *
 * 201 with the new repository, as GitHub answers: its files come from the template after.
 */
async function postGenerate(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const seal = caller.seal;
  if (seal === undefined) throw unauthenticated();
  const body = await bodyOf(call.request);
  const deps = await depsFor(call, caller);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "create",
      acting: { kind: "on", seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const made = await Repos.generateRepo(
    deps,
    async (create) =>
      await createRepo({ RepoService: call.env.RepoService, token }, create),
    owner,
    name,
    body,
  );
  return json(made.repository, 201, { Location: made.repository.url });
}

/** GitHub's licenses in a list: the few fields that name one. */
const licenseShape = (origin: string, l: Starters.License) => ({
  key: l.key,
  name: l.name,
  spdx_id: l.spdx_id,
  url: origin + "/api/v3/licenses/" + l.key,
  node_id: btoa("L_" + l.key),
});

/**
 * @route GET /api/v3/licenses
 *
 * `?featured=true` narrows to the ones GitHub features.
 */
async function getLicenses(call: RestCall): Promise<Response> {
  await callerOf(call, READ_METER);
  const featured = call.url.searchParams.get("featured") === "true";
  return json(
    Starters.LICENSES.filter((l) => !featured || l.featured).map((l) =>
      licenseShape(call.url.origin, l),
    ),
  );
}

/** @route GET /api/v3/licenses/:license */
async function getLicense(call: RestCall, key: string): Promise<Response> {
  await callerOf(call, READ_METER);
  const l = Starters.licenseOf(key);
  if (l === undefined) throw noSuch();
  return json({
    ...licenseShape(call.url.origin, l),
    html_url: "http://choosealicense.com/licenses/" + l.key + "/",
    description: l.description,
    implementation: l.implementation,
    permissions: l.permissions,
    conditions: l.conditions,
    limitations: l.limitations,
    body: l.body,
    featured: l.featured,
  });
}

/** @route GET /api/v3/gitignore/templates */
async function getGitignores(call: RestCall): Promise<Response> {
  await callerOf(call, READ_METER);
  return json(Starters.GITIGNORE_NAMES);
}

/** @route GET /api/v3/gitignore/templates/:name */
async function getGitignore(call: RestCall, name: string): Promise<Response> {
  await callerOf(call, READ_METER);
  const source = Starters.gitignoreOf(name);
  if (source === undefined) throw noSuch();
  return json({ name, source });
}

const noSuch = (): HttpError =>
  new HttpError({ status: 404, type: "not-found", message: "Not Found" });

/** @route POST /api/v3/repos/:owner/:repo/merge-upstream */
async function postMergeUpstream(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const body = await bodyOf(call.request);
  return json(await Forks.mergeUpstream(deps, owner, name, body));
}

/** @route POST /api/v3/repos/:owner/:repo/transfer */
async function postTransfer(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const body = await bodyOf(call.request);
  const moved = await Repos.transferRepo(deps, owner, name, body);
  return json(moved.repository, 202);
}

/** @route GET /api/v3/repos/:owner/:repo/forks */
async function getForks(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Forks.listForks(
    deps,
    owner,
    name,
    call.url.searchParams.get("sort") ?? undefined,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/orgs/:org/repos */
async function postOrgRepo(call: RestCall, org: string): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const seal = caller.seal;
  if (seal === undefined) throw unauthenticated();
  const body = await bodyOf(call.request);
  const deps = await depsFor(call, caller);
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "create",
      acting: { kind: "on", seal },
      rid: caller.rid,
    },
    caller.now,
  );
  const made = await Repos.createOrgRepo(
    deps,
    async (create) =>
      await createRepo({ RepoService: call.env.RepoService, token }, create),
    org,
    body,
  );
  return json(made.repository, 201, { Location: made.repository.url });
}

/** `?affiliation=` of the collaborators list: all (absent), direct or outside; 422 otherwise. */
function affiliationOf(url: URL): Collaborators.Affiliation | undefined {
  const a = url.searchParams.get("affiliation");
  if (a === null || a === "") return undefined;
  if (a === "all" || a === "direct" || a === "outside") return a;
  throw new HttpError({
    status: 422,
    type: "validation",
    message: "affiliation must be outside, direct or all",
  });
}

const PERMISSIONS = ["pull", "triage", "push", "maintain", "admin"] as const;

/** `?permission=` of the collaborators list: any (absent), or who holds this one; 422 otherwise. */
function permissionOf(url: URL): Collaborators.Permission | undefined {
  const p = url.searchParams.get("permission");
  if (p === null || p === "") return undefined;
  const known = PERMISSIONS.find((x) => x === p);
  if (known === undefined)
    throw new HttpError({
      status: 422,
      type: "validation",
      message: "permission must be one of " + PERMISSIONS.join(", "),
    });
  return known;
}

/**
 * @route GET /api/v3/repos/:owner/:repo/collaborators
 * Link-paged; `X-GitHub-Members: trimmed` when the reader is outside the owning org and the list
 * leaves out roles through the org and its teams (`all` otherwise).
 */
async function getCollaborators(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Collaborators.listCollaborators(deps, owner, name, {
    ...pageQueryOf(call.url),
    affiliation: affiliationOf(call.url),
    permission: permissionOf(call.url),
  });
  const res = pageResponse(deps.origin, call.url, page);
  res.headers.set("X-Githost-Members", page.trimmed ? "trimmed" : "all");
  return res;
}

/** @route PUT /api/v3/repos/:owner/:repo/collaborators/:username */
async function putCollaborator(
  call: RestCall,
  owner: string,
  name: string,
  username: string,
): Promise<Response> {
  const deps = await writer(call);
  const body = await bodyOf(call.request);
  const put = await Collaborators.putCollaborator(
    deps,
    owner,
    name,
    username,
    body,
  );
  // GitHub: 201 with the invitation, 204 when the account was added at once. Ours: 200 with the
  // limits its writes are held to, when it has any, since a 204 couldn't say so.
  if ("invited" in put) return json(put.invited, 201);
  const { role, refs, paths } = put.granted;
  return refs === null && paths === null
    ? new Response(null, { status: 204 })
    : json({ role_name: role, ref_patterns: refs, paths });
}

/** @route DELETE /api/v3/repos/:owner/:repo/collaborators/:username */
async function deleteCollaborator(
  call: RestCall,
  owner: string,
  name: string,
  username: string,
): Promise<Response> {
  const deps = await writer(call);
  await Collaborators.deleteCollaborator(deps, owner, name, username);
  return new Response(null, { status: 204 });
}

/** @route PATCH /api/v3/repos/:owner/:repo */
async function patchRepo(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const body = await bodyOf(call.request);
  const edited = await Repos.editRepo(deps, owner, name, body);
  return json(edited.repository);
}

/** @route GET /api/v3/repos/:owner/:repo/topics */
async function getTopics(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  return json(
    await Repos.getTopics(await depsOf(call, READ_METER), owner, name),
  );
}

/** @route PUT /api/v3/repos/:owner/:repo/topics */
async function putTopics(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const body = await bodyOf(call.request);
  return json(await Repos.replaceTopics(deps, owner, name, body));
}

/** @route DELETE /api/v3/repos/:owner/:repo */
async function deleteRepo(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  await Repos.deleteRepo(deps, owner, name);
  return new Response(null, { status: 204 });
}

/** @route PATCH /api/v3/user */
async function patchUser(call: RestCall): Promise<Response> {
  const deps = await writer(call);
  return json(await Users.updateViewer(deps, await bodyOf(call.request)));
}

/**
 * @route PUT /api/v3/users/:username/site_admin
 * @route DELETE /api/v3/users/:username/site_admin
 */
async function putSiteAdmin(
  call: RestCall,
  username: string,
  on: boolean,
): Promise<Response> {
  const deps = await writer(call);
  const reason = reasonOfBody(await bodyOf(call.request));
  await Users.putSiteAdmin(
    { ...deps, auth: { ...deps.auth, reason } },
    username,
    on,
  );
  return new Response(null, { status: 204 });
}

/**
 * @route GET /api/events
 *
 * The feed (docs/api/events.md). 410 carries the cursor to start again from.
 */
async function getFeed(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = call.url.searchParams;
  // An empty parameter reads as absent.
  const text = (name: string): string | undefined => {
    const v = p.get(name) ?? "";
    return v === "" ? undefined : v;
  };
  const limit = text("limit");
  const result = await Events.feed(deps, {
    repo: text("repo"),
    actor: text("actor"),
    after: text("after"),
    before: text("before"),
    wait: Number(text("wait") ?? "0"),
    limit: limit === undefined ? undefined : Number(limit),
  });
  return result.kind === "page"
    ? json(result.answer)
    : json(
        {
          type: "cursor-gone",
          message: result.message,
          cursor: result.cursor,
        },
        410,
      );
}

/** @route GET /api/v3/repos/:owner/:repo/events */
async function getEvents(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Events.listRepoEvents(
    deps,
    owner,
    name,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/users/:username/received_events */
async function getReceivedEvents(
  call: RestCall,
  username: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Events.listReceivedEvents(
    deps,
    username,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route GET /api/v3/users/:username/events
 * @route GET /api/v3/users/:username/events/public
 */
async function getUserEvents(
  call: RestCall,
  username: string,
  publicOnly: boolean,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Events.listUserEvents(
    deps,
    username,
    pageQueryOf(call.url),
    publicOnly,
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/activity */
async function getActivity(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = call.url.searchParams;
  const named = (k: string): string | undefined => {
    const v = p.get(k);
    return v === null || v === "" ? undefined : v;
  };
  const page = await Activity.listActivity(
    deps,
    owner,
    name,
    {
      direction: p.get("direction") ?? undefined,
      ref: p.get("ref") ?? undefined,
      actor: named("actor"),
      activity_type: named("activity_type"),
      time_period: named("time_period"),
    },
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/user/repository_invitations */
async function getReceivedInvitations(call: RestCall): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Invitations.listReceivedInvitations(
    deps,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/**
 * @route PATCH /api/v3/user/repository_invitations/:invitation_id
 * @route DELETE /api/v3/user/repository_invitations/:invitation_id
 */
async function answerInvitation(
  call: RestCall,
  id: string,
  accept: boolean,
): Promise<Response> {
  const deps = await writer(call);
  // A wire id is digits; anything else names no invitation.
  const n = /^\d{1,16}$/.test(id) ? Number(id) : 0;
  if (accept) await Invitations.acceptReceivedInvitation(deps, n);
  else await Invitations.declineReceivedInvitation(deps, n);
  return new Response(null, { status: 204 });
}

/** @route GET /api/v3/repos/:owner/:repo/archived-refs */
async function getArchivedRefs(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const p = call.url.searchParams;
  const page = await Archived.archivedRefs(
    deps,
    owner,
    name,
    { ref: p.get("ref") ?? undefined, deleted: p.get("deleted") === "1" },
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/repos/:owner/:repo/archived-refs/removed */
async function getArchivedRemovals(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  const page = await Archived.archivedRemovals(
    deps,
    owner,
    name,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route DELETE /api/v3/repos/:owner/:repo/archived-refs */
async function deleteArchivedRefs(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  const p = call.url.searchParams;
  return json(
    await Archived.removeArchived(deps, owner, name, {
      archive: p.get("archive") ?? undefined,
      all: p.get("all") === "1",
    }),
    202,
  );
}

/** @route POST /api/v3/repos/:owner/:repo/archived-refs/removals */
async function postRemoval(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  return json(
    await Archived.askRemoval(deps, owner, name, await bodyOf(call.request)),
    202,
  );
}

/** @route GET /api/v3/repos/:owner/:repo/archived-refs/removals/:id */
async function getRemoval(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await depsOf(call, READ_METER);
  return json(await Archived.removalOf(deps, owner, name, id));
}

/** @route POST /api/v3/repos/:owner/:repo/archived-refs/removals/:id/confirm */
async function postRemovalConfirm(
  call: RestCall,
  owner: string,
  name: string,
  id: string,
): Promise<Response> {
  const deps = await writer(call);
  return json(await Archived.confirmRemoval(deps, owner, name, id), 202);
}

/** @route DELETE /api/v3/repos/:owner/:repo/lfs/files/:oid */
async function deleteLfsFile(
  call: RestCall,
  owner: string,
  name: string,
  oid: string,
): Promise<Response> {
  const deps = await writer(call);
  const inUse = call.url.searchParams.get("in_use") === "true";
  await Archived.removeLfsFile(deps, owner, name, oid, inUse);
  return new Response(null, { status: 204 });
}

/** @route POST /api/v3/repos/:owner/:repo/archived-refs/restore */
async function postRestoreArchived(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await writer(call);
  return json(
    await Archived.restoreArchived(
      deps,
      owner,
      name,
      await bodyOf(call.request),
    ),
  );
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/git/refs/*
 */
async function deleteGitRef(
  call: RestCall,
  owner: string,
  name: string,
  ref: string,
): Promise<Response> {
  const deps = await writer(call);
  await Archived.deleteGitRef(deps, owner, name, ref);
  return new Response(null, { status: 204 });
}

export {
  answerInvitation,
  deleteGitRef,
  getActivity,
  getEvents,
  getReceivedEvents,
  getUserEvents,
  getFeed,
  deleteArchivedRefs,
  getArchivedRefs,
  getArchivedRemovals,
  postRemoval,
  getRemoval,
  postRemovalConfirm,
  deleteLfsFile,
  getCollaborators,
  getForks,
  getGitignore,
  getGitignores,
  getLicense,
  getLicenses,
  getReceivedInvitations,
  patchUser,
  postFork,
  postGenerate,
  postMergeUpstream,
  postTransfer,
  postOrgRepo,
  postRestoreArchived,
  postUserRepo,
  deleteCollaborator,
  deleteRepo,
  patchRepo,
  getTopics,
  putTopics,
  putCollaborator,
  putSiteAdmin,
};

// Deleted Projects (docs/api/projects-v2.md; githost#885), githost's own routes: GitHub deletes a Project for good.
// - `GET /user/deleted-projects`, `GET /orgs/:org/deleted-projects`: those still restorable, for the owner, or
//   an organization's owners.
// - `POST /deleted-projects/:id/restore`: one back as it was. By the list's id.
// - `POST /{orgs,users}/:owner/projectsV2/:number/restore` (projects-ops.ts): the same by the number it keeps,
//   for an admin who isn't the owner and has no list of it.
// - `DELETE /deleted-projects/:id`: gone for good, by a person who is its admin.
// The Project decides who may, on the caller's own seal: 404 for whoever isn't its admin.
import * as ProjectsClient from "@githost/repo/projects-client";
import * as Deleted from "@githost/rest/deleted";
import { idOf, lister } from "./deleted-repos-ops.ts";
import { projectAccess, projectShape } from "./projects-ops.ts";
import { WRITE_METER, callerOf, originOf, type RestCall } from "./rest-ops.ts";
import { json, pageQueryOf, pageResponse } from "./rest-http.ts";

/** What restoring one, or deleting one for good, takes beyond the caller: the Project (1). */
const ONE = 1;

/** @route GET /api/v3/user/deleted-projects */
async function getUserDeletedProjects(call: RestCall): Promise<Response> {
  const deps = await lister(call, "Projects");
  const page = await Deleted.viewerDeletedProjects(deps, pageQueryOf(call.url));
  return pageResponse(deps.origin, call.url, page);
}

/** @route GET /api/v3/orgs/:org/deleted-projects */
async function getOrgDeletedProjects(
  call: RestCall,
  org: string,
): Promise<Response> {
  const deps = await lister(call, "Projects");
  const page = await Deleted.listDeletedProjects(
    deps,
    org,
    pageQueryOf(call.url),
  );
  return pageResponse(deps.origin, call.url, page);
}

/** @route POST /api/v3/deleted-projects/:id/restore */
async function postRestore(call: RestCall, id: string): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  const back = await ProjectsClient.restore(
    projectAccess(call, caller),
    idOf(id),
  );
  return json(projectShape(originOf(call.env, call.url), back));
}

/** @route DELETE /api/v3/deleted-projects/:id */
async function deleteForGood(call: RestCall, id: string): Promise<Response> {
  const caller = await callerOf(call, WRITE_METER);
  await ProjectsClient.endDeleted(projectAccess(call, caller), idOf(id));
  return new Response(null, { status: 204 });
}

export {
  ONE,
  deleteForGood,
  getOrgDeletedProjects,
  getUserDeletedProjects,
  postRestore,
};

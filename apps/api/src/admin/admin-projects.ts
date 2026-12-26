// A Project for its instance's administrators:
// - `POST /api/admin/projects/{id}/retell` → 202 `{telling: true}`: the directory's lists are told the whole of it
//   again, as it stands, by its alarm. For a fact an upgrade added to them, and for one they've lost.
// - `GET /api/admin/projects/{id}/retell` → 200 `{telling}`: false once they have it.
//
// By id, which names one Project whatever its owner is called now. A site administrator's (site-admin.ts), who learns
// nothing here of what a Project holds.
import { statusOf } from "@githost/lib/domain-fetch";
import { HttpError } from "@githost/lib/http-error";
import * as ProjectsClient from "@githost/repo/projects-client";
import { serviceClaim } from "../claims/service-claims.ts";
import { siteAdmin, type AdminCall } from "./admin-ops.ts";

const notFound = (): never => {
  throw new HttpError({
    status: 404,
    type: "not-found",
    message: "Project not found",
  });
};

async function told(
  call: AdminCall,
  project: string,
  method: "GET" | "POST",
): Promise<Response> {
  const who = await siteAdmin(call);
  if (!/^[1-9]\d{0,14}$/.test(project)) return notFound();
  const token = await serviceClaim(
    call.env.SERVICE_KEYS,
    {
      callee: "repo",
      purpose: "retell",
      acting: { kind: "for", id: who.caller.principal.id },
      rid: who.req.rid,
    },
    who.req.now,
  );
  try {
    return Response.json(
      await ProjectsClient.retell(
        { ProjectDomain: call.env.ProjectDomain, token },
        Number(project),
        method,
      ),
      { status: method === "POST" ? 202 : 200 },
    );
  } catch (error) {
    if (statusOf(error) === 404) return notFound();
    throw error;
  }
}

/**
 * @route POST /api/admin/projects/:project_id/retell
 */
const postRetell = (call: AdminCall, project: string): Promise<Response> =>
  told(call, project, "POST");

/**
 * @route GET /api/admin/projects/:project_id/retell
 */
const getRetell = (call: AdminCall, project: string): Promise<Response> =>
  told(call, project, "GET");

export { getRetell, postRetell };

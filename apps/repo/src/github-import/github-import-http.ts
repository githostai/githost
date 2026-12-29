// Repo's `/github-import` (github-import-routes.ts). Anyone who may read the issues and the pull requests may see where they came
// from and what didn't come, which names pull requests by their titles; who administers the repository starts and stops it, and an
// agent does in one it made itself.
import { HttpError } from "@githost/lib/http-error";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf } from "../issues/issues-http.ts";
import { allows, can } from "../repo/can.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import { readObject } from "../tenant/tenant-parse.ts";
import * as GithubImportOps from "./github-import-ops.ts";
import { GITHUB_IMPORT_ROUTES } from "./github-import-routes.ts";

async function routeGithubImport(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route } = matchRoute(
    GITHUB_IMPORT_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const { context } = access;
  if (route.path === "/github-import/door") {
    const { jobId } = await readObject(request);
    if (typeof jobId !== "string")
      throw new HttpError({ status: 400, type: "contract", message: "jobId" });
    return json(await GithubImportOps.door(access, jobId));
  }
  if (route.method === "GET") {
    await allows(access, "issues:read");
    await allows(access, "pulls:read");
    return json(await GithubImportOps.viewNow(context));
  }
  const { claims } = access;
  const caller =
    claims?.kind === "user" || claims?.kind === "agent" ? claims.id : null;
  const { subject, act } = await can(
    access,
    GithubImportOps.permissionToCopy(context.entity, caller),
    { arrives: true },
  );
  if (route.method === "DELETE")
    return json(await GithubImportOps.stop(context));
  if (subject.accountId === null)
    throw new HttpError({
      status: 403,
      type: "forbidden",
      message: "An import is started by someone with an account",
    });
  const body = await readObject(request);
  return json(
    await GithubImportOps.start(context, act, {
      repository: body["repository"],
      token: body["token"],
    }),
    202,
  );
}

export { routeGithubImport };

// The start form's roles as a goal or a repository is typed, same origin: `GET
// /-/read/roles?repo=owner/name` answers lib/roles.ts's RolesHere, or 404 for a repository that isn't
// there or the viewer can't read, alike. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 2 (lib/account/roles.ts rolesIn).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { rolesIn } from "../../../lib/account/roles";
import { repoTyped } from "../../../lib/roles";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const repo = repoTyped(url.searchParams.get("repo") ?? "");
  if (repo === null)
    return json(400, { message: "repo is a repository, owner/name" });
  try {
    const here = await rolesIn(locals.services, repo);
    return here === null
      ? json(404, { message: `There's no repository ${repo} you can read.` })
      : json(200, here);
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};

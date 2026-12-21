// An agent's page asks this about the branch it last pushed to, same origin:
// `GET /-/read/where?repo=<owner/name>&branch=<name>` answers {base, ahead, capped, pull}
// (lib/account/work-where.ts BranchAhead), and the page's line says it (components/agents/WorkWhere.astro).
// It's a read of its own so a comparison that takes a while never holds up the page.
//
// A branch that's gone, a repository the viewer can't read and a comparison too large to make all
// answer an error, and the line stands without it; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 3 (the comparison, the repository, the branch's open pull request).
import type { APIRoute } from "astro";
import { ApiError } from "../../../lib/api";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const repo = url.searchParams.get("repo") ?? "";
  const branch = url.searchParams.get("branch") ?? "";
  if (repo === "" || branch === "")
    return json(400, { message: "repo and branch are required" });
  try {
    return json(200, await (await locals.services.code()).ahead(repo, branch));
  } catch (e) {
    if (e instanceof ApiError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};

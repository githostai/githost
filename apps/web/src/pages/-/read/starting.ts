// A new repository's page asks this while its template's files are on their way, same origin:
// `GET /-/read/starting?repo=<owner/name>` answers {state}: "copying", "failed", or null once they're
// there, it was started empty, or the reader may not know (components/repo/RepoStarting.astro).
//
// A repository the viewer can't read answers 404; signed out, 401 (the middleware).
//
// Bounds, in subrequests: 2 (the directory, the repository).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { readRepo } from "../../../lib/repo/read";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const GET: APIRoute = async ({ url, locals }) => {
  const name = url.searchParams.get("repo") ?? "";
  if (name === "") return json(400, { message: "repo is required" });
  try {
    const repo = await readRepo(locals.services, name);
    return json(200, {
      state: repo.moved ? null : (repo.view.starting?.state ?? null),
    });
  } catch (e) {
    if (e instanceof HttpError && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};

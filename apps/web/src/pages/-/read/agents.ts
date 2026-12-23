// The agents a box offers where a page asks for one who can work in a repository, same origin:
// `GET /-/read/agents?repo=<owner/name>&text=<typed>` answers {people} as people.ts does, at most ten, by name.
// Nothing typed answers the first of them. A repository this viewer can't see has none. Signed out, 401 (the
// middleware).
//
// Bounds, in subrequests: 3 (lib/people-box/agents-here.ts).
import type { APIRoute } from "astro";
import { typedLogin } from "../../../lib/people-box/login-text";
import { agentsHere } from "../../../lib/people-box/agents-here";
import { answered } from "../../../lib/people-box/people-read";

export const GET: APIRoute = ({ url, locals }) => {
  const text = url.searchParams.get("text") ?? "";
  const typed = text.trim() === "" ? "" : typedLogin(text);
  const repo = url.searchParams.get("repo") ?? "";
  return answered(async () => ({
    people:
      typed === undefined || !/^[^/]+\/[^/]+$/.test(repo)
        ? []
        : await agentsHere(locals.services, repo, typed),
  }));
};

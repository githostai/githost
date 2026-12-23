// The agents a box offers where a page asks for one, same origin: `GET /-/read/agents?repo=<owner/name>&text=<typed>`
// answers {people} as people.ts does, those who can work in the repository (with `readers=1`, whoever has any access
// to it), and `?of=<owner>` that account's own. At most ten, by name; nothing typed answers the first of them. A
// repository this viewer can't see has none. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 3 (lib/people-box/agents-here.ts).
import type { APIRoute } from "astro";
import {
  typedLogin,
  type AgentsFrom,
} from "../../../lib/people-box/login-text";
import { agentsHere } from "../../../lib/people-box/agents-here";
import { answered } from "../../../lib/people-box/people-read";

/** Where the agents asked for are; undefined for an address that names nowhere. */
function fromOf(q: URLSearchParams): AgentsFrom | undefined {
  const of = q.get("of") ?? "";
  if (/^[^/]+$/.test(of)) return { of };
  const repo = q.get("repo") ?? "";
  return /^[^/]+\/[^/]+$/.test(repo)
    ? { in: repo, readers: q.get("readers") === "1" }
    : undefined;
}

export const GET: APIRoute = ({ url, locals }) => {
  const text = url.searchParams.get("text") ?? "";
  const typed = text.trim() === "" ? "" : typedLogin(text);
  const from = fromOf(url.searchParams);
  return answered(async () => ({
    people:
      typed === undefined || from === undefined
        ? []
        : await agentsHere(locals.services, from, typed),
  }));
};

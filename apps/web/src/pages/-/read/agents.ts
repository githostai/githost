// The agents a box offers where a page asks for one, same origin: `GET /-/read/agents?repo=<owner/name>&text=<typed>`
// answers {people} as people.ts does, those who can work in the repository (with `readers=1`, whoever has any access
// to it; with `people=1`, the people who have some too, for the name after a comment's @, and the viewer never), and `?of=<owner>` that account's own. At most ten, by name; nothing typed answers the first of them, and in a repository any that `near` names
// (logins, with commas) come first. A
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
    ? {
        in: repo,
        readers: q.get("readers") === "1",
        people: q.get("people") === "1",
      }
    : undefined;
}

/** The most logins `near` may put first. */
const NEAR_MOST = 20;

export const GET: APIRoute = ({ url, locals }) => {
  const text = url.searchParams.get("text") ?? "";
  const typed = text.trim() === "" ? "" : typedLogin(text);
  const from = fromOf(url.searchParams);
  const near = (url.searchParams.get("near") ?? "")
    .split(",")
    .slice(0, NEAR_MOST)
    .filter((l) => l !== "");
  return answered(async () => {
    const people =
      typed === undefined || from === undefined
        ? []
        : await agentsHere(locals.services, from, typed, near);
    return { people: people.filter((p) => p.login !== locals.me?.name) };
  });
};

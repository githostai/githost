// The agents a box offers where a page asks for one, same origin: `GET /-/read/agents?repo=<owner/name>&text=<typed>`
// answers {people} as people.ts does, and in a repository {more}, whether more were found than are answered: those who can work in the repository (with `readers=1`, whoever has any access
// to it; with `people=1`, the people who have some too, for the name after a comment's @, and the viewer never), and `?of=<owner>` that account's own. At most ten, by name; nothing typed answers the first of them, and in a repository any that `near` names
// (logins, with commas) come first. With `asked=1`, for a list of who can be assigned or asked to review
// (lib/people-box/choices.ts): each says what it was asked for, `text` may be words of that, and people answer too, the viewer among them, as many as such a list shows. A
// repository this viewer can't see has none. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 4, or with `people=1` or `asked=1` 8 (lib/people-box/agents-here.ts).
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
        asked: q.get("asked") === "1",
        every: q.get("asked") === "1",
      }
    : undefined;
}

/** As much as is looked for among what agents were asked for. */
const WORDS_MOST = 100;
/** The most logins `near` may put first. */
const NEAR_MOST = 20;

export const GET: APIRoute = ({ url, locals }) => {
  const text = url.searchParams.get("text") ?? "";
  const from = fromOf(url.searchParams);
  const typed =
    text.trim() === ""
      ? ""
      : from !== undefined && "in" in from && from.asked === true
        ? text.trim().replace(/^@/, "").toLowerCase().slice(0, WORDS_MOST)
        : typedLogin(text);
  const near = (url.searchParams.get("near") ?? "")
    .split(",")
    .slice(0, NEAR_MOST)
    .filter((l) => l !== "");
  // Nobody writes to themselves with an @, but people do assign themselves.
  const except =
    url.searchParams.get("asked") === "1" ? undefined : locals.me?.name;
  return answered(async () =>
    typed === undefined || from === undefined
      ? { people: [] }
      : agentsHere(locals.services, from, typed, near, except),
  );
};

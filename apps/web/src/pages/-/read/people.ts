// Whom a login box suggests as it's typed in, same origin: `GET /-/read/people?text=<typed>&org=<id>`
// answers {people} (lib/people-box/suggest-people.ts), at most ten: the organization's members first, where
// the page is an organization's and the viewer may see them. Fewer than two letters, or text no login
// starts with, answers nobody. Part of an agent's name (`harbor/sc`) finds it for whoever may read its owner's
// list; anybody else types the whole of it. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 3 (lib/people-box/suggest-people.ts).
import type { APIRoute } from "astro";
import { suggests, typedLogin } from "../../../lib/people-box/login-text";
import { suggestPeople } from "../../../lib/people-box/suggest-people";
import { answered, orgOf } from "../../../lib/people-box/people-read";

export const GET: APIRoute = ({ url, locals }) => {
  const typed = typedLogin(url.searchParams.get("text") ?? "");
  return answered(async () => ({
    people:
      typed === undefined || !suggests(typed)
        ? []
        : await suggestPeople(locals.services, typed, orgOf(url)),
  }));
};

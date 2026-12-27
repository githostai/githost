// Where Home leads somebody whose agent says its goal is done (lib/account/to-answer.ts, githost#1142): looked up as
// it's pressed, since looking for every agent that waits would cost Home a call for each. Two calls.
import type { APIRoute } from "astro";
import { whereAnswered } from "../../../lib/account/to-answer";
import { loginParam } from "../../../lib/format";

export const GET: APIRoute = async ({ params, locals, url }) =>
  new Response(null, {
    status: 302,
    headers: {
      location: await whereAnswered(
        locals.services,
        loginParam(params.name),
        url.origin,
      ),
      "cache-control": "private, no-store",
    },
  });

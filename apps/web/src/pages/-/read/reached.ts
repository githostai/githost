// A conversation's page posts this, same origin, as it goes out of view (components/collab/LeftOff.astro):
// `POST /-/read/reached` with `{"repoId", "number", "at": <the latest entry the viewer got to, ms>}` keeps their
// place, which the page reads the next time to say what's new since. It only moves forward. 204; signed out, 401
// (the middleware).
//
// It touches only the viewer's own Inbox, so a repository they can't read costs them a marker about nothing, and
// nothing is said of it.
//
// Bounds, in subrequests: 1 (the Inbox's mark).
import type { APIRoute } from "astro";
import { reached } from "../../../lib/inbox/read";

const whole = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

export const POST: APIRoute = async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => undefined);
  const { repoId, number, at } = (
    typeof body === "object" && body !== null ? body : {}
  ) as Readonly<Record<string, unknown>>;
  if (!whole(repoId) || !whole(number) || !whole(at))
    return new Response(
      JSON.stringify({
        message: "reached takes {repoId, number, at}, at in ms",
      }),
      {
        status: 400,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    );
  await reached(locals.services, repoId, number, at);
  return new Response(null, { status: 204 });
};

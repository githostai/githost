// The changelog asks this, same origin, as it opens (pages/changelog.astro's script):
// `POST /-/read/changelog` with `{"at": <when the last entry was added, ms>}` answers `{"previous"}`,
// where the reader had read to before (null on a first read), and moves their mark forward to `at`.
// The mark is the Inbox's read marker "changelog" (lib/inbox/read.ts markSeen), which only moves
// forward, so an older copy of the page can't take it back. Signed out, 401 (the middleware).
//
// Bounds, in subrequests: 1 (the Inbox's mark).
import type { APIRoute } from "astro";
import { markSeen } from "../../../lib/inbox/read";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

export const POST: APIRoute = async ({ request, locals }) => {
  const body: unknown = await request.json().catch(() => undefined);
  const at =
    typeof body === "object" && body !== null && "at" in body
      ? body.at
      : undefined;
  if (typeof at !== "number" || !Number.isSafeInteger(at) || at <= 0)
    return json(400, { message: "at is a positive whole number of ms" });
  return json(200, {
    previous: await markSeen(locals.services, "changelog", at),
  });
};

// Mark as unread, on an issue's or a pull request's page (components/collab/SideSubscribe.astro), posts this, same
// origin: `POST /-/read/unread` with `{"thread": <the notification's id>}`, which `/-/read/opened` gave the page,
// makes the viewer's own notification unread again (lib/inbox/read.ts markUnread). Answers `{}`; 404 when the
// viewer has no such notification. Signed out, 401 (the middleware). It's a write, and is metered as one.
//
// Bounds, in subrequests: 1 (the Inbox).
import type { APIRoute } from "astro";
import { markUnread } from "../../../lib/inbox/read";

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
  const thread =
    typeof body === "object" && body !== null && "thread" in body
      ? body.thread
      : undefined;
  if (
    typeof thread !== "number" ||
    !Number.isSafeInteger(thread) ||
    thread <= 0
  )
    return json(400, { message: "unread takes {thread}, a notification's id" });
  await markUnread(locals.services, String(thread));
  return json(200, {});
};

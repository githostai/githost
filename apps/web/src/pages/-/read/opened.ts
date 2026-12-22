// An issue's or a pull request's page posts this, same origin, once it's in view (components/collab/Opened.astro):
// `POST /-/read/opened` with `{"repoId", "type": "Issue" | "PullRequest", "number", "at": <when the page was read, ms>}`
// marks the viewer's own notification about it read, as far as the page showed, and holds pushes about it for
// five minutes (lib/inbox/read.ts opened); with `"leaving": true`, as the page is closed, it holds them no longer.
// Answers `{"unread", "thread"}`: how many are left, and the id of this one's notification, now read, for Mark as
// unread (pages/-/read/unread.ts); each null when there's none, or it isn't known. Signed out, 401 (the middleware).
//
// It touches only the viewer's own Inbox, so a repository they can't read is no more than one they've no notification
// about, and nothing is said of it.
//
// Bounds, in subrequests: 1 (the Inbox).
import type { APIRoute } from "astro";
import { opened, type OpenedSubject } from "../../../lib/inbox/read";

const json = (status: number, body: unknown): Response =>
  new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "no-store",
    },
  });

const whole = (n: unknown): n is number =>
  typeof n === "number" && Number.isSafeInteger(n) && n > 0;

function subjectOf(body: unknown): OpenedSubject | undefined {
  if (typeof body !== "object" || body === null) return undefined;
  const { repoId, type, number, at, leaving } = body as Readonly<
    Record<string, unknown>
  >;
  return whole(repoId) &&
    whole(number) &&
    whole(at) &&
    (type === "Issue" || type === "PullRequest")
    ? { repoId, type, number, at, leaving: leaving === true }
    : undefined;
}

export const POST: APIRoute = async ({ request, locals }) => {
  const subject = subjectOf(await request.json().catch(() => undefined));
  if (subject === undefined)
    return json(400, {
      message: "opened takes {repoId, type, number, at}, at in ms",
    });
  return json(200, await opened(locals.services, subject));
};

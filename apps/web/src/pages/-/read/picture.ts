// A picture an agent looked at, for its conversation (githost#764), same origin:
// `GET /-/read/picture?agent=<owner/name>&session=<id>&picture=<sha-256>` answers its bytes, for whoever may
// read that conversation, auth's own check. 404: it isn't kept, or the conversation was deleted, or the
// viewer can't read it. The bytes behind a name never change, so the viewer's own browser may keep its
// copy for a day, and no shared cache may. `HEAD` says the same with no bytes: the page asks it why one
// didn't load (islands/Transcript.tsx).
//
// Nothing in it can run: its type was read from its bytes when it was stored, and it's served as
// images in comments are (lib/repo/images.ts).
//
// Bounds, in subrequests: 2 (the directory's agent by login, auth's picture).
import { HttpError } from "@githost/lib/http-error";
import type { APIRoute } from "astro";
import { transcriptPicture } from "../../../lib/account/sessions";
import { bodyOf, RAW_CSP } from "../../../lib/code/shape";
import { PICTURE_ID } from "../../../lib/transcript";

const none = (status: number): Response =>
  new Response(null, { status, headers: { "cache-control": "no-store" } });

export const GET: APIRoute = async ({ request, url, locals }) => {
  const agent = url.searchParams.get("agent") ?? "";
  const session = url.searchParams.get("session") ?? "";
  const picture = url.searchParams.get("picture") ?? "";
  if (agent === "" || session === "" || !PICTURE_ID.test(picture))
    return none(400);
  try {
    const kept = await transcriptPicture(
      locals.services,
      agent,
      session,
      picture,
    );
    const length = kept.headers.get("Content-Length");
    const headers: Record<string, string> = {
      "content-type":
        kept.headers.get("Content-Type") ?? "application/octet-stream",
      ...(length === null ? {} : { "content-length": length }),
      "x-content-type-options": "nosniff",
      "content-security-policy": RAW_CSP,
      "cross-origin-resource-policy": "same-origin",
      "cache-control": "private, max-age=86400, immutable",
      vary: "Cookie, Authorization",
    };
    if (request.method === "HEAD") {
      await kept.body?.cancel();
      return new Response(null, { headers });
    }
    return new Response(kept.body === null ? null : bodyOf(kept.body), {
      headers,
    });
  } catch (e) {
    if (!(e instanceof HttpError) || e.status >= 500) throw e;
    // Deleted with its conversation is as gone as one that was never kept.
    return none(e.status === 410 ? 404 : e.status);
  }
};

export const HEAD = GET;

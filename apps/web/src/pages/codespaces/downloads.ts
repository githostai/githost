// One download of what a codespace had that was never pushed (githost#925), `?of=` its id: what the codespaces page
// links. One call: the viewer's own object, which says whether they may and passes the bytes through unread. "404: Not
// Found" for anyone who may not, whichever it was.
import type { APIRoute } from "astro";
import { openSaved } from "../../lib/account/codespace-downloads";
import { download } from "../../lib/code/download";
import { bodyOf } from "../../lib/code/shape";

export const GET: APIRoute = async ({ locals, url }) =>
  download(async () => {
    const zip = await openSaved(
      locals.services,
      Number(url.searchParams.get("of") ?? ""),
    );
    const headers = new Headers({
      "content-type": "application/zip",
      "cache-control": "private, no-store",
    });
    for (const h of ["content-length", "content-disposition"]) {
      const v = zip.headers.get(h);
      if (v !== null) headers.set(h, v);
    }
    return new Response(zip.body === null ? null : bodyOf(zip.body), {
      headers,
    });
  });

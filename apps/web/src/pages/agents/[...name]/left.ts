// One download of what a retired agent's machine couldn't save (githost#780), `?of=` its id: what the agent's
// page links. Two calls: the agent's name (the directory), then its object, which says who may and passes the bytes
// through unread. "404: Not Found" for anyone who may not, whichever it was.
import type { APIRoute } from "astro";
import { openLeft } from "../../../lib/account/left";
import { download } from "../../../lib/code/download";
import { bodyOf } from "../../../lib/code/shape";
import { loginParam } from "../../../lib/format";

export const GET: APIRoute = async ({ params, locals, url }) =>
  download(async () => {
    const login = loginParam(params.name);
    const of = Number(url.searchParams.get("of") ?? "");
    const zip = await openLeft(locals.services, login, of);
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

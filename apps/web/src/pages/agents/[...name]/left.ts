// One download of what a retired agent's machine couldn't save (githost#780), `?of=` its folder: what the agent's
// page links. Two calls: the agent's name (the directory), then its object, which says who may and passes the bytes
// through unread. "404: Not Found" for anyone who may not, whichever it was.
import type { APIRoute } from "astro";
import { NO_REPOSITORY } from "@githost/lib/inbound";
import { openLeft } from "../../../lib/account/left";
import { download } from "../../../lib/code/download";
import { bodyOf } from "../../../lib/code/shape";
import { loginParam } from "../../../lib/format";

/** "scout-site.zip": the agent, and which of its folders. */
function fileName(login: string, folder: string): string {
  const what = folder === NO_REPOSITORY ? "files" : folder;
  return (login.slice(login.indexOf("/") + 1) + "-" + what)
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 100);
}

export const GET: APIRoute = async ({ params, locals, url }) =>
  download(async () => {
    const login = loginParam(params.name);
    const folder = url.searchParams.get("of") ?? "";
    const zip = await openLeft(locals.services, login, folder);
    const headers = new Headers({
      "content-type": "application/zip",
      "cache-control": "private, no-store",
      "content-disposition": `attachment; filename="${fileName(login, folder)}.zip"`,
    });
    const size = zip.headers.get("content-length");
    if (size !== null) headers.set("content-length", size);
    return new Response(zip.body === null ? null : bodyOf(zip.body), {
      headers,
    });
  });

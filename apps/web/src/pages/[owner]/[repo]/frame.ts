import type { APIRoute } from "astro";
import { download } from "../../../lib/code/download";
import {
  asksAsFrame,
  copyResponse,
  pageResponse,
} from "../../../lib/code/page-frame";
import { blobPath, forkPull, repoParam } from "../../../lib/format";
import { isWebPage } from "../../../lib/repo/file-names";

/**
 * An HTML file at `?ref=` and `?path=`, running, for the frame on its page (components/RunningPage.astro) and nothing
 * else: asked for in any other way, it's the file's page. Whoever may read the file may read this. With `?copy`, the
 * empty page its copy is printed from. `?pull=` is raw.ts's, for a commit in a pull request's fork.
 */
export const GET: APIRoute = async ({
  params,
  url,
  locals,
  request,
  redirect,
}) => {
  const path = url.searchParams.get("path") ?? "";
  const asked = url.searchParams.get("ref") ?? "";
  const name = repoParam(params);
  if (!asksAsFrame(request) || !isWebPage(path))
    return redirect(blobPath(name, asked, path), 303);
  if (url.searchParams.has("copy")) return copyResponse();
  const ref = asked === "" ? undefined : asked;
  const code = await locals.services.code();
  return download(async () =>
    pageResponse(await code.raw(name, { ref, path, pull: forkPull(url) })),
  );
};

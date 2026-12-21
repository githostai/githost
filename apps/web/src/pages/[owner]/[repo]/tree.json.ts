import type { APIRoute } from "astro";
import { HttpError } from "@githost/lib/http-error";
import { ApiError } from "../../../lib/api-error";
import { repoParam } from "../../../lib/format";

/** Most entries one folder answers, as the tree page lists; past it, `truncated`. */
const MOST = 1000;

/**
 * One folder of the repository at `?ref=` (the default branch when absent) and `?path=`, for a page that lists
 * files without a machine: a codespace of one's own while it starts (islands/workspace/Starting.tsx). Answers
 * `{entries: [{name, type, size}], truncated}`, where `type` is `file`, `dir` or `link` (a
 * symbolic link, or another repository's commit). A repository the viewer
 * can't read answers as the code read does, as the tree page and `raw` do.
 *
 * Calls: the code read (1), with what it needs to know the viewer; the shell's 2 aren't made.
 */
export const GET: APIRoute = async ({ params, url, locals }) => {
  const json = (status: number, body: unknown): Response =>
    new Response(JSON.stringify(body), {
      status,
      headers: {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
      },
    });
  const asked = url.searchParams.get("ref") ?? "";
  const path = (url.searchParams.get("path") ?? "").replace(/^\/+|\/+$/g, "");
  try {
    const code = await locals.services.code();
    const tree = await code.tree(repoParam(params), {
      ref: asked === "" ? undefined : asked,
      path: path === "" ? undefined : path,
      limit: MOST,
    });
    return json(200, {
      entries: tree.entries.map((e) => ({
        name: e.name,
        type:
          e.type === "tree"
            ? "dir"
            : e.type === "commit" || e.mode === "120000"
              ? "link"
              : "file",
        size: e.size ?? 0,
      })),
      truncated: tree.truncated === true,
    });
  } catch (e) {
    if ((e instanceof HttpError || e instanceof ApiError) && e.status < 500)
      return json(e.status, { message: e.message });
    throw e;
  }
};

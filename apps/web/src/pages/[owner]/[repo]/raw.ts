import type { APIRoute } from "astro";
import { download } from "../../../lib/code/download";
import { repoParam } from "../../../lib/format";

/**
 * A file's raw bytes at `?ref=` (the default branch when absent) and `?path=`, streamed as nothing
 * that can run (lib/code/shape.ts rawHeaders): what the file page's Raw and a README's images link.
 * A file kept in Git LFS is the file itself; `?pointer=1` is the pointer git holds.
 * `?pull=` names the pull request the commit came with, as a commit's page does, for one in a fork: read
 * only with a commit's whole id, which is what the pages link.
 */
export const GET: APIRoute = async ({ params, url, locals }) => {
  const path = url.searchParams.get("path") ?? "";
  const asked = url.searchParams.get("ref") ?? "";
  const ref = asked === "" ? undefined : asked;
  const pull = url.searchParams.get("pull") ?? "";
  const from =
    /^[0-9a-f]{40}$/.test(asked) && /^[1-9]\d{0,8}$/.test(pull)
      ? Number(pull)
      : undefined;
  const code = await locals.services.code();
  const pointer = url.searchParams.get("pointer") === "1";
  return download(() =>
    code.raw(repoParam(params), { ref, path, pull: from, pointer }),
  );
};

import type { APIRoute } from "astro";
import * as ReleasesClient from "@githost/repo/releases-client";
import { answerFile } from "../../../../lib/repo/release-files";

/**
 * A file begun on a release, from its form: `?release=<id>&name=&type=&bytes=` answers
 * `{id, partSize}`, and the script sends the file in parts of `partSize` (assets/[id].ts). A writer's.
 *
 * Calls: the repository (2), then Repo's begin (1).
 */
export const POST: APIRoute = (ctx) => {
  const q = ctx.url.searchParams;
  const type = q.get("type") ?? "";
  return answerFile(ctx, "repo begin asset", async (access, repoId) => {
    const begun = await ReleasesClient.beginAsset(
      access,
      repoId,
      Number(q.get("release")),
      {
        name: q.get("name") ?? "",
        // A browser that doesn't know a file's type gives it none.
        contentType: type === "" ? "application/octet-stream" : type,
        bytes: Number(q.get("bytes")),
      },
    );
    return { id: begun.asset.assetId, partSize: begun.partSize };
  });
};

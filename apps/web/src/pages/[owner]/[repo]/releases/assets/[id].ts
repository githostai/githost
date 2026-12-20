import type { APIRoute } from "astro";
import type * as Releases from "@githost/repo/releases";
import * as ReleasesClient from "@githost/repo/releases-client";
import { uploadAssetPart } from "@githost/repo/releases-service-client";
import { answerFile, said } from "../../../../../lib/repo/release-files";

/**
 * A file being sent to a release, begun at releases/assets.ts. Each is the uploader's own.
 *
 * Calls: the repository (2), then one.
 */

/** `?part=<n>`, the body its bytes, streamed through RepoService to storage: `{partNumber, etag}`. */
export const PUT: APIRoute = (ctx) => {
  const length = ctx.request.headers.get("Content-Length");
  const { body } = ctx.request;
  if (length === null || !/^\d{1,9}$/.test(length) || body === null)
    return said(411, "its size didn't come with it.");
  return answerFile(ctx, "repo upload asset part", (access, repoId) =>
    uploadAssetPart(
      access,
      repoId,
      Number(ctx.params.id),
      Number(ctx.url.searchParams.get("part")),
      Number(length),
      body,
    ),
  );
};

/** `{parts, as?}`, what each part answered: the file whole, and on the release, replacing the one named `as`. */
export const POST: APIRoute = async (ctx) => {
  const sent = (await ctx.request.json().catch(() => undefined)) as
    | Releases.AssetParts
    | undefined;
  if (!Array.isArray(sent?.parts)) return said(400, "its parts were lost.");
  return answerFile(ctx, "repo complete asset", async (access, repoId) => {
    await ReleasesClient.completeAssetParts(
      access,
      repoId,
      Number(ctx.params.id),
      { parts: sent.parts, as: sent.as },
    );
  });
};

/** One that failed or was given up, so its name is free at once. */
export const DELETE: APIRoute = (ctx) =>
  answerFile(ctx, "repo delete asset", (access, repoId) =>
    ReleasesClient.deleteAsset(access, repoId, Number(ctx.params.id)),
  );

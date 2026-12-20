import type { APIRoute } from "astro";
import { download } from "../../../../lib/code/download";
import { repoParam } from "../../../../lib/format";
import { deleteFrom, imageOrMissing } from "../../../../lib/repo/images";

/**
 * An image in what someone wrote here (githost/githost#482), for whoever may read the repository's
 * conversation, with their cookie or a token. Anyone else gets exactly what a missing image gets:
 * a 404 drawn as the "Image unavailable" box (missingImage).
 *
 * Calls: the repository (2), then RepoService's stream (1).
 */
export const GET: APIRoute = ({ params, request, locals }) =>
  download(() =>
    imageOrMissing(
      locals.services,
      repoParam(params),
      params.id ?? "",
      request.headers.get("if-none-match"),
    ),
  );

/**
 * The image deleted for good, by its uploader or someone who may triage here: 204, or `{message}`.
 *
 * Calls: the repository (2), then the repository's object (1).
 */
export const DELETE: APIRoute = ({ params, locals }) =>
  deleteFrom(locals.services, repoParam(params), params.id ?? "");

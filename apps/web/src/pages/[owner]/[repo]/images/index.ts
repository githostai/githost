import type { APIRoute } from "astro";
import { repoParam } from "../../../../lib/format";
import { uploadFrom } from "../../../../lib/repo/images";

/**
 * An image put into what someone is writing here (githost/githost#482): `?alt=` the sentence on
 * what it shows, the body its bytes with a Content-Length, at most 10 MiB. 201
 * `{id, url, markdown, bytes, type}`; a refusal is `{message}`. Whoever may comment here may upload.
 *
 * Calls: the repository (2), then RepoService's stream (1).
 */
export const POST: APIRoute = ({ params, url, request, locals }) =>
  uploadFrom(
    locals.services,
    repoParam(params),
    url.origin,
    request,
    url.searchParams.get("alt") ?? "",
  );

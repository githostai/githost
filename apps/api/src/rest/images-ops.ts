// REST's images (githost/githost#482): the upload a client or an agent sends before (or instead of
// through MCP) writing a body that shows the image. GitHub has no API for this, so the route is
// githost's own: `POST /api/v3/repos/:owner/:repo/images`, the body the image's bytes. The image is
// then read at its address, `<origin>/<owner>/<repo>/images/<id>`, with the same token, and taken
// back with `DELETE /api/v3/repos/:owner/:repo/images/:id`.
import { HttpError } from "@githost/lib/http-error";
import { repoNamed } from "@githost/rest/pulls";
import * as ImagesClient from "@githost/repo/images-client";
import { uploadImage } from "@githost/repo/images-service-client";
import { credentialed } from "@githost/rest/names";
import { depsOf, type RestCall, WRITE_METER } from "./rest-ops.ts";
import { json } from "./rest-http.ts";
import { streamToken } from "./releases-ops.ts";

/** What a body without a description says in its place, so the gap reads as one. */
const NO_ALT = "Describe this image";

/** `![alt](url)`, the alt on one line with Markdown's brackets and backslashes escaped. */
function imageMarkdown(alt: string, url: string): string {
  const said = alt.replace(/\s+/g, " ").trim();
  const text = (said === "" ? NO_ALT : said).replace(
    /[\\[\]]/g,
    (c) => "\\" + c,
  );
  return "![" + text + "](" + url + ")";
}

/**
 * @route POST /api/v3/repos/:owner/:repo/images
 *
 * An image for what the caller writes here: `?alt=` the sentence on what it shows, the body its
 * bytes with a Content-Length (411 without), at most 10 MiB. Whoever may comment here may upload.
 * 201 `{id, url, markdown, bytes, content_type}`; 413 past 10 MiB, 415 not a PNG, JPEG, GIF or WebP
 * by its first bytes, 429 past the caller's daily cap here.
 */
async function postImage(
  call: RestCall,
  owner: string,
  name: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const length = call.request.headers.get("content-length");
  const body = call.request.body;
  if (length === null || !/^\d{1,13}$/.test(length) || body === null)
    throw new HttpError({
      status: 411,
      type: "length-required",
      message: "Content-Length is required",
    });
  const d = await repoNamed(deps, owner, name);
  const image = await uploadImage(
    { RepoService: call.env.RepoService, token: await streamToken(call, deps) },
    d.id,
    Number(length),
    body,
  );
  const url =
    deps.origin + "/" + d.owner + "/" + d.name + "/images/" + image.imageId;
  return json(
    {
      id: image.imageId,
      url,
      markdown: imageMarkdown(call.url.searchParams.get("alt") ?? "", url),
      bytes: image.bytes,
      content_type: image.type,
    },
    201,
  );
}

/**
 * @route DELETE /api/v3/repos/:owner/:repo/images/:id
 *
 * The image gone for good: 204. Its uploader, or whoever may triage here, with a token that may
 * comment; 403 for another, 404 for no such image or one already deleted.
 */
async function deleteImage(
  call: RestCall,
  owner: string,
  name: string,
  imageId: string,
): Promise<Response> {
  const deps = await depsOf(call, WRITE_METER);
  credentialed(deps);
  const d = await repoNamed(deps, owner, name);
  await ImagesClient.deleteImage(deps.collab, d.id, imageId);
  return new Response(null, { status: 204 });
}

export { deleteImage, postImage };

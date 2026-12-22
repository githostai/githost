// The images aspect's handlers: every route of IMAGES_ROUTES, matched within its own table.
// RepoService's routes take only its own claim, S(repo, "images"): on the caller's seal for the
// reserve and the download, so can() decides as for the caller; for the uploader's id for the
// complete and the abort, which come after the upload, when that seal may have expired.
import { HttpError } from "@githost/lib/http-error";
import { isImageType } from "@githost/lib/image-type";
import type { Routing } from "@githost/lib/routing";
import type { Env } from "../cloudflare.ts";
import { json, openedOf, readBody } from "../issues/issues-http.ts";
import * as Parse from "../issues/issues-parse.ts";
import type * as Repo from "../repo/repo.ts";
import { matchRoute, requireAccepted } from "../route-guard.ts";
import type * as Images from "./images.ts";
import { isImageId } from "./images.ts";
import * as ImagesOps from "./images-ops.ts";
import { IMAGE_PATH, IMAGES_ROUTES } from "./images-routes.ts";

/** The path's image id: one that isn't an image id's shape answers as a missing image. */
function imageIdOf(params: Readonly<Record<string, string>>): string {
  const id = Parse.param(params, "imageId");
  if (!isImageId(id))
    throw new HttpError({
      status: 404,
      type: "not-found",
      message: "Image not found",
    });
  return id;
}

const bytesOf = (v: unknown): number =>
  typeof v === "number" ? v : Parse.contract("bytes must be a number");

function parseReserve(body: unknown): Images.Reserve {
  const b = Parse.record(body);
  const type = Parse.str(b["type"], "type");
  return {
    type: isImageType(type)
      ? type
      : Parse.contract("type must be an image's type"),
    bytes: bytesOf(b["bytes"]),
  };
}

function parseDeletable(body: unknown): string[] {
  const ids = Parse.record(body)["ids"];
  if (!Array.isArray(ids))
    return Parse.contract("ids must be a list of image ids");
  return ids.map((id: unknown) =>
    typeof id === "string" && isImageId(id)
      ? id
      : Parse.contract("ids must be a list of image ids"),
  );
}

function parseComplete(body: unknown): Images.Complete {
  return { bytes: bytesOf(Parse.record(body)["bytes"]) };
}

/** The uploader RepoService's complete or abort claim is for: its `for` id. */
function uploaderOf(access: Repo.ContextAccess): Repo.AccountId {
  const c = access.claims;
  if (c?.kind === "service" && c.acting.kind === "for") return c.acting.id;
  throw new HttpError({
    status: 401,
    type: "unauthenticated",
    message: "a complete is RepoService's, for the uploader",
  });
}

async function routeImages(
  access: Repo.ContextAccess,
  routing: Routing<Env>,
): Promise<Response> {
  const { request, url } = routing;
  const { route, params } = matchRoute(
    IMAGES_ROUTES,
    request.method,
    url.pathname,
  );
  requireAccepted(route, openedOf(access));
  const now = Date.now();
  const imageId = (): string => imageIdOf(params);
  switch (route.method + " " + route.path) {
    case "POST /images/reserve":
      return json(
        await ImagesOps.reserveImage(
          access,
          parseReserve(await readBody(request)),
          now,
        ),
        201,
      );
    case "POST " + IMAGE_PATH + "/complete":
      return json(
        ImagesOps.completeImage(
          access,
          imageId(),
          parseComplete(await readBody(request)),
          uploaderOf(access),
          now,
        ),
      );
    case "POST " + IMAGE_PATH + "/abort":
      ImagesOps.abortImage(access, imageId(), uploaderOf(access), now);
      return new Response(null, { status: 204 });
    case "POST " + IMAGE_PATH + "/download":
      return json(await ImagesOps.downloadImage(access, imageId()));
    case "POST /images/deletable":
      return json({
        ids: await ImagesOps.deletableImages(
          access,
          parseDeletable(await readBody(request)),
        ),
      });
    case "DELETE " + IMAGE_PATH:
      await ImagesOps.deleteImage(access, imageId(), now);
      return new Response(null, { status: 204 });
    default:
      throw new HttpError({
        status: 501,
        type: "not-implemented",
        message: route.method + " " + route.path + " has no handler",
      });
  }
}

export { imageIdOf, routeImages };

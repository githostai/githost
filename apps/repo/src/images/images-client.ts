// The images aspect's typed client (backend-client): one function per route in images-routes.ts,
// each one call to the repository's object `r<repoId>`. The reserve, complete, abort and download
// are RepoService's alone (S(repo, "images")); an image's bytes go through images-service-client's
// uploadImage and downloadImage.
import { pathSegment as seg } from "../client-url.ts";
import { callRepo, type CollabAccess } from "../issues/issues-client.ts";
import type * as Images from "./images.ts";

const imagePath = (imageId: string): string => "/images/" + seg(imageId);

/** `POST /images/reserve` (RepoService, on the caller's seal): a new `uploading` image and its key. */
async function reserveImage(
  access: CollabAccess,
  repoId: number,
  reserve: Images.Reserve,
): Promise<Images.Reserved> {
  return (
    await callRepo(access, repoId, "POST", "/images/reserve", reserve)
  ).json<Images.Reserved>();
}

/** `POST /images/:id/complete` (RepoService, for the uploader): the image `uploaded`. */
async function completeImage(
  access: CollabAccess,
  repoId: number,
  imageId: string,
  complete: Images.Complete,
): Promise<Images.Val> {
  return (
    await callRepo(
      access,
      repoId,
      "POST",
      imagePath(imageId) + "/complete",
      complete,
    )
  ).json<Images.Val>();
}

/** `POST /images/:id/abort` (RepoService, for the uploader): a failed upload removed. */
async function abortImage(
  access: CollabAccess,
  repoId: number,
  imageId: string,
): Promise<void> {
  await callRepo(access, repoId, "POST", imagePath(imageId) + "/abort");
}

/** `POST /images/:id/download` (RepoService, on the caller's seal): checked, and where its bytes are. */
async function startDownload(
  access: CollabAccess,
  repoId: number,
  imageId: string,
): Promise<Images.Download> {
  return (
    await callRepo(access, repoId, "POST", imagePath(imageId) + "/download", {})
  ).json<Images.Download>();
}

/** `DELETE /images/:id`: the image gone for good (its uploader, or triage). */
async function deleteImage(
  access: CollabAccess,
  repoId: number,
  imageId: string,
): Promise<void> {
  await callRepo(access, repoId, "DELETE", imagePath(imageId));
}

/** `POST /images/deletable`: which of `ids` (at most 100) the caller may delete. */
async function deletableImages(
  access: CollabAccess,
  repoId: number,
  ids: readonly string[],
): Promise<string[]> {
  return (
    await (
      await callRepo(access, repoId, "POST", "/images/deletable", { ids })
    ).json<{ ids: string[] }>()
  ).ids;
}

export {
  reserveImage,
  completeImage,
  abortImage,
  startDownload,
  deleteImage,
  deletableImages,
};

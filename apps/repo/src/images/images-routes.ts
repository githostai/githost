// The images aspect's routes: within the repository's object `r<repoId>` (IMAGES_ROUTES), and
// RepoService's two streams (IMAGES_SERVICE_ROUTES), which carry an image's bytes between the caller
// and R2 so they never pass through the object.
//
// Bounds: the reserve makes 2 calls (can()'s Tenant call and the storage plan's reserve); the
// download, the delete and the deletable ask 1 (can()'s); the complete and the abort none. The upload is 3 calls (the
// object's reserve, R2's put, the object's complete); the download 2 (the object, R2's get).
import {
  FRONTS,
  job,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

/** A front (api, mcp, web) calling for the caller on its seal: S(front, "collab"). */
const COLLAB = service(FRONTS, "collab");

/** RepoService calling its own object on the caller's behalf: S(repo, "images"). */
const IMAGES = service(["repo"], "images");

const callers = [principal, job, COLLAB];

/** An image's id in a path: a lowercase UUID, its shape checked by the handler (isImageId). */
const ID = ":imageId";

/** An image's path within the object, which its routes' handlers match by. */
const IMAGE_PATH = "/images/" + ID;

const IMAGES_ROUTES: readonly Route[] = [
  {
    aspect: "images",
    method: "POST",
    path: "/images/reserve",
    accepts: [IMAGES],
    subrequests: 2,
    summary:
      "RepoService only, on the caller's seal: {type, bytes} → 201 {image, key}, the image `uploading` and `key` its R2 key (issues:write or pulls:write). 422 bytes outside 1 byte to 10 MiB or a type that isn't PNG, JPEG, GIF or WebP; 429 past 100 of the caller's in a day here. Someone with write access counts to the owner's storage plan (its refusal past it); anyone else to the repository's 256 MiB allowance for outside images (403 over-limit past it), never the plan.",
    // The uploader's recent uploads (at most 100 index entries, read twice), the allowance's row
    // (read twice, written once), the insert with its index entry, and the messages it queues.
    rows: { read: 206, written: 8 },
  },
  {
    aspect: "images",
    method: "POST",
    path: IMAGE_PATH + "/complete",
    accepts: [IMAGES],
    subrequests: 0,
    summary:
      "RepoService only, for the uploader: {bytes} → Image.Val `uploaded`. 422 when the bytes aren't those reserved.",
    rows: { read: 2, written: 2 },
  },
  {
    aspect: "images",
    method: "POST",
    path: IMAGE_PATH + "/abort",
    accepts: [IMAGES],
    subrequests: 0,
    summary:
      "RepoService only, for the uploader: an upload that failed, removed at once (its bytes uncounted and deleted by the queue): 204. An uploaded image is left alone.",
    // The image's row, and its removal: the row marked gone, and the settle, the delete and the
    // forget it queues, or the allowance's row in the settle's place.
    rows: { read: 3, written: 8 },
  },
  {
    aspect: "images",
    method: "POST",
    path: IMAGE_PATH + "/download",
    accepts: [IMAGES],
    subrequests: 1,
    summary:
      "RepoService only, on the caller's seal: issues:read or pulls:read → {key, type, bytes}. 404 for no such uploaded image and for every refusal alike.",
    rows: { read: 1, written: 0 },
  },
  {
    aspect: "images",
    method: "POST",
    path: "/images/deletable",
    accepts: callers,
    subrequests: 1,
    summary:
      "{ids} (at most 100 image ids) → {ids}: those the caller may delete, their own or, with triage, every one here; none for a caller who can read but not comment. Ids not here, or gone, aren't answered. 422 past 100.",
    // Each id's row, by its key.
    rows: { read: 100, written: 0 },
  },
  {
    aspect: "images",
    method: "DELETE",
    path: IMAGE_PATH,
    accepts: callers,
    subrequests: 1,
    summary:
      "Delete an image for good (its uploader, or triage; with issues:write or pulls:write): 204. Its bytes are uncounted and deleted from R2 after, by the queue, and every page showing it answers as missing.",
    // As the abort's.
    rows: { read: 3, written: 8 },
  },
];

/** RepoService's image streams, on the caller's credential. */
const IMAGES_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "images",
    method: "POST",
    path: "/repos/:repoId(\\d+)/images",
    accepts: callers,
    subrequests: 3,
    summary:
      "Upload an image: the body its bytes, at most 10 MiB, with a Content-Length (411 without) → 201 Image.Val. Its type is read from its first bytes: 415 for anything but PNG, JPEG, GIF or WebP, before anything is stored. The object reserves (1), R2 stores the body as it streams (1), the object completes (1).",
  },
  {
    aspect: "images",
    method: "GET",
    path: "/repos/:repoId(\\d+)/images/" + ID,
    accepts: callers,
    subrequests: 2,
    summary:
      "An image's bytes: the object checks the caller may read it (1), R2's bytes stream back (1), with its sniffed Content-Type and Content-Length. 404 for every refusal.",
  },
];

export { IMAGE_PATH, IMAGES_ROUTES, IMAGES_SERVICE_ROUTES };

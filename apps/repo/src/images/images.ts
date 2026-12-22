// The images aspect's types (backend-types): images people and agents put in what they write on a
// repository (issues, pull requests, comments, reviews), stored outside git. An image belongs to its
// repository, not to the body that shows it: its bytes are in R2 at `images/<repoId>/<imageId>`,
// streamed by RepoService, never through the object, and counted against someone's storage (payerOf). A body links one as plain Markdown, `![what it shows](…/<owner>/<repo>/images/<id>)`,
// and every read is checked against the reader's access to the repository at that moment: the id
// is random so it reveals nothing about how many a repository holds, but it's never a key.
import type { ImageType } from "@githost/lib/image-type";
import { rank } from "../repo/actions.ts";
import type { Role } from "../repo/actions.ts";
import type * as Repo from "../repo/repo.ts";

/** The most one image may be: a large screenshot, with room. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The most images one uploader may put into one repository in UPLOADS_WINDOW_MS. */
const MAX_UPLOADS_A_DAY = 100;

const UPLOADS_WINDOW_MS = 24 * 3600_000;

/**
 * How long an upload that never completed (its client gone, its Worker ended) holds a row and the
 * payer's storage: an image is at most MAX_IMAGE_BYTES, so this is generous.
 */
const STALE_UPLOAD_MS = 3600_000;

/** The most image ids one ask of which may be deleted carries: a page's worth. */
const MAX_DELETABLE = 100;

/**
 * Whose storage an image counts against (githost#488). Undefined: the repository's payer, for anyone
 * its owner let in, which is everyone in a private or internal repository, and those with triage access
 * or more in a public one. In a public repository anyone may comment, so anyone else's counts against whoever
 * pays for them (themselves, or an agent's owner), and no stranger can fill the owner's plan. Decided
 * at the upload and kept: the image stays theirs when access or visibility changes.
 */
const payerOf = (
  repo: Repo.Val,
  uploader: Repo.Actor,
  role: Role | null,
): Repo.AccountId | undefined =>
  repo.visibility !== "public" || rank(role) >= rank("triage")
    ? undefined
    : (uploader.ownerId ?? uploader.accountId);

interface ImageRef {
  readonly repoId: number;
  /** A random UUID: unguessable, so the address says nothing of the repository's other images. */
  readonly imageId: string;
}

interface ImageVal extends ImageRef {
  readonly type: ImageType;
  readonly bytes: number;
  /** `uploading` from the reserve until RepoService completes it; only `uploaded` is served. */
  readonly state: "uploading" | "uploaded";
  readonly uploader: Repo.Actor;
  /**
   * The account whose storage it counts against (payerOf). Undefined: it counts with the
   * repository's own bytes, for the repository's payer, as release files do.
   */
  readonly payerId: Repo.AccountId | undefined;
  /** When a body saved in this repository first linked to it; undefined until then. */
  readonly usedAt: number | undefined;
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** RepoService's reserve: what the upload will be, its type already sniffed from its first bytes. */
interface ImageReserve {
  readonly type: ImageType;
  readonly bytes: number;
}

interface ImageReserved {
  readonly image: ImageVal;
  /** The R2 key its bytes go to. */
  readonly key: string;
}

interface ImageComplete {
  readonly bytes: number;
}

/** Where an image's bytes are, for RepoService's read. */
interface ImageDownload {
  readonly key: string;
  readonly type: ImageType;
  readonly bytes: number;
}

/** The R2 key of an image's bytes. */
function imageKey(repoId: number, imageId: string): string {
  return "images/" + String(repoId) + "/" + imageId;
}

/** Whether `id` has an image id's shape: a lowercase UUID. */
function isImageId(id: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(
    id,
  );
}

export type {
  ImageRef as Ref,
  ImageVal as Val,
  ImageReserve as Reserve,
  ImageReserved as Reserved,
  ImageComplete as Complete,
  ImageDownload as Download,
};
export {
  MAX_IMAGE_BYTES,
  MAX_UPLOADS_A_DAY,
  STALE_UPLOAD_MS,
  MAX_DELETABLE,
  UPLOADS_WINDOW_MS,
  imageKey,
  payerOf,
  isImageId,
};

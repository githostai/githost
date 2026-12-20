// The images aspect's types (backend-types): images people and agents put in what they write on a
// repository (issues, pull requests, comments, reviews), stored outside git. An image belongs to its
// repository, not to the body that shows it: its bytes are in R2 at `images/<repoId>/<imageId>`,
// streamed by RepoService, never through the object, and counted against the owner's storage as a
// release file is. A body links one as plain Markdown, `![what it shows](…/<owner>/<repo>/images/<id>)`,
// and every read is checked against the reader's access to the repository at that moment: the id
// is random so it reveals nothing about how many a repository holds, but it's never a key.
import type * as Repo from "../repo/repo.ts";

/** The kinds an image may be, recognized from its first bytes (sniffType), never from a name. No SVG: it can carry script. */
const IMAGE_TYPES = [
  "image/png",
  "image/jpeg",
  "image/gif",
  "image/webp",
] as const;

type ImageType = (typeof IMAGE_TYPES)[number];

/** The most one image may be: a large screenshot, with room. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

/** The bytes sniffType needs: WebP's RIFF header and form. */
const SNIFF_BYTES = 12;

/** The most images one uploader may put into one repository in UPLOADS_WINDOW_MS. */
const MAX_UPLOADS_A_DAY = 100;

const UPLOADS_WINDOW_MS = 24 * 3600_000;

/**
 * How long an upload that never completed (its client gone, its Worker ended) holds a row and the
 * owner's storage: an image is at most MAX_IMAGE_BYTES, so this is generous.
 */
const STALE_UPLOAD_MS = 3600_000;

/** The most image ids one ask of which may be deleted carries: a page's worth. */
const MAX_DELETABLE = 100;

/**
 * The most bytes of images from people without write access a repository holds at once
 * (githost#488). They count here and not to the owner's storage plan, so nobody outside can fill
 * the plan the owner's pushes and releases reserve against; past it, such an upload is refused.
 * Nobody's plan pays for them, githost does, once per public repository: several hundred
 * screenshots (typically 0.2 to 1 MB) and a quarter of a GiB per repository at the worst.
 */
const OUTSIDE_IMAGES_BYTES = 256 * 1024 * 1024;

/**
 * Whom an image's bytes count against: the owner's storage plan, for someone with write access,
 * or the repository's allowance for outside images (OUTSIDE_IMAGES_BYTES), for anyone else.
 */
type ImageCharge = "owner" | "allowance";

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
  readonly charged: ImageCharge;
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

function isImageType(v: string): v is ImageType {
  return (IMAGE_TYPES as readonly string[]).includes(v);
}

const startsWith = (head: Uint8Array, at: number, bytes: readonly number[]) =>
  head.length >= at + bytes.length && bytes.every((b, i) => head[at + i] === b);

/** The bytes of an ASCII signature, as the bytes it begins a file with. */
const ascii = (s: string): number[] =>
  Array.from({ length: s.length }, (_, i) => s.charCodeAt(i));

/**
 * The image type `head` (a file's first bytes, SNIFF_BYTES or more) begins as, or undefined for
 * anything else. A client's Content-Type and a file's name are only claims; the bytes decide.
 */
function sniffType(head: Uint8Array): ImageType | undefined {
  if (startsWith(head, 0, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
    return "image/png";
  if (startsWith(head, 0, [0xff, 0xd8, 0xff])) return "image/jpeg";
  if (
    startsWith(head, 0, ascii("GIF87a")) ||
    startsWith(head, 0, ascii("GIF89a"))
  )
    return "image/gif";
  if (startsWith(head, 0, ascii("RIFF")) && startsWith(head, 8, ascii("WEBP")))
    return "image/webp";
  return undefined;
}

export type {
  ImageRef as Ref,
  ImageVal as Val,
  ImageType as Type,
  ImageReserve as Reserve,
  ImageReserved as Reserved,
  ImageComplete as Complete,
  ImageDownload as Download,
  ImageCharge as Charge,
};
export {
  IMAGE_TYPES,
  MAX_IMAGE_BYTES,
  MAX_UPLOADS_A_DAY,
  SNIFF_BYTES,
  STALE_UPLOAD_MS,
  OUTSIDE_IMAGES_BYTES,
  MAX_DELETABLE,
  UPLOADS_WINDOW_MS,
  imageKey,
  isImageId,
  isImageType,
  sniffType,
};

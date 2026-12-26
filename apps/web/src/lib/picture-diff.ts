// The pictures a diff draws for a file it has no lines for (components/PictureDiff.astro): the file as it
// was and as it is, each read from the raw route by the page's own <img>, so a page of them adds nothing
// to what the page itself reads.
import { blobPath, openPath, rawPath } from "./format.ts";
import { isWebPage } from "./repo/file-names.ts";

/** One side of a diff: a commit, and the repository to read it from. */
export interface Side {
  readonly repo: string;
  readonly oid: string;
  /** The pull request whose fork the commit may be in (raw.ts `?pull=`). */
  readonly pull?: number | undefined;
  /** The open pull request this is the newest version of: a page is opened as that version, and says so. */
  readonly newestOf?: number | undefined;
}

/** A diff's two sides. No `before`: there's nothing it was made from, as in a first commit. */
export interface Sides {
  readonly before: Side | undefined;
  readonly after: Side;
}

/** A changed file as either diff names it (lib/api.ts DiffFile, lib/collab.ts PullFile). */
export interface Changed {
  readonly path: string;
  readonly from: string | undefined;
  readonly status: string;
  readonly omitted: string | null | undefined;
}

export interface Pictures {
  readonly before: string | undefined;
  readonly after: string | undefined;
}

/** The bitmaps the raw route serves as images (code/shape.ts IMAGE_TYPES). An SVG is text: its lines are its diff (svgOf). */
const BITMAP = /[^/]\.(png|jpe?g|gif|webp|avif|ico)$/i;
/** Why a bitmap has no lines: it's binary, or too large for the diff to have read. */
const UNREAD = new Set(["binary", "large", "budget"]);

/** Where `file`'s pictures are, or undefined when it isn't a picture. */
export function picturesOf(file: Changed, sides: Sides): Pictures | undefined {
  return UNREAD.has(file.omitted ?? "")
    ? sidesOf(file, sides, BITMAP)
    : undefined;
}

/**
 * Where a changed SVG is, to be drawn beside its lines once a reader asks (githost#836). Undefined for any other
 * file, and for one with a side too large for the diff to read (4 MiB).
 */
export function svgOf(file: Changed, sides: Sides): Pictures | undefined {
  return file.omitted === "large" ? undefined : sidesOf(file, sides, SVG);
}

/**
 * Where a changed web page is, running, as it was and as it is (components/PageLinks.astro). An open pull request's is
 * its own version and not the commit: the page then says whose it is, and is never older than what its reader goes back
 * to merge. A commit that's only in a pull request's fork has no file's page here, so it's opened running by itself.
 */
export function pagesOf(file: Changed, sides: Sides): Pictures | undefined {
  return sidesAt(file, sides, (side, path) =>
    !isWebPage(path)
      ? undefined
      : side.pull !== undefined
        ? openPath(side.repo, side.oid, path, side.pull)
        : blobPath(
            side.repo,
            side.newestOf === undefined
              ? side.oid
              : `refs/pull/${String(side.newestOf)}/head`,
            path,
          ),
  );
}

/** Where the web page at `path` is, running, as `side` has it; undefined for any other file. */
export const pageAfter = (side: Side, path: string): string | undefined =>
  pagesOf(
    { path, from: undefined, status: "modified", omitted: undefined },
    { before: undefined, after: side },
  )?.after;

const SVG = /[^/]\.svg$/i;

const sidesOf = (
  file: Changed,
  sides: Sides,
  kind: RegExp,
): Pictures | undefined =>
  sidesAt(file, sides, (side, path) =>
    kind.test(path) ? rawPath(side.repo, side.oid, path, side.pull) : undefined,
  );

function sidesAt(
  file: Changed,
  sides: Sides,
  where: (side: Side, path: string) => string | undefined,
): Pictures | undefined {
  const at = (side: Side | undefined, path: string): string | undefined =>
    side === undefined ? undefined : where(side, path);
  const added = file.status === "added";
  const gone = file.status === "removed" || file.status === "deleted";
  const before = added ? undefined : at(sides.before, file.from ?? file.path);
  const after = gone ? undefined : at(sides.after, file.path);
  return before === undefined && after === undefined
    ? undefined
    : { before, after };
}

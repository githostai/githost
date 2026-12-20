// Which of the images a page's comments show the viewer may delete (githost/githost#482): their own,
// or all of them for someone who can triage. The repository decides in one read, so a comment's ⋯
// menu offers "Delete image" only where the delete would be allowed.
import * as ImagesClient from "@githost/repo/images-client";
import { imagesIn } from "../comment-images";
import type { Services } from "../services/request";
import { onRepo } from "./collab";

/**
 * The most image ids one read asks about (RepoService's own limit). A page showing more asks about
 * the first ones only, and its later images offer no "Delete image": nobody is offered a delete that
 * would be refused, and the page's calls stay fixed.
 */
const ASKED = 100;

/**
 * The ids, among the images `bodies` show from repository `fullName`, that the viewer may delete.
 * Calls: none for someone signed out or a page with no images; else the repository (1).
 */
export async function deletableIn(
  s: Services,
  repoId: number,
  fullName: string,
  bodies: readonly (string | null)[],
  signedIn: boolean,
): Promise<ReadonlySet<string>> {
  if (!signedIn) return new Set();
  const ids = [
    ...new Set(bodies.flatMap((b) => imagesIn(b, fullName).map((i) => i.id))),
  ].slice(0, ASKED);
  if (ids.length === 0) return new Set();
  return new Set(
    await onRepo(s, "repo deletable images", (a) =>
      ImagesClient.deletableImages(a, repoId, ids),
    ),
  );
}

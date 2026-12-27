// A repository with more history than the git engine can open (githost#411): what reads all of it fails, and
// will again. The engine names it by this type (crates/engine/src/evict.rs TOO_LARGE), and the page says so
// (pages/500.astro) rather than that trying again often works.
import { ApiError } from "./api-error.ts";

const TOO_LARGE = "repository-too-large";

/** Whether `error` is a read refused because the repository is too large for it. */
export function isTooLarge(error: unknown): boolean {
  return error instanceof ApiError && error.body["type"] === TOO_LARGE;
}

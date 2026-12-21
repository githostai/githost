import type { APIRoute } from "astro";
import { fromGitHubPath } from "../../../../lib/path-ref";

/** GitHub's address for a branch's, a folder's or a file's history, sent to ours (lib/path-ref.ts). */
export const GET: APIRoute = (context) => fromGitHubPath("commits", context);

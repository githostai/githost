// Repo's `/github-import` (github-import-http.ts): the copy of a GitHub repository's issues made here.
import { principal, type Route } from "@githost/lib/route-table";

const GITHUB_IMPORT_ROUTES: readonly Route[] = [
  {
    aspect: "github-import",
    method: "GET",
    path: "/github-import",
    accepts: [principal],
    subrequests: 2,
    // The import's one row and the act that began it, and the caller's standing.
    rows: { read: 20, written: 0 },
    summary:
      "The copy of a GitHub repository's issues made here (issues:read and pulls:read): GithubImport.View, or null when there's none. can (2).",
  },
  {
    aspect: "github-import",
    method: "POST",
    path: "/github-import",
    accepts: [principal],
    subrequests: 3,
    // The import's row, the act, the first step queued and the newest number kept.
    rows: { read: 60, written: 20 },
    summary:
      "Copy a GitHub repository's issues here, or have a copy that stopped go on (members:admin, someone with an account): GithubImport.Start. 202 GithubImport.View. 409 has-issues, running, done or other-repository; 422 what GitHub refused, in words; 503 github-limit or github-down. can (1), GitHub (2: through auth, then itself where githost has no app there).",
  },
  {
    aspect: "github-import",
    method: "DELETE",
    path: "/github-import",
    accepts: [principal],
    subrequests: 1,
    rows: { read: 40, written: 15 },
    summary:
      "Stop the copy (members:admin): what came stays, its token goes, and it can go on later. 200 GithubImport.View; 404 when there's none. can (1).",
  },
];

export { GITHUB_IMPORT_ROUTES };

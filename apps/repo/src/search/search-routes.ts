// Repo's `/code/index` (search-http.ts): the code index, for the repository's admins.
import { principal, type Route } from "@githost/lib/route-table";

const SEARCH_ROUTES: readonly Route[] = [
  {
    aspect: "search",
    method: "POST",
    path: "/code/index/rebuild",
    accepts: [principal],
    subrequests: 1,
    // The manifest, the index's work and its queued step; written, at most 8 segments made garbage, the
    // manifest cleared, the work and the step.
    rows: { read: 5, written: 11 },
    summary:
      "Build the code index again from nothing (members:admin): 202, what it holds now, which is nothing until the build swaps in. The manifest is emptied and its segments (at most 8) made garbage; the build is the pack job a push asks for. can (1).",
  },
];

export { SEARCH_ROUTES };

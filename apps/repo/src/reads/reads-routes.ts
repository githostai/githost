// The merged reads' routes, in repo's service scope (no Domain entered). The fronts call them with
// their service claims `on` the reader's seal (or anonymous); the merge carries that seal to every
// Tenant it reads, and each Tenant ranks for the principal it verified. Bounds count
// Cache API calls.

import { FRONTS, service, type Route } from "@githost/lib/route-table";

const READS_ROUTES: readonly Route[] = [
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/repos",
    accepts: [service(FRONTS, "reads")],
    subrequests: 4,
    summary:
      "The reader's repositories, merged (?sort=&direction=&privacy=&affiliations=&cursor=&limit=): tenant lookup, home, one sources child, and a refreshed signature written home after a miss.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/reviews",
    accepts: [service(FRONTS, "reads")],
    subrequests: 4,
    summary:
      "The reader's reviews, merged (?filter=&state=&cursor=&limit=), narrowed by a search's qualifiers as the Tenant's /reviews takes them; ?count=1 sums each source's count on a first page. With ?repoId=, that repository's reviews from its own Tenant, as it ranks the reader (a stranger too).",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/events",
    accepts: [service(FRONTS, "reads")],
    subrequests: 8,
    summary:
      "The reader's events, merged, newest first (?cursor=&limit=, a page to 400, the tail to 100; &wait= with the tail; &kinds= for a page, comma-separated, filled with those kinds; &until= for a first page, the newest before that moment in ms): 4 for a page, and with the long-poll 2 per later probe (3 probes). With ?repoId=, that repository's from its own Tenant, as it ranks the reader (a stranger too). 410 cursor-gone outside the window.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/search",
    accepts: [service(FRONTS, "reads")],
    subrequests: 5,
    summary:
      "Repository search over the reader's home and sources (?q=&cursor=&limit=); with ?owner= and no words to rank, over that owner's Tenant alone, as it ranks the reader (the directory's login ≤2, the child 1); with rank=bm25, also the fact stores' tree (one call), scored together by BM25.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/wikis",
    accepts: [service(FRONTS, "reads")],
    subrequests: 9,
    summary:
      "The pages that say ?q= in every wiki the reader reads (Reads.WikisAnswer), best first (?in=title|text, ?owner=, ?page= and ?perPage=, the first 100): the public ones from the fact store (1), shown only once their owners' Tenants say, as to a stranger, that the repository is public and its wiki on (the directory ≤2, ≤4 Tenants or parts), and the others from the reader's own sources (their home 1, the child 1), each Tenant deciding for the reader it's given. 422 with no word to look for or past the first 100.",
  },
  {
    aspect: "reads",
    method: "GET",
    path: "/reads/assignable",
    accepts: [service(FRONTS, "reads")],
    subrequests: 4,
    summary:
      "A repository's assignee picker (?owner=&name=&q=&limit=), with ?reviewers= (a prefix of its own) who can be asked to review, and with ?first= the ids that come before the rest: the directory's repository (and an agent owner's person), its Tenant's ids, the directory's names (one batch).",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/readable",
    accepts: [service(FRONTS, "reads")],
    subrequests: 6,
    summary:
      "{names, ids: ≤100 owner/names and repository ids in all}: those the reader reads, each with its Tenant's entry; a hidden one is absent like a missing one: the directory's batch, an agent owner's person, and each owner's Tenant (≤4), or ≤4 parts past that.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/readable/part",
    accepts: [service(["repo"], "readable")],
    subrequests: 4,
    summary:
      "The readable read's child: per Tenant, its by-name read on the reader's seal (≤4), or ≤4 parts past that.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/named",
    accepts: [service(FRONTS, "reads")],
    subrequests: 15,
    summary:
      "{refs: ≤100 of {owner, name, number} or {repoId, number}}: the title and state of each issue or pull request, for the reader, or of public repositories for a stranger; one they can't see is absent like a missing one. The readable read (≤6), then each of the first 8 repositories on the reader's seal (1 each), and the names of the agents whose goal one is, or who last spoke of it (the directory, 1, only where there are any); those past them, or that didn't answer, are `unread`.",
  },
  {
    aspect: "reads",
    method: "POST",
    path: "/reads/sources",
    accepts: [service(["repo"], "sources")],
    subrequests: 8,
    summary:
      "The merge's child: per source, a cache read and at most one call (≤ 4 sources), or ≤ 4 grandchildren past that.",
  },
];

export { READS_ROUTES };

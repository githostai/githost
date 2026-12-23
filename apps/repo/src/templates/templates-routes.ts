// The templates aspect's routes, within the Repo DO: the template's loan, and in a repository started
// from one, another try and starting empty instead.
import {
  FRONTS,
  principal,
  service,
  type Route,
} from "@githost/lib/route-table";

import { MAX_LENT } from "../lfs/lfs-routes.ts";

const COLLAB = service(FRONTS, "collab");

const TEMPLATES_ROUTES: readonly Route[] = [
  {
    aspect: "templates",
    method: "POST",
    path: "/template/lend",
    accepts: [service(["repo"], "fork")],
    subrequests: 2,
    summary:
      "In a template, for a repository started from it ({everyBranch, caller, reader, heads} → {defaultBranch, heads, reader, keys, objects, bytes}): its branches' tips (or the default branch's alone) and its live pack keys. For whoever asks now, by the claims they presented (`caller`), or later for `reader` as their account stands, within what they asked with: can(contents:read) ≤2. 404 for whoever can't read it; 422 when it isn't marked a template, has no branches, or has more than 250 and all are asked for; 409 when the commits asked for are no longer its to give.",
    // A row for each branch and pack it lists, or two for each commit asked about again. Measured:
    // the create's and the copy's together read 6 with one branch and 86 with 41.
    rows: {
      read: 20,
      written: 0,
      each: { read: 3, written: 0, most: 1250 },
    },
  },
  {
    aspect: "templates",
    method: "POST",
    path: "/template/files",
    accepts: [service(["repo"], "fork")],
    subrequests: 2,
    summary:
      "In a template, for a repository started from it ({reader, named} → {files}): which of the files in Git LFS it names (≤ 1,000) are here, each with its key and size, to copy. For whoever started that repository, as their account stands now: can(contents:read) ≤2.",
    rows: {
      read: 20,
      written: 0,
      each: { read: 2, written: 0, most: MAX_LENT },
    },
  },
  {
    aspect: "templates",
    method: "POST",
    path: "/template/start",
    accepts: [principal, COLLAB],
    subrequests: 4,
    summary:
      "In a repository whose template's files didn't arrive: try again, as the caller, from the template's branches as they are now (→ {starting}, null when it has branches already). can(contents:write) ≤2, the template's loan 1. 422 when it wasn't started from one, or has been started empty; the template's own refusal otherwise.",
    rows: { read: 40, written: 12 },
  },
  {
    aspect: "templates",
    method: "DELETE",
    path: "/template/start",
    accepts: [principal, COLLAB],
    subrequests: 2,
    summary:
      "Start empty instead: the template's files, on their way or failed, are let go of (204, also when there are none). can(contents:write) ≤2.",
    rows: { read: 30, written: 4 },
  },
];

export { TEMPLATES_ROUTES };

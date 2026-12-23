// The imports aspect's route table entries: RepoService's, which api calls with S(api, imports) on
// the caller's seal, and RepoDomain's, which RepoService forwards to (imports-service.ts,
// imports-http.ts).
import { service, type Route } from "@githost/lib/route-table";
import { MAX_NAMED } from "../lfs/lfs-routes.ts";

const API = [service(["api"], "imports")];

const IMPORTS_SERVICE_ROUTES: readonly Route[] = [
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/:owner/:name",
    accepts: API,
    subrequests: 2,
    summary:
      "An import's start (→ ImportStarted): the directory D1, then RepoDomain /imports/start.",
  },
  {
    aspect: "imports",
    method: "GET",
    path: "/imports/:owner/:name/:id/parts/:n",
    accepts: API,
    subrequests: 2,
    summary:
      "A part's presigned PUT straight to R2 (→ PartUrl): the directory D1, then RepoDomain /imports/:id/url.",
  },
  {
    aspect: "imports",
    method: "PUT",
    path: "/imports/:owner/:name/:id/parts/:n",
    accepts: API,
    subrequests: 3,
    summary:
      "A part carried to R2 (≤ 64 MiB, piped): the directory D1, RepoDomain /imports/:id/part, R2's uploadPart.",
  },
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/:owner/:name/:id/complete",
    accepts: API,
    subrequests: 5,
    summary:
      "An import's end: the directory D1, RepoDomain /imports/:id/finish, EngineDomain /import, RepoDomain /imports/:id/commit, and the uploaded object deleted.",
  },
];

const IMPORTS_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/start",
    accepts: API,
    subrequests: 2,
    summary:
      "Write (can()'s reach), then R2's createMultipartUpload; the row and its expiry in one transaction.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 10, written: 10 },
  },
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/:id/url",
    accepts: API,
    subrequests: 1,
    summary:
      "Write (can()'s reach) and an open import; the part's presigned PUT is local crypto.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/:id/part",
    accepts: API,
    subrequests: 1,
    summary:
      "Write (can()'s reach) and an open import: where RepoService puts a part.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 10, written: 5 },
  },
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/:id/finish",
    accepts: API,
    subrequests: 4,
    summary:
      "Write (can()'s reach), R2's complete (and a look for it after a refusal), the Tenant's reservation; the receive opened and the push granted.",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    rows: { read: 20, written: 10 },
  },
  {
    aspect: "imports",
    method: "POST",
    path: "/imports/:id/commit",
    movesRoots: true,
    accepts: API,
    subrequests: 3,
    summary:
      "Each update authorized (can()'s reach, the Tenant's role once), then the receive's commit in one transaction, all or nothing. When the engine found githost credentials, the owner's login (the directory, 1) and their hashes on githost-credential-leaked (one sendBatch, 1).",
    // Measured in the package's own tests (GITHOST_ROW_METER=1, tests/system/rows-from-units.ts).
    // Its items are the files kept in Git LFS that it names: each looked for, and missing or not.
    rows: {
      read: 130,
      written: 75,
      each: { read: 2, written: 1, most: MAX_NAMED },
    },
  },
];

export { IMPORTS_OBJECT_ROUTES, IMPORTS_SERVICE_ROUTES };

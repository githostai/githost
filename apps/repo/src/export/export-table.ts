// The export aspect's routes in RepoDomain (export-http.ts), as RepoService forwards api's: S(api,
// export) on a repository admin's seal, or S(api, admin) for a site administrator (export-ops.ts
// admin()). Each makes at most can()'s one Tenant call and one directory read (the owner's login at
// a start, a page's people).
//
// What each reads is bounded whatever the repository holds (githost#662): a start fixes the moment
// from the schema and a row of each table, and takes one step of counting (PREPARE_ROWS); a page
// reads PAGE_ROWS at most; an end drops the triggers and tables the start made, whose reads are the
// schema's, as export/expire's are (export-actor.ts).
import { service, type Route } from "@githost/lib/route-table";
import { PAGE_ROWS, PEOPLE_PAGE, PREPARE_ROWS } from "./export.ts";

const API = [service(["api"], "export"), service(["api"], "admin")];

/**
 * What dropping a snapshot costs (DELETE, or a start replacing one): the schema's reads for each
 * trigger and table dropped, as export/expire declares, and a write for each pin and person.
 */
const DROP_ROWS = { read: 200_000, written: 5_000 };

const EXPORT_OBJECT_ROUTES: readonly Route[] = [
  {
    aspect: "export",
    method: "POST",
    path: "/export",
    accepts: API,
    subrequests: 2,
    summary:
      "A snapshot started (members:admin), any open one replaced: 201 its manifest, or 202 {id, preparing} while export/prepare counts its rows a step at a time (githost#662).",
    // A replaced snapshot's drop, the schema read and written again for this one's triggers and
    // tables (some hundreds of them), and one step of preparation: about PREPARE_ROWS rows, with a
    // seek or two for each into the saved rows and the key log, and as many people at most.
    rows: {
      read: DROP_ROWS.read + 4 * PREPARE_ROWS,
      written: DROP_ROWS.written + PREPARE_ROWS + 2_000,
    },
  },
  {
    aspect: "export",
    method: "GET",
    path: "/export/:id",
    accepts: API,
    subrequests: 1,
    summary:
      "The open snapshot's manifest, 200, or 202 {id, preparing} until its rows are counted; read, it's held HOLD_MS again.",
    rows: { read: 5, written: 2 },
  },
  {
    aspect: "export",
    method: "DELETE",
    path: "/export/:id",
    accepts: API,
    subrequests: 1,
    summary:
      "The snapshot ended: its triggers, saved rows, key logs and pins dropped, its packs collectable again.",
    rows: DROP_ROWS,
  },
  {
    aspect: "export",
    method: "GET",
    path: "/export/:id/tables/:table",
    accepts: API,
    subrequests: 2,
    summary:
      "`?after=` a page's `next`: a page of the table as it was at the moment (PAGE_ROWS, 4 MiB at most), its `next` a row number or, in a table without rowids, its key as JSON. 409 while the export is preparing.",
    // Each side of the moment reads PAGE_ROWS at most, past the rows changed since, each with a seek
    // into the saved rows (and the key log); `people`'s page reads PEOPLE_PAGE; the people a page's
    // JSON names are looked up once each.
    rows: { read: 4 * PAGE_ROWS + PEOPLE_PAGE, written: 2 },
  },
];

export { EXPORT_OBJECT_ROUTES };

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

/** Most rows one page reads, whatever their size. */
const PAGE_ROWS = 5000;
/**
 * About the most rows one step of an export's preparation reads, and the most people it adds
 * (ExportSql.prepareStep): the start takes one step, and export/prepare one each.
 */
const PREPARE_ROWS = PAGE_ROWS;
/** Most people one page of `people` names: their logins are one directory query. */
const PEOPLE_PAGE = 500;

const API = [service(["api"], "export"), service(["api"], "admin")];

/**
 * What dropping a snapshot costs (DELETE, a start replacing one, export/expire): SQLite reads the
 * whole schema for each trigger and table dropped, some hundreds of them, whatever the repository
 * holds; and a write for each pin and person. 300,153 read on December 24, 2026 (export.test.ts, 1,000 pins): 435
 * drops, of a schema of 965 tables, indexes and triggers. It grows with both, so about as the square of the schema,
 * and that's fine: it runs once for an export, and 520 such drops took 57 ms in SQLite on a Mac. So this leaves room
 * for a schema nearly twice the size, and the test holds what matters, that it's the schema's reads alone.
 */
const DROP_ROWS = { read: 1_000_000, written: 5_000 };

/**
 * What one step of counting reads (ExportSql.prepareStep): about 6 for each row it counts, measured
 * 30,005 for a step of 5,000 (export.test.ts): the row, its seeks into the saved rows and the key log,
 * the merge of the two sides in key order, and the people it adds.
 */
const STEP_ROWS = { read: 8 * PREPARE_ROWS, written: PREPARE_ROWS + 10 };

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
      read: DROP_ROWS.read + STEP_ROWS.read,
      written: DROP_ROWS.written + STEP_ROWS.written + 2_000,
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
    // into the saved rows (and the key log), as a step of counting does (STEP_ROWS); `people`'s page
    // reads PEOPLE_PAGE; the people a page's JSON names are looked up once each.
    rows: { read: 8 * PAGE_ROWS + PEOPLE_PAGE, written: 2 },
  },
];

export {
  DROP_ROWS,
  EXPORT_OBJECT_ROUTES,
  PAGE_ROWS,
  PEOPLE_PAGE,
  PREPARE_ROWS,
  STEP_ROWS,
};

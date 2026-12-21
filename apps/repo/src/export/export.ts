// The export aspect's types (docs/selfhost/data.md): one repository's
// tables and objects, copied off this instance a page at a time. api's routes
// (/api/repos/:r/export/…) call RepoService's /export with S(api, export) on the caller's seal;
// RepoService asks this Domain for the manifest and the rows, and streams R2's objects itself.
//
// The snapshot: at the start, each exported table's
// highest rowid is its moment, and triggers save a row's first change since into `_x_o_<table>`, so
// a page is the live rows up to the moment with each changed one's saved copy in its place. Writes
// never wait for an export. A table without rowids keeps its moment by key instead (export-sql.ts).
// The rows each held at the moment, and whom they name, are counted after the start, a step at a time.
import {
  requireService,
  type Accept,
  type OpenedClaims,
} from "@githost/lib/claims";

/** api's claim for an export, on the caller's seal. */
const API_EXPORT: Accept = { iss: ["api"], purpose: "export" };

/**
 * api's claim acting for a site administrator it has asked auth about . A site administrator holds
 * no role on a repository they aren't in; this claim lets them export one, and nothing else.
 */
const API_ADMIN: Accept = { iss: ["api"], purpose: "admin" };

/** Either claim: what RepoService's export routes take before the Domain decides. */
function requireExportClaims(opened: OpenedClaims | undefined): void {
  requireService(
    opened,
    opened?.claims.kind === "service" &&
      opened.claims.purpose === API_ADMIN.purpose
      ? API_ADMIN
      : API_EXPORT,
  );
}

/** Whether the caller is a site administrator (API_ADMIN), who alone exports a deleted repository. */
const isBackup = (opened: OpenedClaims | undefined): boolean =>
  opened?.iss === "api" &&
  opened.claims.kind === "service" &&
  opened.claims.purpose === API_ADMIN.purpose;

/** The export format. Main's was 1; this instance reads and writes only 2. */
const EXPORT_FORMAT = 2;
/** Most bytes of rows one page carries. */
const PAGE_BYTES = 4 << 20;
/** Most rows one page reads, whatever their size. */
const PAGE_ROWS = 5000;
/**
 * About the most rows one step of an export's preparation reads, and the most people it adds
 * (ExportSql.prepareStep): the start takes one step, and export/prepare one each.
 */
const PREPARE_ROWS = PAGE_ROWS;
/**
 * The most rows counted in a table a repository admin's export leaves out (`unlisted`): one that
 * holds more says UNLISTED_COUNTED + 1. Its rows aren't read, so the start costs the same however many.
 */
const UNLISTED_COUNTED = 1000;
/** Most people one page of `people` names: their logins are one directory query. */
const PEOPLE_PAGE = 500;
/** Most objects one listing names (R2's list limit). */
const OBJECTS_PAGE = 1000;
/**
 * An export's hold: one its client hasn't read for this long is dropped (export/expire), with its
 * triggers, copies and pins. Each read of its manifest, or a page holds it this long again,
 * and every object read starts with its manifest. A client that dies mid-export (a closed laptop,
 * an OOM, a stopped container) frees the repository within it, where a day's hold locked its
 * collection, and under a column-adding deploy its writes (githost.ai, 2026-12-16, githost/program).
 * Long enough for one object's download between reads: a 1.3 GB pack at 1 MB/s is 22 minutes.
 */
const HOLD_MS = 30 * 60_000;

/** The export's own table of who its rows name: each account id, with its login. */
const PEOPLE = "people";
/** SQLite's AUTOINCREMENT counters: whoever loads the rows mustn't reuse an id the export used. */
const SEQUENCES = "sqlite_sequence";

/** What kind of id a column holds: another instance has its own. */
type IdKind = "account" | "repo" | "network";

/** An exported table: its columns, its rows at the moment, and which columns hold ids. */
interface ExportTable {
  readonly name: string;
  readonly columns: readonly string[];
  readonly rows: number;
  readonly ids: Readonly<Record<string, IdKind>>;
  /**
   * export-tables.ts names it neither way: its rows as they are, with no word on which hold ids.
   */
  readonly unknown?: true;
  /** Id columns export-tables.ts names that the table lacks: it may hold those ids under another name. */
  readonly missing_ids?: readonly string[];
}

/**
 * A git pack: `key` is its R2 key under `packs/` with the repository's storage key as `{key}`, and
 * `r2` is where it lies now (a fork's borrowed packs lie under its network's key).
 */
interface ExportPack {
  readonly key: string;
  readonly r2: string;
  readonly bytes: number;
  readonly objects: number;
}

/** A repository's export: its open snapshot's manifest. */
interface ExportManifest {
  readonly format: number;
  readonly id: string;
  readonly exported_at: string;
  /** Every migration the exported state had applied, "aspect/version", sorted. */
  readonly migrations: readonly string[];
  readonly tables: readonly ExportTable[];
  readonly packs: readonly ExportPack[];
  /**
   * The R2 prefixes the client lists for the other objects (CI logs, release assets), with
   * `{key}` for the storage key and `{id}` for the repository's id.
   */
  readonly prefixes: readonly string[];
  readonly not_exported: Readonly<Record<string, string>>;
  /**
   * The tables export-tables.ts names neither way that this export left out, each with its rows, up
   * to UNLISTED_COUNTED + 1.
   */
  readonly unlisted: Readonly<Record<string, number>>;
  /** The repository as exported: its id tells its own references from another repository's. */
  readonly repo: {
    readonly id: number;
    readonly full_name: string;
    readonly visibility: string;
    readonly default_branch: string;
  };
  /**
   * That it was deleted and could still be undeleted, read with its rows. Null for one that was
   * there; for a wiki too, which is as its repository is.
   */
  readonly deleted: ExportDeleted | null;
}

/** When a repository was deleted, by whom, and how long it could still be undeleted. */
interface ExportDeleted {
  readonly at: string;
  /** Who deleted it, by login; null for nobody (its owner's retirement) or an account gone since. */
  readonly by: string | null;
  /** The same by id. */
  readonly by_id: number | null;
  readonly left_ms: number;
}

/**
 * A page of a table: `next` is the `after` of the next page, or null at the end: a row number, or
 * in a table without rowids, its key as a JSON array; either way a string to pass back as it is. `people` are those
 * its rows' JSON names (export-named.ts's shapes) that the export's `people` doesn't list, as rows
 * of `people` ([id, login], a login of null for one the directory no longer has): whoever
 * keeps the export adds them to it, so every account its rows name has its login there.
 */
interface ExportPage {
  readonly columns: readonly string[];
  readonly rows: readonly (readonly unknown[])[];
  readonly next: string | null;
  readonly people: readonly (readonly [number, string | null])[];
}

/**
 * An export whose start has fixed its moment, still counting its rows and whom they name
 * (export/prepare): its manifest, and its pages, are there once it's done. Answered 202.
 */
interface ExportPreparing {
  readonly id: string;
  readonly preparing: true;
}

/** A page of objects under a prefix, in the manifest's placeholder form. */
interface ObjectsPage {
  readonly objects: readonly { readonly path: string; readonly size: number }[];
  readonly cursor: string | null;
}

/** A path's placeholders filled in for repository `repoId`. */
function fillPath(path: string, repoId: number): string {
  return path
    .replaceAll("{key}", "r" + String(repoId))
    .replaceAll("{id}", String(repoId));
}

/**
 * The R2 key a manifest path names for repository `repoId`, or undefined when the path isn't one
 * the export holds: a listed pack, or under one of its prefixes, with no `..` or `//`. A pack
 * resolves to where it lies now (`r2`).
 */
function objectKey(
  m: Pick<ExportManifest, "packs" | "prefixes">,
  path: string,
  repoId: number,
): string | undefined {
  if (path.includes("..") || path.includes("//")) return undefined;
  const pack = m.packs.find((p) => "packs/" + p.key === path);
  if (pack !== undefined) return "packs/" + pack.r2;
  if (path.startsWith("packs/")) return undefined;
  if (!m.prefixes.some((p) => path.startsWith(p) && path.length > p.length))
    return undefined;
  return fillPath(path, repoId);
}

export type {
  ExportDeleted as Deleted,
  ExportManifest as Manifest,
  ExportPack as Pack,
  ExportPage as Page,
  ExportPreparing as Preparing,
  ExportTable as Table,
  IdKind,
  ObjectsPage,
};
export {
  API_ADMIN,
  API_EXPORT,
  requireExportClaims,
  EXPORT_FORMAT,
  HOLD_MS,
  OBJECTS_PAGE,
  PAGE_BYTES,
  PAGE_ROWS,
  PEOPLE,
  PEOPLE_PAGE,
  PREPARE_ROWS,
  SEQUENCES,
  UNLISTED_COUNTED,
  fillPath,
  isBackup,
  objectKey,
};

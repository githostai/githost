// The releases and release_assets tables. A release's value carries its uploaded assets (at most
// LISTED_ASSETS each), and to a caller who may write its uploading ones too, read for a whole page
// in one query. Every write to a release or its assets
// bumps the release's version.
import type { SqlStorage } from "@cloudflare/workers-types";
import { countItems } from "@githost/lib/row-meter-part";
import migration0003 from "../../migrations/releases/0003-tables.sql";
import migration0004 from "../../migrations/releases/0004-roots-log.sql";
import migration0005 from "../../migrations/releases/0005-roots-by-index.sql";
import migration0006 from "../../migrations/releases/0006-outside.sql";
import type { Migration } from "@githost/lib/migrate";
import { outsiderOf } from "../issues/outside.ts";
import type * as Repo from "../repo/repo.ts";
import type * as Releases from "./releases.ts";
import { LISTED_ASSETS } from "./releases.ts";

const releasesMigrations: readonly Migration[] = [
  { aspect: "releases", version: 3, name: "tables", sql: migration0003 },
  { aspect: "releases", version: 4, name: "roots-log", sql: migration0004 },
  {
    aspect: "releases",
    version: 5,
    name: "roots-by-index",
    sql: migration0005,
  },
  { aspect: "releases", version: 6, name: "outside", sql: migration0006 },
];

type ReleaseRow = {
  readonly releaseId: number;
  readonly repoId: number;
  readonly tag: string;
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: number;
  readonly prerelease: number;
  readonly authorId: number;
  readonly authorOwnerId: number | null;
  readonly authorOutside: string | null;
  readonly outsideFiles: number | null;
  readonly version: number;
  readonly createdAt: number;
  readonly publishedAt: number | null;
  readonly latestAt: number | null;
};

type AssetRow = {
  readonly assetId: number;
  readonly repoId: number;
  readonly releaseId: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly bytes: number;
  readonly state: "uploading" | "uploaded";
  readonly uploaderId: number;
  readonly uploaderOwnerId: number | null;
  readonly downloads: number;
  readonly createdAt: number;
  readonly updatedAt: number;
};

const RELEASE_COLUMNS =
  "release_id AS releaseId, repo_id AS repoId, tag, target, name, body, draft, prerelease, " +
  "author_id AS authorId, author_owner_id AS authorOwnerId, author_outside AS authorOutside, " +
  "outside_files AS outsideFiles, version, " +
  "created_at AS createdAt, published_at AS publishedAt, latest_at AS latestAt";

const ASSET_COLUMNS =
  "asset_id AS assetId, repo_id AS repoId, release_id AS releaseId, name, label, " +
  "content_type AS contentType, bytes, state, uploader_id AS uploaderId, " +
  "uploader_owner_id AS uploaderOwnerId, downloads, created_at AS createdAt, updated_at AS updatedAt";

function fromAssetRow(r: AssetRow): Releases.AssetVal {
  return {
    repoId: r.repoId,
    assetId: r.assetId,
    releaseId: r.releaseId,
    name: r.name,
    label: r.label,
    contentType: r.contentType,
    bytes: r.bytes,
    state: r.state,
    uploader: { accountId: r.uploaderId, ownerId: r.uploaderOwnerId },
    downloads: r.downloads,
    createdAt: r.createdAt,
    updatedAt: r.updatedAt,
  };
}

function fromReleaseRow(
  r: ReleaseRow,
  assets: readonly Releases.AssetVal[],
): Releases.Val {
  return {
    repoId: r.repoId,
    releaseId: r.releaseId,
    tag: r.tag,
    target: r.target,
    name: r.name,
    body: r.body,
    draft: r.draft !== 0,
    prerelease: r.prerelease !== 0,
    version: String(r.version),
    author: outsiderOf(r.authorOutside) ?? {
      accountId: r.authorId,
      ownerId: r.authorOwnerId,
    },
    assets,
    ...(r.outsideFiles === null ? {} : { outsideFiles: r.outsideFiles }),
    createdAt: r.createdAt,
    publishedAt: r.publishedAt,
    neverLatest: r.latestAt === -1,
  };
}

/**
 * The assets of `releaseIds`, at most LISTED_ASSETS each, by id: the uploaded ones, and the
 * uploading ones too when `uploading` (the caller may write). Each state is one range of the
 * release's index, so a release with MAX_ASSETS reads no more than the page it shows. Each one shown
 * is an item of the route's (countItems).
 */
function listAssetsOf(
  sql: SqlStorage,
  releaseIds: readonly number[],
  uploading: boolean,
): Releases.AssetVal[] {
  const of = (releaseId: number, state: AssetRow["state"]): AssetRow[] =>
    sql
      .exec<AssetRow>(
        "SELECT " +
          ASSET_COLUMNS +
          " FROM release_assets WHERE release_id = ? AND state = ? ORDER BY asset_id LIMIT ?",
        releaseId,
        state,
        LISTED_ASSETS,
      )
      .toArray();
  const rows = releaseIds.flatMap((releaseId) =>
    uploading
      ? [...of(releaseId, "uploaded"), ...of(releaseId, "uploading")]
          .sort((x, y) => x.assetId - y.assetId)
          .slice(0, LISTED_ASSETS)
      : of(releaseId, "uploaded"),
  );
  countItems(rows.length);
  return rows.map(fromAssetRow);
}

/** Each row as its value, with its assets (one query for them all; uploading ones when `uploading`). */
function withAssets(
  sql: SqlStorage,
  rows: readonly ReleaseRow[],
  uploading: boolean,
): Releases.Val[] {
  const assets = listAssetsOf(
    sql,
    rows.map((r) => r.releaseId),
    uploading,
  );
  return rows.map((r) =>
    fromReleaseRow(
      r,
      assets.filter((a) => a.releaseId === r.releaseId),
    ),
  );
}

function selectReleaseRow(
  sql: SqlStorage,
  releaseId: number,
): ReleaseRow | undefined {
  return sql
    .exec<ReleaseRow>(
      "SELECT " + RELEASE_COLUMNS + " FROM releases WHERE release_id = ?",
      releaseId,
    )
    .toArray()[0];
}

function selectReleaseRowByTag(
  sql: SqlStorage,
  tag: string,
): ReleaseRow | undefined {
  return sql
    .exec<ReleaseRow>(
      "SELECT " + RELEASE_COLUMNS + " FROM releases WHERE tag = ?",
      tag,
    )
    .toArray()[0];
}

/** The published releases of `tags` (at most MAX_TAGS_ASKED, each by the unique tag index). */
function selectOfTags(
  sql: SqlStorage,
  tags: readonly string[],
): Releases.OfTag[] {
  return sql
    .exec<{
      readonly tag: string;
      readonly releaseId: number;
      readonly name: string | null;
      readonly prerelease: number;
    }>(
      "SELECT tag, release_id AS releaseId, name, prerelease FROM releases " +
        "WHERE draft = 0 AND tag IN (SELECT value FROM json_each(?))",
      JSON.stringify(tags),
    )
    .toArray()
    .map((r) => ({ ...r, prerelease: r.prerelease !== 0 }));
}

/**
 * The latest release: of those published that aren't a draft, a prerelease or kept from it, the one
 * most recently published or made the latest.
 */
function selectLatestRow(sql: SqlStorage): ReleaseRow | undefined {
  return sql
    .exec<ReleaseRow>(
      "SELECT " +
        RELEASE_COLUMNS +
        " FROM releases WHERE draft = 0 AND prerelease = 0 AND latest_at IS NOT -1 " +
        "ORDER BY MAX(published_at, COALESCE(latest_at, 0)) DESC, release_id DESC LIMIT 1",
    )
    .toArray()[0];
}

/**
 * A release by `which`, with its assets (uploading ones when `uploading`); undefined when there's
 * none. Drafts included.
 */
function selectRelease(
  sql: SqlStorage,
  which: Releases.Which,
  uploading: boolean,
): Releases.Val | undefined {
  const row =
    which.kind === "id"
      ? selectReleaseRow(sql, which.releaseId)
      : which.kind === "tag"
        ? selectReleaseRowByTag(sql, which.tag)
        : selectLatestRow(sql);
  return row === undefined ? undefined : withAssets(sql, [row], uploading)[0];
}

interface ReleasePageQuery {
  readonly before: number | undefined;
  readonly limit: number;
  readonly skip: number;
  /** Whether drafts and uploading assets are listed (the caller may write). */
  readonly drafts: boolean;
}

/**
 * A page of releases, newest first by when each was made; two made at once, by id. `before` names the last one of
 * the page before. If that one is gone, the newest with a smaller id stands in for it.
 */
function listReleases(sql: SqlStorage, q: ReleasePageQuery): Releases.Val[] {
  const rows = sql
    .exec<ReleaseRow>(
      "SELECT " +
        RELEASE_COLUMNS +
        " FROM releases WHERE " +
        (q.before === undefined
          ? ""
          : "(created_at, release_id) < ((SELECT created_at FROM releases WHERE release_id <= ?1 " +
            "ORDER BY release_id DESC LIMIT 1), ?1) AND ") +
        "(? = 1 OR draft = 0) ORDER BY created_at DESC, release_id DESC LIMIT ? OFFSET ?",
      ...(q.before === undefined ? [] : [q.before]),
      q.drafts ? 1 : 0,
      q.limit,
      q.skip,
    )
    .toArray();
  return withAssets(sql, rows, q.drafts);
}

interface ReleaseInsert {
  readonly repoId: number;
  readonly tag: string;
  readonly target: string;
  readonly name: string | null;
  readonly body: string | null;
  readonly draft: boolean;
  readonly prerelease: boolean;
  readonly author: Repo.Actor;
  readonly createdAt: number;
  readonly publishedAt: number | null;
  /** latest_at. */
  readonly latestAt: number | null;
}

function insertRelease(sql: SqlStorage, r: ReleaseInsert): Releases.Val {
  const row = sql
    .exec<ReleaseRow>(
      "INSERT INTO releases (repo_id, tag, target, name, body, draft, prerelease, author_id, " +
        "author_owner_id, created_at, published_at, latest_at) " +
        "VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?) " +
        "RETURNING " +
        RELEASE_COLUMNS,
      r.repoId,
      r.tag,
      r.target,
      r.name,
      r.body,
      r.draft ? 1 : 0,
      r.prerelease ? 1 : 0,
      r.author.accountId,
      r.author.ownerId,
      r.createdAt,
      r.publishedAt,
      r.latestAt,
    )
    .one();
  return fromReleaseRow(row, []);
}

/** What a release's update writes: each field given, and its version bumped. */
interface ReleaseUpdate {
  readonly tag?: string | undefined;
  readonly target?: string | undefined;
  readonly name?: string | null | undefined;
  readonly body?: string | null | undefined;
  readonly draft?: boolean | undefined;
  readonly prerelease?: boolean | undefined;
  readonly publishedAt?: number | null | undefined;
  /** latest_at. */
  readonly latestAt?: number | null | undefined;
}

/** Update a release (bumping its version, even with nothing else); undefined when it's gone. */
function updateRelease(
  sql: SqlStorage,
  releaseId: number,
  u: ReleaseUpdate,
): Releases.Val | undefined {
  const columns: string[] = ["version = version + 1"];
  const values: (string | number | null)[] = [];
  if (u.tag !== undefined) {
    columns.push("tag = ?");
    values.push(u.tag);
  }
  if (u.target !== undefined) {
    columns.push("target = ?");
    values.push(u.target);
  }
  if (u.name !== undefined) {
    columns.push("name = ?");
    values.push(u.name);
  }
  if (u.body !== undefined) {
    columns.push("body = ?");
    values.push(u.body);
  }
  if (u.draft !== undefined) {
    columns.push("draft = ?");
    values.push(u.draft ? 1 : 0);
  }
  if (u.prerelease !== undefined) {
    columns.push("prerelease = ?");
    values.push(u.prerelease ? 1 : 0);
  }
  if (u.publishedAt !== undefined) {
    columns.push("published_at = ?");
    values.push(u.publishedAt);
  }
  if (u.latestAt !== undefined) {
    columns.push("latest_at = ?");
    values.push(u.latestAt);
  }
  const row = sql
    .exec<ReleaseRow>(
      "UPDATE releases SET " +
        columns.join(", ") +
        " WHERE release_id = ? RETURNING " +
        RELEASE_COLUMNS,
      ...values,
      releaseId,
    )
    .toArray()[0];
  // Only a writer updates, so its answer has the uploading assets too.
  return row === undefined ? undefined : withAssets(sql, [row], true)[0];
}

/**
 * Delete a release and every asset row it has: the release, its assets' R2 keys' ids, and their
 * bytes (every row's, uploading or not: each row's bytes are counted while it exists).
 */
function deleteRelease(
  sql: SqlStorage,
  releaseId: number,
):
  | {
      readonly release: ReleaseRow;
      readonly assetIds: number[];
      readonly bytes: number;
    }
  | undefined {
  const rows = sql
    .exec<{ assetId: number; bytes: number }>(
      "DELETE FROM release_assets WHERE release_id = ? RETURNING asset_id AS assetId, bytes",
      releaseId,
    )
    .toArray();
  const assetIds = rows.map((r) => r.assetId);
  const bytes = rows.reduce((n, r) => n + r.bytes, 0);
  const release = sql
    .exec<ReleaseRow>(
      "DELETE FROM releases WHERE release_id = ? RETURNING " + RELEASE_COLUMNS,
      releaseId,
    )
    .toArray()[0];
  return release === undefined ? undefined : { release, assetIds, bytes };
}

function selectAsset(
  sql: SqlStorage,
  assetId: number,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "SELECT " + ASSET_COLUMNS + " FROM release_assets WHERE asset_id = ?",
      assetId,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAssetRow(row);
}

function selectAssetByName(
  sql: SqlStorage,
  releaseId: number,
  name: string,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "SELECT " +
        ASSET_COLUMNS +
        " FROM release_assets WHERE release_id = ? AND name = ?",
      releaseId,
      name,
    )
    .toArray()[0];
  return row === undefined ? undefined : fromAssetRow(row);
}

/** How many assets a release has, uploading ones included. */
function countAssets(sql: SqlStorage, releaseId: number): number {
  return sql
    .exec<{ n: number }>(
      "SELECT COUNT(*) AS n FROM release_assets WHERE release_id = ?",
      releaseId,
    )
    .one().n;
}

interface AssetInsert {
  readonly repoId: number;
  readonly releaseId: number;
  readonly name: string;
  readonly label: string | null;
  readonly contentType: string;
  readonly bytes: number;
  readonly uploader: Repo.Actor;
  readonly now: number;
}

/** A new `uploading` asset. */
function insertAsset(sql: SqlStorage, a: AssetInsert): Releases.AssetVal {
  return fromAssetRow(
    sql
      .exec<AssetRow>(
        "INSERT INTO release_assets (repo_id, release_id, name, label, content_type, bytes, state, " +
          "uploader_id, uploader_owner_id, created_at, updated_at) " +
          "VALUES (?, ?, ?, ?, ?, ?, 'uploading', ?, ?, ?, ?) RETURNING " +
          ASSET_COLUMNS,
        a.repoId,
        a.releaseId,
        a.name,
        a.label,
        a.contentType,
        a.bytes,
        a.uploader.accountId,
        a.uploader.ownerId,
        a.now,
        a.now,
      )
      .one(),
  );
}

/** What an asset's update writes: each field given. */
interface AssetUpdate {
  readonly name?: string | undefined;
  readonly label?: string | null | undefined;
  readonly state?: "uploaded" | undefined;
}

/** Update an asset and bump its release's version; undefined when it's gone. */
function updateAsset(
  sql: SqlStorage,
  assetId: number,
  u: AssetUpdate,
  now: number,
): Releases.AssetVal | undefined {
  const columns: string[] = ["updated_at = ?"];
  const values: (string | number | null)[] = [now];
  if (u.name !== undefined) {
    columns.push("name = ?");
    values.push(u.name);
  }
  if (u.label !== undefined) {
    columns.push("label = ?");
    values.push(u.label);
  }
  if (u.state !== undefined) {
    columns.push("state = ?");
    values.push(u.state);
  }
  const row = sql
    .exec<AssetRow>(
      "UPDATE release_assets SET " +
        columns.join(", ") +
        " WHERE asset_id = ? RETURNING " +
        ASSET_COLUMNS,
      ...values,
      assetId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  bumpRelease(sql, row.releaseId);
  return fromAssetRow(row);
}

/**
 * Count one download of an asset and bump its release's version. Its `updated_at` stays: a download
 * changes nothing about the asset, as on GitHub. Undefined when it's gone.
 */
function countDownload(
  sql: SqlStorage,
  assetId: number,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "UPDATE release_assets SET downloads = downloads + 1 WHERE asset_id = ? RETURNING " +
        ASSET_COLUMNS,
      assetId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  bumpRelease(sql, row.releaseId);
  return fromAssetRow(row);
}

/** Delete an asset and bump its release's version. */
function deleteAsset(
  sql: SqlStorage,
  assetId: number,
): Releases.AssetVal | undefined {
  const row = sql
    .exec<AssetRow>(
      "DELETE FROM release_assets WHERE asset_id = ? RETURNING " +
        ASSET_COLUMNS,
      assetId,
    )
    .toArray()[0];
  if (row === undefined) return undefined;
  bumpRelease(sql, row.releaseId);
  return fromAssetRow(row);
}

/**
 * An asset's R2 multipart upload id: null for one uploaded in a single request,
 * undefined when the asset is gone.
 */
function selectUploadId(
  sql: SqlStorage,
  assetId: number,
): string | null | undefined {
  return sql
    .exec<{ uploadId: string | null }>(
      "SELECT upload_id AS uploadId FROM release_assets WHERE asset_id = ?",
      assetId,
    )
    .toArray()[0]?.uploadId;
}

/** Record an uploading asset's R2 multipart upload id; false when the asset is gone. */
function updateUploadId(
  sql: SqlStorage,
  assetId: number,
  uploadId: string,
): boolean {
  return (
    sql
      .exec(
        "UPDATE release_assets SET upload_id = ? WHERE asset_id = ? AND state = 'uploading' " +
          "RETURNING asset_id",
        uploadId,
        assetId,
      )
      .toArray().length > 0
  );
}

/** Bump a release's version: its assets changed. */
function bumpRelease(sql: SqlStorage, releaseId: number): void {
  sql
    .exec(
      "UPDATE releases SET version = version + 1 WHERE release_id = ? RETURNING release_id",
      releaseId,
    )
    .toArray();
}

/**
 * The published release before `tag`'s: the newest whose tag is still there, and made before `tag`'s own
 * release when that is published. Its tag and commit; undefined when there's none.
 */
function selectBefore(
  sql: SqlStorage,
  tag: string,
): { tag: string; oid: Repo.Oid } | undefined {
  const own = selectReleaseRowByTag(sql, tag);
  return sql
    .exec<{ tag: string; oid: string }>(
      "SELECT r.tag, COALESCE(f.peeled, f.oid) AS oid FROM releases r CROSS JOIN refs f ON f.name = 'refs/tags/' || r.tag " +
        "WHERE (r.created_at, r.release_id) < (?, ?) AND r.draft = 0 AND r.tag != ? " +
        "ORDER BY r.created_at DESC, r.release_id DESC LIMIT 1",
      ...(own !== undefined && own.draft === 0
        ? [own.createdAt, own.releaseId]
        : [Number.MAX_SAFE_INTEGER, 0]),
      tag,
    )
    .toArray()[0];
}

/** A branch whose tip is `oid`, if any (refs/heads/ only, by the name index's range). */
function branchAt(sql: SqlStorage, oid: Repo.Oid): string | undefined {
  return sql
    .exec<{ name: string }>(
      "SELECT name FROM refs WHERE name >= 'refs/heads/' AND name < 'refs/heads0' AND oid = ? LIMIT 1",
      oid,
    )
    .toArray()[0]?.name;
}

/**
 * What draft releases keep reachable (reclaim's roots, packs/reclaim-ops.ts): a draft's tag isn't
 * made until it's published, so a target given as a commit id pins that commit until then. A
 * branch name is covered by the branch (reclaim keeps only 40-hex values). A SELECT of `oid` that
 * reclaim runs inside its own SQL.
 */
const ROOTS: readonly string[] = [
  "SELECT rowid AS k, target AS oid FROM releases WHERE draft = 1",
];

export type {
  ReleaseRow as Row,
  AssetRow,
  ReleaseInsert as Insert,
  ReleaseUpdate as Update,
  ReleasePageQuery as PageQuery,
  AssetInsert,
  AssetUpdate,
};
export {
  ROOTS,
  releasesMigrations as migrations,
  selectRelease as select,
  selectReleaseRow as selectRow,
  selectReleaseRowByTag as selectRowByTag,
  selectOfTags as ofTags,
  listReleases as list,
  selectLatestRow,
  insertRelease as insert,
  updateRelease as update,
  deleteRelease as remove,
  selectAsset,
  selectAssetByName,
  countAssets,
  insertAsset,
  updateAsset,
  countDownload,
  deleteAsset,
  selectUploadId,
  updateUploadId,
  bumpRelease as bump,
  branchAt,
  selectBefore,
  listAssetsOf,
};

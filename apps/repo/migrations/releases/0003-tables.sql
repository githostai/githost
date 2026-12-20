-- GitHub's releases and their assets. A release names a tag (one release a tag); its assets' bytes
-- live in R2 at `releases/<repoId>/<assetId>`, streamed by RepoService, never through this object.
-- Ids are never reused (AUTOINCREMENT), as GitHub's aren't.
CREATE TABLE releases (
  release_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  tag TEXT NOT NULL UNIQUE,
  -- The branch or branch tip the tag was (or will be, for a draft) created from.
  target TEXT NOT NULL,
  name TEXT,
  body TEXT,
  draft INTEGER NOT NULL DEFAULT 0,
  prerelease INTEGER NOT NULL DEFAULT 0,
  author_id INTEGER NOT NULL,
  author_owner_id INTEGER,
  -- Bumped by every write to the release or its assets (downloads included): the ETag's source.
  version INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  published_at INTEGER,
  -- What a release's writer asked of "latest" (GitHub's make_latest). NULL: by when it was
  -- published. -1: never the latest. Else when it was made the latest, which outranks every
  -- release published before then.
  latest_at INTEGER
);

-- GET /releases/latest (selectLatestRow), whose terms these are.
CREATE INDEX releases_latest
  ON releases (MAX(published_at, COALESCE(latest_at, 0)), release_id)
  WHERE draft = 0 AND prerelease = 0 AND latest_at IS NOT -1;

CREATE TABLE release_assets (
  asset_id INTEGER PRIMARY KEY AUTOINCREMENT,
  repo_id INTEGER NOT NULL,
  release_id INTEGER NOT NULL REFERENCES releases (release_id),
  name TEXT NOT NULL,
  label TEXT,
  content_type TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  -- `uploading` from the reserve until RepoService completes it; only `uploaded` is listed or served.
  state TEXT NOT NULL CHECK (state IN ('uploading', 'uploaded')),
  uploader_id INTEGER NOT NULL,
  uploader_owner_id INTEGER,
  downloads INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  -- An asset uploaded in parts. Its R2 multipart upload's id, set when the upload begins (POST
  -- /releases/:id/assets/uploads) and kept here, never given to the caller; NULL for an asset uploaded
  -- in one request. An upload left incomplete is removed by releases/expire-upload (its row) and by the
  -- bucket's lifecycle rule (its parts, 7 days by default).
  upload_id TEXT,
  UNIQUE (release_id, name)
);

CREATE INDEX release_assets_release ON release_assets (release_id, state, asset_id);

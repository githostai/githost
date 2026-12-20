-- Images people and agents put in what they write here (issues, pull requests, comments, reviews),
-- outside git. Their bytes live in R2 at `images/<repoId>/<imageId>`, streamed by RepoService, never
-- through this object. The id is a random UUID, so an address reveals nothing of the others.
CREATE TABLE images (
  image_id TEXT PRIMARY KEY,
  repo_id INTEGER NOT NULL,
  -- Sniffed from the first bytes, never taken from the client.
  type TEXT NOT NULL CHECK (type IN ('image/png', 'image/jpeg', 'image/gif', 'image/webp')),
  bytes INTEGER NOT NULL,
  -- `uploading` from the reserve until RepoService completes it; only `uploaded` is served.
  state TEXT NOT NULL CHECK (state IN ('uploading', 'uploaded')),
  uploader_id INTEGER NOT NULL,
  uploader_owner_id INTEGER,
  -- When a body saved here first linked to it; NULL until then.
  used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
) WITHOUT ROWID;

-- An uploader's uploads in the last day (countRecent), for the per-uploader cap.
CREATE INDEX images_by_uploader ON images (uploader_id, created_at);

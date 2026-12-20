-- Each import's R2 multipart upload, owned here from its start until it completes or expires
-- (imports/expire aborts it). The bytes go straight to R2, by presigned URL or through RepoService,
-- never through this object.
CREATE TABLE imports (
  import_id TEXT PRIMARY KEY,
  upload_id TEXT NOT NULL,
  -- tmp/imports/<repo>/<import_id>
  object_key TEXT NOT NULL,
  until INTEGER NOT NULL,
  -- An import outlives its first complete. `size` is the completed object's (null while the upload
  -- is open), and `receive` the receive a complete has open for it. The row goes only when a commit
  -- applied it, or at `until` (imports/expire deletes the object then, or aborts the upload): a
  -- refusal or a failure leaves the upload to complete again.
  size INTEGER,
  receive TEXT,
  -- An import declares its size at its start. `declared` is that size, which its parts must make
  -- exactly, and `hold` the reservation at the payer's Tenant that counts it from the start: a
  -- complete hands it to its receive (null after), and an expiry releases it.
  declared INTEGER,
  hold TEXT
);

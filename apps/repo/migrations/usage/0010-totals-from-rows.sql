-- The usage aspect, version 10 (githost/githost#649): the payer's totals summed again from the rows they
-- total. Each repository's told total changes `storage_bytes` by its difference from that repository's
-- row, so the total stays the rows' sum only if it started as one. Some payers' didn't: bytes counted
-- for a repository whose row was gone stayed in the total. Summed here, it is the rows' sum from now on.
UPDATE usage SET
  image_bytes = COALESCE((SELECT SUM(bytes) FROM usage_images), 0),
  storage_bytes =
    COALESCE((SELECT SUM(bytes) FROM usage_repos), 0)
    + COALESCE((SELECT SUM(bytes) FROM usage_images), 0);

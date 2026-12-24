-- The stored aspect, version 3 (githost/githost#44): the size of the repository's git data (repo/10), summed once
-- from the packs it lists that aren't hidden. None on a new object, which has no row yet.
UPDATE repo SET git_bytes = COALESCE((SELECT SUM(bytes) FROM packs WHERE hidden = 0), 0);

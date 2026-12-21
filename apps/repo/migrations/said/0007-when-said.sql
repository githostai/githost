-- `visibility` is now who could read everything a status names when it was said: this repository, and
-- every other its words name, each of which had to be public. `names` is '' where one of those wasn't,
-- and `visibility` NULL where that isn't known, as for every status that named another before now.
UPDATE said SET visibility = NULL WHERE names NOT IN ('', '[]');

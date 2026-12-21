-- An export's preparation (githost#662): its start fixes only the moment, and the rows each table
-- holds at it, and who they name, are counted a step at a time from then (export/prepare). `progress`
-- is how far that has got, as JSON; NULL once the manifest's counts are whole, so an export open
-- across this migration is ready, as it was.
ALTER TABLE exports ADD COLUMN progress TEXT;

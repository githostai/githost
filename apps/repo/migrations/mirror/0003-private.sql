-- Whether somebody has had this mirror push while the repository wasn't public (githost#1115): set up then, or asked
-- for a push then. A mirror set up for a public repository doesn't go on by itself once it's private, so 0 for those
-- there already.
ALTER TABLE mirror ADD COLUMN for_private INTEGER NOT NULL DEFAULT 0;

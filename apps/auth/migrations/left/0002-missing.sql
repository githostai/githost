-- What should be in a download and isn't, because its machine couldn't read it (githost#1023): how many files, the first
-- few names, and whether whole folders were passed over, as JSON. Null: nothing its machine told us of.
ALTER TABLE LeftWork ADD COLUMN missing TEXT;

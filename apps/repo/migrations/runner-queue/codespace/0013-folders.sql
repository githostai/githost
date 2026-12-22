-- The folders agents have there, as githostd last said (lib's agent-folders.ts), as JSON, for its person's Account;
-- null: it never has.
ALTER TABLE codespace ADD COLUMN folders TEXT CHECK (folders IS NULL OR json_valid(folders));

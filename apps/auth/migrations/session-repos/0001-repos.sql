-- The repositories a session's start had cloned, as a JSON list of owner/name (githost/githost#237): one that goes on
-- from it in a new folder, on another machine, has them cloned there too. Null: its goal's alone, or none.
ALTER TABLE Session ADD COLUMN repos TEXT;

-- Who said no: "page" (Not this computer, on the page that made the code) or "computer" (the person at the
-- computer answered no to githost-runner). Null where neither did, such as a code that couldn't be kept.
ALTER TABLE ComputerJoin ADD COLUMN refusedBy TEXT;

-- Of a retired agent's ended session in its person's codespace: 1 while something it hadn't pushed is still only
-- on that codespace's disk, to be saved as the codespace next starts. Null once it's saved, or for any other.
ALTER TABLE Session ADD COLUMN savesLater INTEGER;

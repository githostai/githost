-- The agent that made this repository, for good: its pages say so, once it's retired too (githost#883). Null for
-- one a person made, and for one made before this was kept.
ALTER TABLE repo ADD COLUMN made_by INTEGER;

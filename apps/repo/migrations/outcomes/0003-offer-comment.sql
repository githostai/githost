-- The comment an offer's sentence is from, where the comment says more than that: Home links to the rest of it
-- (githost/githost#157). NULL where the sentence is all of it, and on one kept before this.
ALTER TABLE offers ADD COLUMN comment INTEGER;

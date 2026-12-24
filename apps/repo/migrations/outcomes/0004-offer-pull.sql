-- The pull request an offer's sentence is from, where that's its description and says more than the sentence
-- (githost/githost#1016): `comment` is NULL then.
ALTER TABLE offers ADD COLUMN pull INTEGER;

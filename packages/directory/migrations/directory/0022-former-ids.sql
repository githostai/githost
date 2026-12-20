-- The ids an account had on the instances it was restored from (githost/githost#197): a JSON array
-- of numbers, oldest first, set only by an instance's restore; null for none. A commit's noreply
-- address names its author by id and login, and the id there may be one of these: the login picks
-- the account, then its own id or a former one confirms it (directory people.ts commitPeople).
ALTER TABLE accounts ADD COLUMN former_ids TEXT;
ALTER TABLE agents ADD COLUMN former_ids TEXT;

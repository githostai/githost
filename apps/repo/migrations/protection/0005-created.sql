-- When each rule was made, which GitHub's rulesets answer as created_at. Until this only its last change
-- was kept, so that stands for a rule that's here already, and stays from now on.
ALTER TABLE protection ADD COLUMN created_at INTEGER;
UPDATE protection SET created_at = updated_at;

-- Where the session runs: 'codespace' in githost's own container, 'computer' on a person's. Null for one
-- started before this was kept, where its sentences say "its machine".
ALTER TABLE Session ADD COLUMN place TEXT;

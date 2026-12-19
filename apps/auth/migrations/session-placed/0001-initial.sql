-- Where a session was started (src/place/): on a computer of a person's, or on githost, in its agent's
-- container. Null: it started before this was kept.
ALTER TABLE Session ADD COLUMN placed TEXT CHECK (placed IN ('computer', 'githost'));
-- Why it's on githost though its agent runs on a computer first: that was offline, or full. Null: it's
-- where it was meant to be.
ALTER TABLE Session ADD COLUMN overflowed TEXT CHECK (overflowed IN ('offline', 'full'));

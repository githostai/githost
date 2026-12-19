-- Why a session is on githost though its agent runs on a computer first: that was offline, or full.
-- Null: it's where it was meant to be.
ALTER TABLE Session ADD COLUMN overflowed TEXT CHECK (overflowed IN ('offline', 'full'));

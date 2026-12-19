-- Why a session of an agent that runs on its owner's computer is on githost instead: the computer was
-- offline, or full, when it started. Null: it's where it was meant to be.
ALTER TABLE Session ADD COLUMN overflowed TEXT CHECK (overflowed IN ('offline', 'full'));

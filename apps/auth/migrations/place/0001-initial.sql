-- At an owner's object: where each of its agents runs, as a person chose it (src/place/). No row: nobody
-- chose for that agent, so it goes by the nearest agent above it that has one, else as it always did.
-- At most a row for each agent the owner has.
CREATE TABLE Place (
  agentId INTEGER PRIMARY KEY NOT NULL,
  -- On a computer of the owner's; on githost; or on a computer, else on githost when it's off or full.
  place TEXT NOT NULL CHECK (place IN ('computer', 'githost', 'computer-or-githost')),
  -- Which computer, by its runner's id; null: any of the owner's.
  runner TEXT CHECK (runner IS NULL OR place <> 'githost'),
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;

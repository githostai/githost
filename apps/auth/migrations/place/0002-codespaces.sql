-- An agent can be kept to its person's own codespaces (program#474). SQLite can't widen a column's CHECK in
-- place, so the table is made again with the wider one, and every choice in it carried across.
CREATE TABLE PlaceNew (
  agentId INTEGER PRIMARY KEY NOT NULL,
  -- On a computer of the owner's; in the owner's own codespaces; on githost; or on a computer, else on
  -- githost when it's off or full.
  place TEXT NOT NULL CHECK (place IN ('computer', 'codespaces', 'githost', 'computer-or-githost')),
  -- Which computer, by its runner's id; null: any of the owner's.
  runner TEXT CHECK (runner IS NULL OR place IN ('computer', 'computer-or-githost')),
  setBy INTEGER NOT NULL,
  setAt INTEGER NOT NULL
) STRICT;
INSERT INTO PlaceNew (agentId, place, runner, setBy, setAt)
  SELECT agentId, place, runner, setBy, setAt FROM Place;
DROP TABLE Place;
ALTER TABLE PlaceNew RENAME TO Place;

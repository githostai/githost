-- Codespace, version 3: what a codespace's queue is still to be asked (codespace-act-ops.ts hear). An act
-- writes it here and its message (codespace/ask) carries it, so none is lost or overtaken by an older one,
-- however long the queue takes to answer.
CREATE TABLE CodespaceAsk (
  id TEXT PRIMARY KEY NOT NULL,
  -- Its machine: 1 up, 0 down; null: neither.
  up INTEGER CHECK (up IN (0, 1)),
  -- Whether its person's agents may work there, as they pressed: 1 yes, 0 no; null: no press.
  standing INTEGER CHECK (standing IN (0, 1)),
  -- How many acts are in it, so one made while the queue is asked is kept.
  asks INTEGER NOT NULL CHECK (asks > 0)
) STRICT;
CREATE TRIGGER CodespaceAskDelete AFTER DELETE ON Codespace BEGIN
  DELETE FROM CodespaceAsk WHERE id = old.id;
END;

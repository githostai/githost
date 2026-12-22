-- Codespace, version 11: whom its person's Stop holds there, as its queue last said (lib's inbound.ts
-- CodespaceHeldBy, as JSON), and when it said so; null: nobody.
ALTER TABLE Codespace ADD COLUMN held TEXT CHECK (held IS NULL OR json_valid(held));
ALTER TABLE Codespace ADD COLUMN heldAt INTEGER NOT NULL DEFAULT 0;
-- Whether the start its queue is still to be asked lets that go on too, or only opens it.
ALTER TABLE CodespaceAsk ADD COLUMN letGo INTEGER NOT NULL DEFAULT 0 CHECK (letGo IN (0, 1));

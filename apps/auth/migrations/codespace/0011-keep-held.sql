-- Codespace, version 11: whether the start its queue is still to be asked is only its person opening it, which
-- leaves what their Stop held where it is (repo's runner-queue/codespace/codespace-ops.ts want).
ALTER TABLE CodespaceAsk ADD COLUMN keepHeld INTEGER NOT NULL DEFAULT 0 CHECK (keepHeld IN (0, 1));

-- Codespace, version 18: two columns nothing reads or writes. An agent's place is its session's (RunnerPlacement), so
-- `agents` was never kept here, and the walls `sandboxRefused` spoke of are gone.
ALTER TABLE Codespace DROP COLUMN agents;
ALTER TABLE Codespace DROP COLUMN sandboxRefused;

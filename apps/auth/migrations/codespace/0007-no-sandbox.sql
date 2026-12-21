-- githostd no longer reports why Claude Code's sandbox can't start in a codespace (program#474).
ALTER TABLE Codespace DROP COLUMN sandboxRefused;

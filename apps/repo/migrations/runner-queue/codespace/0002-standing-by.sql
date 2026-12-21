-- RunnerQueue aspect "codespace" v2: whether it's standing by for its person's agents, as they last chose,
-- and how many times they have. A choice names the number it saw, so an old one never undoes a newer.
ALTER TABLE codespace ADD COLUMN standing_by INTEGER NOT NULL DEFAULT 0 CHECK (standing_by IN (0, 1));
ALTER TABLE codespace ADD COLUMN choice INTEGER NOT NULL DEFAULT 0 CHECK (choice >= 0);

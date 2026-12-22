-- Each yes to a machine's transcripts has a mark of its own (githost/githost#657). The plugin names the
-- mark it heard with every piece it sends, and one sent under a yes that no longer stands isn't taken:
-- a no between the two yeses that the plugin never heard then still keeps what was said under it.
--
-- `mark` is new with each yes that follows another answer; null until the first.
ALTER TABLE MachineAnswer ADD COLUMN mark TEXT;
UPDATE MachineAnswer SET mark = lower(hex(randomblob(12))) WHERE answer = 'githost';

-- A choice for one agent has a mark new with each change of its answer, and one taken back stays, its
-- answer null: following the machine's yes again after a no isn't the yes that stood before. SQLite
-- can't take a NOT NULL off a column, so the table is made again.
CREATE TABLE MachineChoiceNext (
  accountId INTEGER NOT NULL,
  machineId TEXT NOT NULL,
  askedId INTEGER NOT NULL,
  -- Null: taken back, so the machine's answer stands.
  answer TEXT CHECK (answer IN ('githost', 'machine')),
  earlier INTEGER NOT NULL DEFAULT 0 CHECK (earlier IN (0, 1)),
  mark TEXT NOT NULL,
  at INTEGER NOT NULL,
  PRIMARY KEY (accountId, machineId, askedId)
) STRICT;
INSERT INTO MachineChoiceNext (accountId, machineId, askedId, answer, earlier, mark, at)
  SELECT accountId, machineId, askedId, answer, earlier, lower(hex(randomblob(12))), at FROM MachineChoice;
DROP TABLE MachineChoice;
ALTER TABLE MachineChoiceNext RENAME TO MachineChoice;

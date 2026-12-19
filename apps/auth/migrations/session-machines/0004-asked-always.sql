-- Every session on a person's machine says who is asked about its transcript. One from before
-- askedId was kept had its agent's owner asked, so that's who it says now. SQLite can't add a NOT NULL
-- to a column, so the table is made again.
CREATE TABLE SessionMachineNext (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  machineId TEXT NOT NULL,
  name TEXT NOT NULL,
  transcripts TEXT NOT NULL CHECK (transcripts IN ('githost', 'machine', 'unasked')),
  -- The person whose machine it is (machine-ops.ts askedOf), found as the session began.
  askedId INTEGER NOT NULL,
  PRIMARY KEY (accountId, session)
) STRICT;
INSERT INTO SessionMachineNext (accountId, session, machineId, name, transcripts, askedId)
  SELECT m.accountId, m.session, m.machineId, m.name, m.transcripts, coalesce(m.askedId, a.ownerId)
  FROM SessionMachine m JOIN Account a ON a.accountId = m.accountId;
DROP TABLE SessionMachine;
ALTER TABLE SessionMachineNext RENAME TO SessionMachine;
CREATE INDEX SessionMachineOn ON SessionMachine (accountId, machineId);

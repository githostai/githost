-- The most the account's own person, or its organization's owners, let its machines cost in a month,
-- beside the one whoever runs the githost sets (machine_limit): the lower holds. No row: none.
CREATE TABLE machine_own_limit (
  k INTEGER PRIMARY KEY CHECK (k = 1),
  micros INTEGER NOT NULL CHECK (micros >= 0)
);

-- The month's agents, the one that used the most first.
CREATE INDEX machine_spend_most ON machine_spend (period, micros DESC);

-- The same for a person's own codespaces, which have no agent. Kept by name, so one that's been
-- deleted since still says what it used.
CREATE TABLE machine_codespaces (
  period TEXT NOT NULL,
  name TEXT NOT NULL,
  micros INTEGER NOT NULL,
  PRIMARY KEY (period, name)
) WITHOUT ROWID;
CREATE INDEX machine_codespaces_most ON machine_codespaces (period, micros DESC);

-- The name of the codespace a machine is, where it's a person's own; its agent_id is then 0.
ALTER TABLE machines ADD COLUMN codespace TEXT;

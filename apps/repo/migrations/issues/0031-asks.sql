-- Whom an agent said it can't go on without, on an issue or pull request it asked them in (a comment's
-- `asks`): what they write there next is its answer, and asks the agent to look now though it names no
-- one (githost#746). Until the agent writes there again once answered (`answered`): a "let me check" may
-- come before the answer. Nothing to fill: what was asked before this is answered as it was, by naming
-- the agent.
CREATE TABLE issue_asks (
  number INTEGER NOT NULL,
  asker_id INTEGER NOT NULL,
  account_id INTEGER NOT NULL,
  answered INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (number, asker_id, account_id)
) WITHOUT ROWID;

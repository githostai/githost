-- The key an agent uses in place of this one of the same name, by its id (`r12.3`, `a5.1`): the nearer of the two, as
-- its last start chose (githost#757). Kept apart from keys_users, whose every change is one to who has the key. None:
-- it has this one, or hasn't started since it was given it.
CREATE TABLE keys_nearer (
  number INTEGER NOT NULL,
  agent_id INTEGER NOT NULL,
  key TEXT NOT NULL,
  PRIMARY KEY (number, agent_id)
) WITHOUT ROWID;

CREATE TRIGGER keys_nearer_users_ad AFTER DELETE ON keys_users BEGIN
  DELETE FROM keys_nearer WHERE number = old.number AND agent_id = old.agent_id;
END;

-- How far each writer's turns on a session are counted (#541). A plugin's process numbers the turns it
-- reports `<writer>.<n>`, from 1, and reports them in order, so one at or below its writer's mark here is
-- counted already, however late it's told again. Its rows go with their session.
CREATE TABLE SessionTurnMark (
  accountId INTEGER NOT NULL,
  session TEXT NOT NULL,
  writer TEXT NOT NULL,
  upTo INTEGER NOT NULL,
  PRIMARY KEY (accountId, session, writer)
) STRICT, WITHOUT ROWID;

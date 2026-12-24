-- An agent's machine comes with its session, so one with no live session has none to start, and no list of codespaces
-- offers it (githost#1012). The two indexes those lists walk leave it out, so a page still reads only what it answers.
-- A partial index's condition can't be altered, so each is made again with that in it.
DROP INDEX agent_listing_machine;
CREATE INDEX agent_listing_machine ON agent_listing (account_id)
  WHERE machine_size IS NOT NULL AND run_state <> 'none';
DROP INDEX agent_listing_machine_repo;
CREATE INDEX agent_listing_machine_repo ON agent_listing (machine_repo_id, account_id)
  WHERE machine_size IS NOT NULL AND run_state <> 'none';

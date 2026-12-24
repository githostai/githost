-- An agent's machine comes with its session, so one with no live session has none to start, and no list of codespaces
-- offers it (githost#1012). The indexes those lists walk leave it out, so a page still reads only what it answers.
-- They have names of their own beside agent_listing_machine and agent_listing_machine_repo (listing/0002), which the
-- release before names in its queries: SQLite refuses a query whose index no longer covers it, so with the old ones
-- gone or narrower, going back a release would fail every list. The old two go one release later.
CREATE INDEX agent_listing_machine_live ON agent_listing (account_id)
  WHERE machine_size IS NOT NULL AND run_state <> 'none';
CREATE INDEX agent_listing_machine_live_repo ON agent_listing (machine_repo_id, account_id)
  WHERE machine_size IS NOT NULL AND run_state <> 'none';

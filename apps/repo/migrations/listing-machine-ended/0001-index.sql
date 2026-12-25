-- A machine outlives its agent's session by some minutes, and what the agent left running there may still have a secret
-- that was deleted (githost#902). The agents that may be so, by when their session ended: the list of codespaces leaves
-- them out (listing-machine-live), since nobody can start such a machine. A row leaves this one once its machine is off. A machine
-- with no state yet was never up, so it isn't here either.
CREATE INDEX agent_listing_machine_ended ON agent_listing (run_since)
  WHERE machine_size IS NOT NULL AND run_state = 'none' AND machine_state NOT IN ('Shutdown', 'Queued');

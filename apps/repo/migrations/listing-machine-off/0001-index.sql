-- The agents whose session has ended and whose machine is off, by when it went off: after a secret is deleted, those that
-- were on are named until their machine is off, and then somebody still has to ask each whether it saved the secret in a file
-- (githost#1072). Apart from agent_listing_machine_ended, so that a day's finished agents never push out one whose
-- machine is still on. A row leaves this one as its agent starts again.
CREATE INDEX agent_listing_machine_off ON agent_listing (machine_since)
  WHERE machine_size IS NOT NULL AND run_state = 'none' AND machine_state = 'Shutdown';

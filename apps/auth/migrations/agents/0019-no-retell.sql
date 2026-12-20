-- An owner's agents tell their home Tenant what its listing keeps of them as it changes, so nothing is
-- left to ask them for. A message still queued to ask would be held and logged for good (@githost/lib
-- queue.ts, a type the code doesn't know), so it goes.
DROP TABLE AgentsRetell;
DELETE FROM actor_queue WHERE type = 'agents/retell';

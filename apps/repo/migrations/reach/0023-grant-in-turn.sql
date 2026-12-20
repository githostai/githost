-- While an agent's newest grant has been heard before its turn on its Account's stream (reach-ops.ts
-- narrowTo), the last one that came in turn, as auth sent it: its JSON, 'null' for no grant. What the
-- agent is given here follows its grants in turn, and this is what the next one is compared with.
-- NULL: none was heard early, so that one is the grant held.
ALTER TABLE agent_grants ADD COLUMN in_turn TEXT;

-- Which of the agent's windows is live (githost#315): each session on a machine keeps the generation
-- at which it last became the agent's live one. A newer one is live in a later window: the Inbox hands
-- deliveries only to the newest it has heard of, and a window with an older one hears it has moved.
-- 0 for a session from before, which was never told one.
ALTER TABLE SessionMachine ADD COLUMN live INTEGER NOT NULL DEFAULT 0;

-- The agent's newest generation is the top of this index: one row, however many sessions it keeps.
CREATE INDEX SessionMachineLive ON SessionMachine (accountId, live);

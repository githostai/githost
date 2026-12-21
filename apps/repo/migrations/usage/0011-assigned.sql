-- The plan Account gave the payer (`account/plan`), kept apart from the limits worked out from it: NULL
-- when it gave none, so the default plan is its, whichever that is at the time. The limits beside it are
-- worked out again from PLANS whenever the object wakes (usage-ops.ts followPlan). A row from before
-- this holds the plan's name either way, so it keeps the plan it has.
ALTER TABLE limits ADD COLUMN assigned TEXT;
UPDATE limits SET assigned = plan;

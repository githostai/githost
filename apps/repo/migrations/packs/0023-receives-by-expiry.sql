-- The packs aspect, version 23: receives past their expiry, found by it. A push queues nothing ahead
-- for its own receive's lapse; the next start and the clean-up's scan sweep a page of expired ones
-- (packs-actor.ts sweepReceives).
CREATE INDEX receives_exp ON receives (exp);

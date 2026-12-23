-- The waiting aspect, version 6: a question an agent asked stands until it's answered, however old (githost/githost#886),
-- so an agent's open ones are read by themselves, the newest first, beside its other mentions of the last day. Neither
-- read passes over the other's rows, however many questions stay open.
-- asks: 1 for a question, 0 for a mention its author didn't say of.
CREATE INDEX mention_asked_open ON mention_asked (asker_id, at) WHERE asks = 1;
CREATE INDEX mention_asked_said ON mention_asked (asker_id, at) WHERE asks = 0;

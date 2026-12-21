-- The person whose notifications hold a line asking for money for this agent, and what it says (githost#730):
-- JSON {to, news: "low" | "exhausted"}, or null while none does. Written when they're told, and
-- cleared when the line is settled (budget-ops.ts settleAsk). Nothing to fill: a line told before this
-- has no id to settle it by.
ALTER TABLE SpendTold ADD COLUMN asks TEXT;

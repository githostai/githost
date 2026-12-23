-- What the agent spent since its home was last told, by what it was for (githost#388): JSON {goalKey:
-- micro-dollars}, "" for no goal; null: nothing. Written with the running total it adds up to, and
-- cleared by the telling that carries it. Nothing to fill: what was told before this went without it.
ALTER TABLE SpendTold ADD COLUMN spentOn TEXT;

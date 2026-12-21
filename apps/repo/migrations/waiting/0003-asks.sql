-- Whether the agent said it can't go on until those it mentioned answer (a comment's `asks`). Only the
-- author knows a question from a report, so 0 says nothing either way (githost/githost#653).
ALTER TABLE mention_asked ADD COLUMN asks INTEGER NOT NULL DEFAULT 0;

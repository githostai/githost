-- The line is also about a question Claude Code stands still for, or one that its session fell asleep on and that can
-- still be answered (githost/githost#841, githost/githost#1004): `ask` is then the question's id in Question. `waits` is
-- 0 while the agent goes on without an answer, 1 once it has stopped, and 2 while Claude Code stands still for one.
-- `rung` says for how much of that their phone has rung. `digest` is what's asked, so that the very same thing asked
-- anew rings nobody again: null for a line from before this, and for one that's over.
ALTER TABLE PermissionLine ADD COLUMN digest TEXT;

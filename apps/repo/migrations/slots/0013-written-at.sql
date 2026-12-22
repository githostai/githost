-- When what a retired agent hadn't heard was written, where the line was passed on from it
-- (githost/githost#741): `at` is when it was passed on. Null: not passed on, or passed on as it came.
ALTER TABLE slots ADD COLUMN retired_mention_at INTEGER;

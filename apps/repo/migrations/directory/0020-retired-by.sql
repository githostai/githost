-- Who retired an agent (account/retired), for whoever asked it for something: retired by them, its job went as they
-- wanted, and is no news (asked-for-ops.ts, githost#1165). Null where nobody did, and for one retired before this.
ALTER TABLE accounts ADD COLUMN retired_by INTEGER;

-- An organization an owner deleted, still restorable (githost/githost#362): the copy its auth Account
-- sends as `account/deletion`, cleared by a restore. While deleted_at is set, the Tenant answers no
-- person or agent but its members' "is it deleted", admits no CI, and search forgets its repositories.
ALTER TABLE tenant ADD COLUMN deleted_at INTEGER;
ALTER TABLE tenant ADD COLUMN deleted_by INTEGER;
ALTER TABLE tenant ADD COLUMN restorable_until INTEGER;

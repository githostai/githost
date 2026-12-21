-- A source whose organization an owner deleted (githost/githost#362): what reads the account's sources
-- leaves it out, and the organization is still named, for whoever may restore it. The sending Tenant
-- says so in each `source` item it sends while it's deleted, and again when it's restored.
ALTER TABLE sources ADD COLUMN deleted INTEGER NOT NULL DEFAULT 0 CHECK (deleted IN (0, 1));

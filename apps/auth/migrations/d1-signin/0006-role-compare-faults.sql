-- What the comparison's last line says besides: pairs where an agent would have more, the agents
-- listed one by one (so a reader of the log knows they have them all), and the slowest Tenant's page.
ALTER TABLE role_compare ADD COLUMN gains INTEGER NOT NULL DEFAULT 0;
ALTER TABLE role_compare ADD COLUMN listed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE role_compare ADD COLUMN slowest_ms INTEGER NOT NULL DEFAULT 0;

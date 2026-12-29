-- Room held for a project being fetched from GitHub, so that only a few come to one account at once (githost#1180).
ALTER TABLE reservations ADD COLUMN fetching INTEGER NOT NULL DEFAULT 0 CHECK (fetching IN (0, 1));

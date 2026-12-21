-- What the person let the app do as them beyond what every connection may (src/connector/connector-open.ts),
-- space-separated, as the Connect page named it: "goals stop". Empty for a connection made before there was
-- anything to name, which keeps what it had and gains nothing.
ALTER TABLE ConnectorGrant ADD COLUMN acts TEXT NOT NULL DEFAULT '';
ALTER TABLE ConnectorCode ADD COLUMN acts TEXT NOT NULL DEFAULT '';

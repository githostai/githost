-- Where a job deploys (githost#579): the environment it names, as its turn came, the deployment that
-- records it (none when its file asks for none, or its run is an outsider's), and the address it said.
ALTER TABLE ci_checks ADD COLUMN environment TEXT;
ALTER TABLE ci_checks ADD COLUMN environment_url TEXT;
ALTER TABLE ci_checks ADD COLUMN deployment_id INTEGER;

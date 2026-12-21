-- The machine a start held on its person waits on (account/run's `asksMachine` and `asksMachineName`,
-- with run_asks_on "codespace" or "computer" and run_asks_thing its reason): its name, for the link, and
-- the name it shows. Null otherwise; a row's next run fills it, so nothing is filled here.
ALTER TABLE agent_listing ADD COLUMN run_asks_machine TEXT;
ALTER TABLE agent_listing ADD COLUMN run_asks_machine_name TEXT;

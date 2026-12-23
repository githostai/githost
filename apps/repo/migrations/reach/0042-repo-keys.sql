-- How many keys are saved in a repository here, as its keys object last said (keys 0022 keys_count_out): what lets the
-- Keys page of whoever has it name the repositories that keep keys of their own (githost#902). No row: none, or it
-- hasn't said. Only for showing: which keys there are, and who may use one, are asked of the repository.
-- The row stays while a deleted repository can still be restored, and goes when it's purged or moves away. A page reads
-- these beside `repos`, so one that isn't listed here is never named.
CREATE TABLE repo_keys (
  repo_id INTEGER PRIMARY KEY,
  keys INTEGER NOT NULL
);

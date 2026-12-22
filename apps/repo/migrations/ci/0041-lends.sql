-- Whether this repository, while it isn't public, lets its owner's others call its workflows
-- (githost#578; ci-lend-ops.ts). One row once an administrator has said; none reads as no.
CREATE TABLE ci_lends (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  allowed INTEGER NOT NULL
);

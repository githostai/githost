-- RateCap: the caps an owner or a site administrator set; no row means the defaults.
CREATE TABLE RateCap (
  accountId INTEGER PRIMARY KEY NOT NULL,
  core INTEGER,
  graphql INTEGER,
  writesPerMinute INTEGER,
  writesPerHour INTEGER
) STRICT;

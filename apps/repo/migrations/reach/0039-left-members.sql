-- When each account last left the organization, or was removed from it, with nothing kept. A Project keeps its
-- own named roles, so it asks this whether one given before then still counts (tenant-projects-ops.ts
-- rolesEndedAt). A withdrawal mark can't answer that: it goes once its cascade is done. The row stays when they
-- join again, so an old role doesn't come back with them.
CREATE TABLE left_members (
  account_id INTEGER PRIMARY KEY,
  at INTEGER NOT NULL
);

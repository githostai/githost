-- A Tenant's repositories are all its own account's, so the list for an owner is the Tenant's list, read
-- through repos_by_*. The same four orders by owner only repeated them, and a push wrote two.
DROP INDEX repos_owner_by_name;
DROP INDEX repos_owner_by_created;
DROP INDEX repos_owner_by_updated;
DROP INDEX repos_owner_by_pushed;

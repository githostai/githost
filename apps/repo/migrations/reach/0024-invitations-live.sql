-- The invitations that haven't lapsed, by when they lapse. A lapsed one stays until it's answered,
-- withdrawn, replaced or its repository goes, so the count a new one is held to (MAX_INVITATIONS) and the
-- Tenant's list (GET /reach/invitations) read the live ones through this, never every one ever made.
-- The count reads only its columns.
CREATE INDEX invitations_live ON invitations (expires_at, invitee_id, kind, repo_id);

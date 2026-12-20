-- The releases aspect, version 5: reclaim asks, for each id its roots log names, whether a draft
-- release targets it (packs-sql.ts selectRootsAmong). Without an index each question read every
-- release.
CREATE INDEX releases_draft_target ON releases (target) WHERE draft = 1;

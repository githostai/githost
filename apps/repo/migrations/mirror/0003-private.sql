-- When somebody last had this mirror push while the repository wasn't public (githost#1115): set it up then, or asked
-- for a push then. It holds only for the mirror as it was set up (`private_at >= set_at`), so a yes said for one remote
-- never sends private code to the next. Null for a mirror there already: it was set up for a public repository.
ALTER TABLE mirror ADD COLUMN private_at INTEGER;

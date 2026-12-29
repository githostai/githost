-- The pulls aspect, version 28: 1 for a pull request copied from GitHub, closed or merged there, whose commits came after
-- the project's own (githost#1025). They're kept, and can be fetched by name, but no clone is given them: their pack stays
-- hidden (packs/readable-ops.ts visibleQueries). Set only as its let_go_at goes to null, which the roots log already
-- hears of (0016), so its trigger needn't name this column.
ALTER TABLE pulls ADD COLUMN commits_apart INTEGER NOT NULL DEFAULT 0;

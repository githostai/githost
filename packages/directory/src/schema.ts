// The directory's and the fact stores' migrations, by file name, as wrangler records them in
// d1_migrations (migrations/<database>/). The schema guard (d1.ts `write`) looks for the last of
// each: a database that hasn't recorded it is behind this code. A test keeps these lists equal to
// the folders. The first file of each makes its tables as they stood at githost/githost#377's fold
// and keeps the name of the last file it replaced; a new change is the next number, appended here.

export const DIRECTORY_MIGRATIONS = [
  "0020-no-project-folder.sql",
  "0021-project-status.sql",
  "0022-former-ids.sql",
  "0023-project-teams.sql",
  "0024-org-deleted.sql",
  "0025-agent-stopped.sql",
  "0026-stuck-steps.sql",
  "0027-deleted-projects.sql",
  "0028-project-maker.sql",
  "0029-project-readers.sql",
  "0030-shared-projects.sql",
  "0031-blocks.sql",
] as const;
export const FACTS_MIGRATIONS = [
  "0004-entry.sql",
  "0006-topics.sql",
  "0007-epoch.sql",
  "0008-wiki-pages.sql",
] as const;

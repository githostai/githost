-- Issues are no longer kept as files: each is an ordinary one, and the record is a repository's status,
-- plan and project folders. The index of issue and comment files goes, and what was kept beside it:
-- their history, comment ids, moves, and who assigned whom.
DROP TABLE IF EXISTS record_files;
DROP TABLE IF EXISTS record_files_next;
DROP TABLE IF EXISTS record_history;
DROP TABLE IF EXISTS record_comment_ids;
DROP TABLE IF EXISTS record_noted;
DROP TABLE IF EXISTS record_renames;
DROP TABLE IF EXISTS record_assigned;
DELETE FROM record_meta WHERE k IN ('gen', 'build_tips', 'issues_from', 'issues_sig', 'issues_sources',
  'issues_cursor', 'issues_build', 'issues_build_sources', 'issues_build_truncated', 'seek_after', 'seek_found', 'seek_idle');

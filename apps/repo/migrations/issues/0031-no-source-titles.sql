-- An event for a mention from another repository keeps no title: whoever shows one reads the source as it
-- stands, for its reader (issues-xref.ts), so a deleted issue's isn't left in the repositories it named
-- (githost#551). By the partial index on these events, and only the rows that hold one are written.
UPDATE issue_events SET data = json_remove(data, '$.sourceTitle')
WHERE event = 'cross-referenced' AND json_type(data, '$.sourceTitle') IS NOT NULL;

-- The audit log's entries for the Project itself (githost/githost#885): deleted, restored, and deleted for
-- good. A history of who did it, not of access, as a deleted issue's is; never its title.
CREATE TRIGGER audit_project_deleted_au AFTER UPDATE OF deleted_at ON project
WHEN (old.deleted_at IS NULL) <> (new.deleted_at IS NULL) BEGIN
  INSERT INTO audit_entry VALUES ('project', NULL, NULL, 'project', new.id,
    json_object('deleted', json(iif(old.deleted_at IS NULL, 'false', 'true'))),
    json_object('deleted', json(iif(new.deleted_at IS NULL, 'false', 'true'))));
END;

CREATE TRIGGER audit_project_ending_au AFTER UPDATE OF ending ON project
WHEN old.ending = 0 AND new.ending = 1 BEGIN
  INSERT INTO audit_entry VALUES ('project', NULL, NULL, 'project', new.id,
    json_object('deleted', json('true')), NULL);
END;

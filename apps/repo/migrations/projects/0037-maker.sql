-- The directory lists which agent made a Project (its migration 0028), which it was never told of one made before:
-- one an agent made is told whole again, by its next alarm (projects-ops.ts relist).
UPDATE project SET unlisted = unlisted + 1, list_at = 0 WHERE json_extract(creator, '$.type') = 'Bot';

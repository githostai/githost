-- Which Projects hold anything from here, one seek each however many issues they hold: what a point-in-time
-- recovery tells the Projects again by (project-items-ops.ts recovered).
CREATE INDEX project_items_project ON project_items (project_id);

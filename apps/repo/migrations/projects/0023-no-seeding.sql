-- Every Project's items have their past kept, so nothing records how far seeding it had got.
ALTER TABLE project DROP COLUMN states_after;

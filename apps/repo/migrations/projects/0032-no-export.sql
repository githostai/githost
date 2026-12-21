-- A Project is in no export of its own any more: only the whole-site backup made one (githost#172). Its
-- tables go, where an object has them: these were migrations/export's, which a repository keeps.
DROP TABLE IF EXISTS exports;
DROP TABLE IF EXISTS export_pins;
DROP TABLE IF EXISTS export_people;

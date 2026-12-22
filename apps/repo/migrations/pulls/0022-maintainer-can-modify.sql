-- maintainer_can_modify, which maintainers_act (version 20) replaced: nothing has read or written it since
-- (#800). Dropping it writes each of this repository's pulls once.
ALTER TABLE pulls DROP COLUMN maintainer_can_modify;

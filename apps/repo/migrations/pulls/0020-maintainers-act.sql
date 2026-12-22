-- The pulls aspect, version 20: the act by which a pull request's author let the base's maintainers push
-- to its branch in their fork (#800), null while they haven't. It gives access now, so what was
-- stored before it did, which a maintainer may have set, isn't taken for anyone's yes.
ALTER TABLE pulls ADD COLUMN maintainers_act INTEGER;
ALTER TABLE pulls DROP COLUMN maintainer_can_modify;

-- A fork's owner is shown each that's open (forks/allowing).
CREATE INDEX pulls_maintainers ON pulls (head_repo_id, number) WHERE maintainers_act IS NOT NULL;

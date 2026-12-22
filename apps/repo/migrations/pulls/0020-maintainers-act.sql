-- The pulls aspect, version 20: the act by which a pull request's author let the base's maintainers push
-- to its branch in their fork (#800), null while they haven't. It gives access now, so what
-- maintainer_can_modify held before it did, which a maintainer may have set, isn't taken for anyone's
-- yes. Nothing reads that column from here; the code this replaces does, so it stays for a later version to drop.
ALTER TABLE pulls ADD COLUMN maintainers_act INTEGER;

-- repo.epoch_base when they did. A recovery to an earlier moment raises that, so every act from before it
-- stops counting without a write to each pull. (Not by the act's id: the same act said again is the same row.)
ALTER TABLE pulls ADD COLUMN maintainers_base INTEGER;

-- A fork's owner is shown each that's open (forks/allowing).
CREATE INDEX pulls_maintainers ON pulls (head_repo_id, maintainers_base, number) WHERE maintainers_act IS NOT NULL;

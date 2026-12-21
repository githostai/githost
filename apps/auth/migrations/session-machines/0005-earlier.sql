-- A yes to a machine's transcripts sends what's said from then on (githost/githost#479). Sending
-- what was said before it, including while the answer was no, is a choice of its own beside the yes,
-- off at first: `earlier` is 1 only with `answer` 'githost'. A yes given before this was kept said
-- nothing about earlier conversations, so it's off for them too.
ALTER TABLE MachineAnswer ADD COLUMN earlier INTEGER NOT NULL DEFAULT 0 CHECK (earlier IN (0, 1));
ALTER TABLE MachineChoice ADD COLUMN earlier INTEGER NOT NULL DEFAULT 0 CHECK (earlier IN (0, 1));
